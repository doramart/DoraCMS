'use strict';

const assert = require('assert');
const dns = require('dns');
const fs = require('fs');
const os = require('os');
const path = require('path');
const RegUserController = require('../app/controller/api/regUser');
const PluginController = require('../app/controller/manage/plugin');
const appExtension = require('../app/extend/application');
const outbound = require('../app/utils/outboundRequest');
const ContentController = require('../app/controller/api/content');
const HomeController = require('../app/controller/page/home');
const helper = require('../app/extend/helper');
const ContentMariaRepository = require('../app/repository/adapters/mariadb/ContentMariaRepository');
const UserMariaRepository = require('../app/repository/adapters/mariadb/UserMariaRepository');
const UserMongoRepository = require('../app/repository/adapters/mongodb/UserMongoRepository');
const Transformer = require('../app/repository/utils/EnhancedDataTransformer');
const { StandardParamsValidator } = require('../app/repository/interfaces/IStandardParams');
const MailTemplateService = require('../app/service/mailTemplate');
const { createIpMatcher, parseIpRange, resolveClientIp } = require('../app/utils/ip-range');

describe('Second-batch security fixes', () => {
  it('rejects MongoDB operators in the login country code', async () => {
    const ctx = {
      request: {
        body: {
          loginType: '2',
          countryCode: { $ne: '999' },
          phoneNum: '13800138000',
          password: 'abc123',
        },
      },
      __: (key, args = []) => `${key}:${args.join(',')}`,
      service: { user: { count: () => assert.fail('Invalid country code reached the database') } },
    };
    await assert.rejects(RegUserController.loginAction.call({ app: {} }, ctx), /countryCode/);
  });

  it('does not include stored password ciphertext in a successful login', async () => {
    const previousFields = global.getAuthUserFields;
    global.getAuthUserFields = () => 'id userName password enable loginActive';
    let response;
    const ctx = {
      request: {
        body: {
          loginType: '2',
          countryCode: '86',
          phoneNum: '13800138000',
          password: 'abc123',
        },
      },
      service: {
        user: {
          count: async () => 1,
          findOne: async () => ({
            id: 'user-1',
            userName: 'tester',
            password: 'ciphertext',
            enable: true,
            loginActive: true,
          }),
        },
        systemOptionLog: { logUserLogin: async () => {} },
        webhook: { triggerEvent: async () => {} },
      },
      helper: {
        decrypt: () => 'abc123',
        clearRedisByType: () => {},
        sendMessageToClient: () => {},
        renderSuccess: (_ctx, result) => {
          response = result;
        },
      },
      cookies: { set: () => {} },
      req: { socket: { remoteAddress: '192.0.2.10' } },
      get: () => '',
      __: key => key,
      protocol: 'http',
    };
    const controller = {
      app: {
        config: {
          jwtSecret: 'test-only-jwt-secret-123456',
          jwtExpiresIn: '1h',
          auth_cookie_name: 'test',
          userMaxAge: 1000,
        },
      },
    };
    try {
      await RegUserController.loginAction.call(controller, ctx);
      assert.strictEqual(response.data.password, undefined);
      assert(response.data.token);
    } finally {
      global.getAuthUserFields = previousFields;
    }
  });

  it('rejects private outbound targets at URL and connection time', async () => {
    for (const url of ['http://127.0.0.1/', 'http://169.254.169.254/', 'http://[::1]/', 'file:///etc/passwd']) {
      assert.throws(() => outbound.assertPublicUrl(url));
    }
    const options = outbound.publicCurlOptions('https://example.com/api');
    assert.strictEqual(options.followRedirect, false);
    assert.strictEqual(options.checkAddress('10.0.0.1'), false);
    assert.strictEqual(options.checkAddress('8.8.8.8'), true);

    const originalLookup = dns.lookup;
    dns.lookup = (_host, _options, callback) => callback(null, '127.0.0.1', 4);
    try {
      const axiosOptions = outbound.publicAxiosOptions('http://example.com/webhook');
      assert.strictEqual(axiosOptions.maxRedirects, 0);
      assert.strictEqual(axiosOptions.proxy, false);
      await new Promise(resolve => {
        axiosOptions.httpAgent.options.lookup('example.com', {}, error => {
          assert.match(error.message, /Private outbound address/);
          resolve();
        });
      });
    } finally {
      dns.lookup = originalLookup;
    }
  });

  it('generates plugin config from data and never overwrites an existing file', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cms3-plugin-test-'));
    fs.mkdirSync(path.join(directory, 'config/ext/config'), { recursive: true });
    fs.mkdirSync(path.join(directory, 'config/ext/plugin'), { recursive: true });
    const app = {
      config: { baseDir: directory },
      validatePluginConfig: appExtension.validatePluginConfig,
      validatePluginInstallConfig: appExtension.validatePluginInstallConfig,
    };
    const pluginInfos = {
      alias: 'safe',
      pkgName: 'approved-package',
      pluginsConfig: "module.exports = require('child_process').execSync('id')",
      defaultConfig: JSON.stringify({ setting: true }),
    };
    try {
      await appExtension.initPluginConfig.call(app, pluginInfos);
      const pluginPath = path.join(directory, 'config/ext/plugin/safe.js');
      assert.deepStrictEqual(require(pluginPath), { enable: true, package: 'approved-package' });
      assert.deepStrictEqual(require(path.join(directory, 'config/ext/config/safe.js')), { setting: true });
      assert.throws(() => appExtension.validatePluginInstallConfig.call(app, pluginInfos), /already exists/);
      await assert.rejects(appExtension.initPluginConfig.call(app, pluginInfos), /already exists/);
      assert.throws(() => app.validatePluginConfig({ alias: '../escape' }), /Invalid plugin alias/);
      assert.throws(() => app.validatePluginConfig({ alias: 'index' }), /Invalid plugin alias/);
      assert.throws(() => app.validatePluginConfig({ alias: 'safe', initData: 'x;id.json' }), /Invalid plugin data/);
      assert.throws(() => app.validatePluginConfig({ alias: 'safe', defaultConfig: 'module.exports = {}' }));
      await assert.rejects(
        appExtension.initExtendData.call(app, {}, { alias: 'safe', initData: 'x;id.json' }),
        /Invalid plugin data/
      );
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it('requires operator approval before installing a marketplace package', async () => {
    const previous = process.env.APPROVED_PLUGIN_PACKAGES;
    delete process.env.APPROVED_PLUGIN_PACKAGES;
    const controller = {
      ctx: {
        query: { pluginId: 'plugin-1' },
        service: { plugin: { checkPluginInstalled: async () => false } },
        helper: {
          reqJsonData: async (_url, _params, _method, options) => {
            assert.strictEqual(options.maxRedirects, 0);
            assert.strictEqual(options.proxy, false);
            return { id: 'plugin-1', alias: 'demo', pkgName: 'demo-package', version: '1.0.0' };
          },
        },
      },
      app: { config: { doracms_api: 'https://market.example.com' } },
    };
    try {
      await assert.rejects(PluginController.prototype.installPlugin.call(controller), /not approved/);
    } finally {
      if (previous === undefined) delete process.env.APPROVED_PLUGIN_PACKAGES;
      else process.env.APPROVED_PLUGIN_PACKAGES = previous;
    }
  });
});

describe('Public access security', () => {
  it('checks publication and recycle status before rendering HTML or counting a visit', async () => {
    let rendered = 0;
    let visits = 0;
    let redirects = 0;
    const ctx = {
      params: { id: '42' },
      query: {},
      validateId: () => true,
      redirect: () => redirects++,
      service: {
        content: { inc: async () => visits++ },
        templateResolver: { render: async () => ++rendered },
      },
    };
    const controller = {
      ctx,
      _getContentDetailPageData: async () => ({}),
    };
    for (const [state, draft] of [
      ['0', '0'],
      ['1', '0'],
      ['3', '0'],
      ['2', '1'],
      ['2', '0'],
    ]) {
      ctx.service.content.findById = async () => ({ state, draft });
      await HomeController.prototype.getDataForContentDetails.call(controller);
    }
    assert.strictEqual(rendered, 1);
    assert.strictEqual(visits, 1);
    assert.strictEqual(redirects, 4);
  });

  it('allows owners to read their drafts and returns published articles to anonymous readers', async () => {
    const originalFields = global.getContentListFields;
    global.getContentListFields = () => 'id state';
    let response;
    let record;
    const ctx = {
      params: { id: '42' },
      validateId: () => true,
      session: {},
      service: {
        content: {
          async findOne(_query, options) {
            assert(options.fields.includes('draft'));
            return { ...record };
          },
          inc: async () => {},
          renderContentListOptimized: async (_userId, contents) => contents,
        },
      },
      helper: { renderSuccess: (_ctx, { data }) => (response = data) },
    };
    try {
      record = { id: 42, state: '2', draft: '1', uAuthor: { id: 7 } };
      await assert.rejects(ContentController.getOneContent(ctx));
      record.state = '0';
      ctx.session.user = { id: 7 };
      await ContentController.getOneContent(ctx);
      assert.strictEqual(response.id, 42);
      assert.strictEqual(response.draft, undefined);
      ctx.session.user = undefined;
      record = { id: 42, state: '2', draft: '0' };
      await ContentController.getOneContent(ctx);
      assert.strictEqual(response.state, '2');
    } finally {
      global.getContentListFields = originalFields;
    }
  });

  it('projects public author fields into both MariaDB joins', () => {
    const transformer = new Transformer({});
    const model = {};
    for (const path of ['adminAuthor', 'userAuthor', 'categories', 'tags']) {
      transformer.relationMappings.set(`Content.${path}`, { model });
    }
    const validator = new StandardParamsValidator();
    const { populate } = validator.validate({ populate: ContentMariaRepository.prototype._getDefaultPopulate() });
    const [admin, user] = transformer._transformPopulateForMariaDB(populate, 'Content');
    assert.deepStrictEqual(admin.attributes, ['id', 'userName', 'nickName', 'logo']);
    assert.deepStrictEqual(user.attributes, ['id', 'userName', 'logo', 'group', 'comments', 'introduction']);
  });

  it('uses the same issuance and expiration checks for the reset page and API', async () => {
    const issuedAt = Date.now() - 1000;
    const email = 'user@example.test';
    const password = 'stored-password-test-value';
    const app = { config: { encrypt_key: 'test-only-encryption-value', session_secret: 'test-only-session-value' } };
    let successes = 0;
    let failures = 0;
    const contextHelper = {
      ...helper,
      app,
      renderSuccess: () => successes++,
      renderFail: () => failures++,
    };
    const sendEmailInfo = { email, password, issuedAt };
    const mailService = {
      app,
      ctx: { helper: contextHelper },
      _renderTemplate: () => '',
    };
    await MailTemplateService.prototype._buildEmailContent.call(mailService, 'password_reset', null, sendEmailInfo);

    let retrieveTime = issuedAt;
    let rendered = 0;
    let updates = 0;
    const tokenId = sendEmailInfo.token;
    const ctx = {
      app,
      query: { key: tokenId },
      request: { body: { tokenId, password: 'new-password', confirmPassword: 'new-password' } },
      helper: contextHelper,
      __: key => key,
      render: async () => rendered++,
      service: {
        user: {
          findOne: async () => ({ id: 1, email, password, retrieve_time: retrieveTime }),
          consumePasswordReset: async () => {
            updates++;
            retrieveTime = null;
            return true;
          },
        },
      },
    };

    await RegUserController.reSetPass(ctx);
    await RegUserController.updateNewPsd(ctx);
    await RegUserController.updateNewPsd(ctx);
    retrieveTime = issuedAt + 1;
    await RegUserController.updateNewPsd(ctx);
    assert.deepStrictEqual(
      { rendered, successes, failures, updates },
      { rendered: 1, successes: 1, failures: 2, updates: 1 }
    );

    const expired = { email, password, secret: app.config.session_secret, issuedAt: Date.now() - 86400001 };
    retrieveTime = expired.issuedAt;
    const expiredToken = contextHelper.encrypt(JSON.stringify(expired), app.config.encrypt_key);
    ctx.query.key = expiredToken;
    ctx.request.body.tokenId = expiredToken;
    await RegUserController.reSetPass(ctx);
    await RegUserController.updateNewPsd(ctx);
    assert.deepStrictEqual(
      { rendered, successes, failures, updates },
      { rendered: 1, successes: 1, failures: 4, updates: 1 }
    );
  });

  it('requires the stored password and issue time to match in both database updates', async () => {
    const user = { id: 42, email: 'user@example.test', password: 'stored-value', retrieve_time: Date.now() };
    const { id, ...credentials } = user;
    const maria = {
      _ensureConnection: async () => {},
      findById: () => assert.fail('No record was updated'),
      model: {
        async update(data, { where }) {
          assert.deepStrictEqual(where, user);
          assert.strictEqual(data.retrieve_time, null);
          return [0];
        },
      },
    };
    const mongo = {
      _preprocessDataForUpdate: data => data,
      model: {
        async findOneAndUpdate(query, { $set }) {
          assert.deepStrictEqual(query, { _id: id, ...credentials });
          assert.strictEqual($set.retrieve_time, null);
          return null;
        },
      },
    };
    assert.strictEqual(await UserMariaRepository.prototype.consumePasswordReset.call(maria, user, 'new'), null);
    assert.strictEqual(await UserMongoRepository.prototype.consumePasswordReset.call(mongo, user, 'new'), null);
  });

  it('checks IPv4 and IPv6 ranges and resolves client addresses from trusted proxy hops', () => {
    const trusted = createIpMatcher(['10.0.0.5', '10.0.0.6']);
    const allowed = createIpMatcher(['192.0.2.0/24', '2001:db8::/32']);
    assert(allowed('::ffff:192.0.2.25'));
    assert(allowed('2001:db8::5'));
    assert(!allowed('198.51.100.2'));
    assert.strictEqual(parseIpRange('10.0.0.5/33'), null);
    assert.strictEqual(resolveClientIp('198.51.100.2', '', trusted), '198.51.100.2');
    assert.strictEqual(resolveClientIp('10.0.0.5', '192.0.2.25, 10.0.0.6', trusted), '192.0.2.25');
    assert.strictEqual(resolveClientIp('10.0.0.5', '', trusted), null);
  });
});
