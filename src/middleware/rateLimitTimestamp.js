const { Response } = require('../utils/response');
const { isPetFeed, isPetInstallPost } = require('../services/petReleaseService');
const { getSessionUser } = require('../services/petAccountService');
const { HttpError } = require('../utils/response');

const MAX_MAP_SIZE = 10000;
const CLEANUP_INTERVAL = 60 * 1000;
const PET_RANGE_MAX = 240;
const PET_INSTALLER_PATH = /^\/updates\/pets\/windows\/x64\/Pets-Setup-\d+\.\d+\.\d+-x64\.exe$/;

module.exports = function rateLimitTimestamp(options = {}) {
  const windowMs = options.windowMs || 10 * 1000;
  const max = options.max || 20;
  const header = (options.header || 'x-request-timestamp').toLowerCase();
  const maxSkewMs = options.maxSkewMs || 5 * 60 * 1000;
  const hits = new Map();

  setInterval(() => {
    const now = Date.now();
    for (const [key, list] of hits) {
      const recent = list.filter((t) => now - t < windowMs);
      if (recent.length === 0) {
        hits.delete(key);
      } else {
        hits.set(key, recent);
      }
    }
  }, CLEANUP_INTERVAL).unref();

  return async (ctx, next) => {
    if ((ctx.method === 'GET' || ctx.method === 'HEAD') && (ctx.path === '/health' || ctx.path === '/api/health')) {
      return next();
    }
    const url = ctx.request.url || ctx.url || '';
    const isPublicShareRequest =
      /\/share(?:\/|\?|$)/.test(url) || url.includes('/share-image');

    if (url.includes('/upload') || url.includes('/generate-qr-code') || url.includes('/preview') || isPublicShareRequest || url.includes('/s/')) {
      return await next();
    }

    const now = Date.now();
    const tsRaw = ctx.get(header);
    const ts = Number(tsRaw);
    const hasTimestamp = Boolean(tsRaw) && Number.isFinite(ts);
    const isAccessLogPing = ctx.path === '/api/access-logs/ping';
    const isPublicAvatar = (ctx.method === 'GET' || ctx.method === 'HEAD') &&
      /^\/api\/(messages|comments)\/[a-f0-9]{24}\/avatar\/?$/i.test(ctx.path);

    // sendBeacon 和 img 无法附带自定义请求头，这些请求仍受下方 IP 限流约束。
    if (!hasTimestamp && !isAccessLogPing && !isPublicAvatar && !isPetFeed(ctx) && !isPetInstallPost(ctx)) {
      ctx.status = 400;
      ctx.body = Response.error('无效时间戳', 400);
      return;
    }

    if (hasTimestamp && Math.abs(now - ts) > maxSkewMs) {
      ctx.status = 400;
      ctx.body = Response.error('时间戳偏差过大', 400);
      return;
    }

    let key = `${ctx.ip || ctx.request.ip || 'unknown'}:${ctx.path}`;
    let limit = max;
    let recent = (hits.get(key) || []).filter((t) => now - t < windowMs);

    // 只有有效账号会话的安装包小分段使用独立额度；整包回退不会被差分请求耗尽。
    if (recent.length < max && ctx.method === 'GET' && PET_INSTALLER_PATH.test(ctx.path) && !ctx.get('If-Range')) {
      const range = /^bytes=(\d+)-(\d+)$/.exec(ctx.get('Range'));
      const rangeSize = range ? Number(range[2]) - Number(range[1]) + 1 : 0;
      if (rangeSize > 0 && rangeSize <= 16 * 1024 * 1024) {
        try {
          ctx.state.petFeedAccount = await getSessionUser(ctx.get('Authorization'));
        } catch (error) {
          // 未授权请求仍使用普通额度，后续路由负责返回正确的授权状态。
          if (!(error instanceof HttpError)) throw error;
        }
        if (ctx.state.petFeedAccount) {
          key += ':pet-differential';
          limit = Math.max(PET_RANGE_MAX, max);
          recent = (hits.get(key) || []).filter((t) => now - t < windowMs);
        }
      }
    }
    recent.push(now);

    if (hits.size >= MAX_MAP_SIZE) {
      const oldestKey = hits.keys().next().value;
      if (oldestKey) {
        hits.delete(oldestKey);
      }
    }

    hits.set(key, recent);

    if (recent.length > limit) {
      ctx.status = 429;
      ctx.set('Retry-After', String(Math.ceil(windowMs / 1000)));
      ctx.body = Response.error('请求过于频繁，请稍后再试', 429);
      return;
    }

    await next();
  };
};
