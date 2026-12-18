'use strict';

const assert = require('assert');
const axios = require('axios');
const dns = require('dns');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Readable } = require('stream');
const RegUserController = require('../app/controller/api/regUser');
const templateConfig = require('../app/utils/templateConfig');
const registerApiRoutes = require('../app/router/api/v1');
const authUserToken = require('../app/middleware/authUserToken');
const errorHandler = require('../app/middleware/errorHandler');
const errorLogger = require('../app/middleware/error_logger');
const { AuthenticationError, RateLimitError } = require('../app/exceptions');

describe('Remote template downloads', () => {
  let downloadDir;
  let get;
  let lookup;

  beforeEach(async () => {
    downloadDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'doracms-template-'));
    get = axios.get;
    lookup = dns.lookup;
  });

  afterEach(async () => {
    axios.get = get;
    dns.lookup = lookup;
    await fs.promises.rm(downloadDir, { recursive: true, force: true });
  });

  it('rejects a private address before making a request', async () => {
    axios.get = () => assert.fail('A private destination reached the HTTP client');
    await assert.rejects(
      templateConfig.downloadTempFile('http://127.0.0.1/theme.zip', downloadDir),
      /Private outbound/
    );
    assert.deepStrictEqual(await fs.promises.readdir(downloadDir), []);
  });

  it('rejects private DNS results in the HTTP client before connecting', async () => {
    let resolved = false;
    dns.lookup = (hostname, options, callback) => {
      assert.strictEqual(hostname, 'templates.example.test');
      resolved = true;
      if (options.all) {
        callback(null, [{ address: '127.0.0.1', family: 4 }]);
      } else {
        callback(null, '127.0.0.1', 4);
      }
    };
    await assert.rejects(
      templateConfig.downloadTempFile('http://templates.example.test/theme.zip', downloadDir),
      /Private outbound/
    );
    assert(resolved);
    assert.deepStrictEqual(await fs.promises.readdir(downloadDir), []);
  });

  it('does not follow redirects or save a redirect response as a template', async () => {
    const stream = Readable.from(['redirect']);
    axios.get = async (_url, options) => {
      assert.strictEqual(options.maxRedirects, 0);
      assert.strictEqual(options.proxy, false);
      return { status: 302, data: stream };
    };
    await assert.rejects(templateConfig.downloadTempFile('https://example.com/theme.zip', downloadDir), /HTTP 302/);
    assert(stream.destroyed);
    assert.deepStrictEqual(await fs.promises.readdir(downloadDir), []);
  });

  it('publishes complete downloads and preserves them if a later download fails', async () => {
    const url = 'https://example.com/theme.zip';
    axios.get = async () => ({ status: 200, data: Readable.from(['archive']) });
    await templateConfig.downloadTempFile(url, downloadDir);
    const savedPath = path.join(downloadDir, 'theme.zip');
    assert.strictEqual(await fs.promises.readFile(savedPath, 'utf8'), 'archive');

    async function* failedDownload() {
      yield 'partial';
      throw new Error('Connection lost');
    }
    axios.get = async () => ({ status: 200, data: Readable.from(failedDownload()) });
    await assert.rejects(templateConfig.downloadTempFile(url, downloadDir), /Connection lost/);
    assert.strictEqual(await fs.promises.readFile(savedPath, 'utf8'), 'archive');
    assert.deepStrictEqual(await fs.promises.readdir(downloadDir), ['theme.zip']);
  });
});

