'use strict';

const { createHash } = require('crypto');
const { RateLimitError } = require('../exceptions');
const { createIpMatcher, resolveClientIp } = require('./ip-range');

const WINDOW_SECONDS = 15 * 60;
const MAX_ATTEMPTS_PER_ACCOUNT = 10;
const MAX_ATTEMPTS_PER_IP = 50;
const localWindows = new WeakMap();

// Each Redis command updates one key atomically, including its expiration.
const incrementWithExpiry = `
  local count = redis.call('INCR', KEYS[1])
  if count == 1 then
    redis.call('EXPIRE', KEYS[1], ARGV[1])
  end
  return count
`;

async function increment(app, key, window, retryAfter) {
  if (app.redis) {
    return app.redis.eval(incrementWithExpiry, 1, key, retryAfter);
  }

  let state = localWindows.get(app);
  if (!state || state.window !== window) {
    state = { window, counts: new Map() };
    localWindows.set(app, state);
  }
  const count = (state.counts.get(key) || 0) + 1;
  state.counts.set(key, count);
  return count;
}

async function assertLoginAllowed(app, ctx, account) {
  const peer = ctx.req?.socket?.remoteAddress;
  const trusted = app.config.apiKeyTrustedProxies || [];
  const ip = resolveClientIp(peer, ctx.get('X-Forwarded-For'), createIpMatcher(trusted)) || peer || 'unknown';
  const namespace = app.config.cache?.namespace || app.name || 'doracms';
  const now = Math.floor(Date.now() / 1000);
  const window = Math.floor(now / WINDOW_SECONDS);
  const retryAfter = WINDOW_SECONDS - (now % WINDOW_SECONDS);

  for (const [kind, value, limit] of [
    ['ip', ip, MAX_ATTEMPTS_PER_IP],
    ['account', account, MAX_ATTEMPTS_PER_ACCOUNT],
  ]) {
    const digest = createHash('sha256').update(value).digest('hex');
    const key = `${namespace}:password-login:${window}:${kind}:${digest}`;
    if ((await increment(app, key, window, retryAfter)) > limit) {
      ctx.set('Retry-After', String(retryAfter));
      throw new RateLimitError(limit, WINDOW_SECONDS, retryAfter);
    }
  }
}

module.exports = { assertLoginAllowed };