describe('Password login protections', () => {
  let previousFields;
  let app;

  beforeEach(() => {
    previousFields = global.getAuthUserFields;
    global.getAuthUserFields = () => 'id userName enable loginActive';
    app = { config: {} };
  });

  afterEach(() => {
    global.getAuthUserFields = previousFields;
  });

  function attempt({
    body = { email: 'user@example.test' },
    user,
    lookup,
    ip = '192.0.2.10',
    forwarded = '',
    storedPassword = 'OtherPass1',
  } = {}) {
    const headers = {};
    const ctx = {
      request: { body: { ...body, password: 'TestPass123' } },
      req: { socket: { remoteAddress: ip } },
      get: () => forwarded,
      set: (name, value) => {
        headers[name] = value;
      },
      __: key => key,
      helper: { encrypt: () => 'dummy-ciphertext', decrypt: () => storedPassword },
      service: { user: { findOne: lookup || (async () => user) } },
    };
    return { result: RegUserController.loginAction.call({ app }, ctx), headers };
  }

  async function failure(result) {
    return result.then(
      () => assert.fail('Expected authentication failure'),
      ({ code, statusCode, message }) => ({ code, statusCode, message })
    );
  }

  it('uses one failure response for missing, wrong-password and disabled accounts', async () => {
    const missing = await failure(attempt().result);
    assert.strictEqual(missing.statusCode, 401);
    assert.deepStrictEqual(await failure(attempt({ user: { enable: true } }).result), missing);
    assert.deepStrictEqual(
      await failure(attempt({ user: { enable: false }, storedPassword: 'TestPass123' }).result),
      missing
    );
  });

  it('limits concurrent attempts for the same account across client addresses and email case', async () => {
    let lookups = 0;
    const calls = Array.from({ length: 12 }, (_, index) =>
      attempt({
        body: { email: index % 2 ? 'USER@example.test' : 'user@example.test' },
        ip: `192.0.2.${index + 1}`,
        lookup: async () => {
          lookups++;
        },
      })
    );
    const results = await Promise.all(calls.map(call => failure(call.result)));
    assert.strictEqual(lookups, 10);
    assert.strictEqual(results.filter(result => result.statusCode === 429).length, 2);
    assert(Number(calls[11].headers['Retry-After']) > 0);
  });

  it('applies the same account limit to equivalent phone-number formats', async () => {
    for (let index = 0; index < 10; index++) {
      const body = { countryCode: '86', phoneNum: index % 2 ? '013800138000' : '13800138000' };
      assert.strictEqual((await failure(attempt({ body }).result)).statusCode, 401);
    }
    const body = { countryCode: '86', phoneNum: '013800138000' };
    assert.strictEqual((await failure(attempt({ body }).result)).statusCode, 429);
  });

  it('shares the IP limit across accounts and ignores untrusted forwarded addresses', async () => {
    for (let index = 0; index < 50; index++) {
      const result = await failure(
        attempt({
          body: { email: `user${index}@example.test` },
          forwarded: `198.51.100.${index + 1}`,
        }).result
      );
      assert.strictEqual(result.statusCode, 401);
    }
    assert.strictEqual((await failure(attempt({ body: { email: 'another@example.test' } }).result)).statusCode, 429);
  });

  it('uses the verified client address behind a configured reverse proxy', async () => {
    app.config.apiKeyTrustedProxies = ['192.0.2.10'];
    for (let index = 0; index < 50; index++) {
      const result = await failure(
        attempt({
          body: { email: `user${index}@example.test` },
          forwarded: '198.51.100.10',
        }).result
      );
      assert.strictEqual(result.statusCode, 401);
    }
    assert.strictEqual((await failure(attempt({ forwarded: '198.51.100.10' }).result)).statusCode, 429);
    assert.strictEqual((await failure(attempt({ forwarded: '198.51.100.11' }).result)).statusCode, 401);
  });

  it('releases the limit at the start of the next window', async () => {
    const now = Date.now;
    try {
      Date.now = () => 900000;
      for (let index = 0; index < 10; index++) {
        assert.strictEqual((await failure(attempt().result)).statusCode, 401);
      }
      assert.strictEqual((await failure(attempt().result)).statusCode, 429);
      Date.now = () => 1800000;
      assert.strictEqual((await failure(attempt().result)).statusCode, 401);
    } finally {
      Date.now = now;
    }
  });

  it('preserves password-login authentication and rate-limit responses through the middleware', async () => {
    app.logger = { error: () => {} };
    app.emit = () => {};
    const authenticate = authUserToken({}, app);
    const handleError = errorHandler();
    const logError = errorLogger();
    for (const error of [new AuthenticationError(), new RateLimitError(10, 900, 30)]) {
      const headers = {};
      const ctx = {
        app,
        method: 'POST',
        path: '/api/v1/auth/login',
        session: {},
        cookies: { get: () => undefined },
        get: () => '',
        set: (name, value) => {
          headers[name] = value;
        },
        helper: { renderFail: () => assert.fail('Authentication middleware masked the login error') },
      };
      await handleError(ctx, () =>
        logError(ctx, () =>
          authenticate(ctx, async () => {
            if (error.retryAfter) ctx.set('Retry-After', String(error.retryAfter));
            throw error;
          })
        )
      );
      assert.strictEqual(ctx.status, error.statusCode);
      assert.strictEqual(ctx.body.code, error.code);
      assert.strictEqual(headers['Retry-After'], error.retryAfter ? String(error.retryAfter) : undefined);
    }
  });

  it('does not expose a public phone-account lookup route', () => {
    const routes = new Set();
    const controller = new Proxy({}, { get: () => ({}) });
    const register = route => routes.add(route);
    registerApiRoutes({
      controller: { api: controller },
      router: { get: register, post: register, put: register, patch: register, delete: register },
      middleware: { authApiToken: () => {} },
    });
    assert(routes.has('/api/v1/auth/login'));
    assert(!routes.has('/api/v1/users/check-phone'));
  });

  it('returns the same password-reset response before checking either email', async () => {
    const responses = [];
    const messages = [];
    for (const user of [null, { id: 'user-id', email: 'user@example.test' }]) {
      let task;
      let lookedUp = false;
      const ctx = {
        request: { body: { email: 'user@example.test' } },
        __: key => key,
        runInBackground: callback => {
          task = callback;
        },
        helper: { renderSuccess: (_ctx, result) => responses.push(result) },
        service: {
          user: {
            findOne: async () => {
              lookedUp = true;
              return user;
            },
            update: async () => {},
          },
          mailTemplate: { sendEmail: async (_type, data) => messages.push(data.email) },
        },
      };
      await RegUserController.sentConfirmEmail(ctx);
      assert.strictEqual(lookedUp, false);
      await task();
      assert.strictEqual(lookedUp, true);
    }
    assert.deepStrictEqual(responses[0], responses[1]);
    assert.deepStrictEqual(messages, ['user@example.test']);
  });
});
