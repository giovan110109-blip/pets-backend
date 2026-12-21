const Koa = require('koa')
const Router = require('@koa/router')
const { HttpError } = require('./utils/response')
const { mountPublicAssetRoutes } = require('./routes/modules/petAssets')
const requestLogger = require('./middleware/logger')
const requestInfo = require('./middleware/requestInfo')
const errorHandler = require('./middleware/errorHandler')

function createApp({ reader, checkReady, business = false, releases = false, gamePlugins = false, gamePluginAdmin = false, gamePluginAssetOrigin, gamePluginArchiveDir, publicBase = '/uploads/files' }) {
  const app = new Koa()
  const router = new Router()
  app.use(requestLogger).use(requestInfo).use(errorHandler)
  router.get('/healthz', (ctx) => { ctx.body = { ok: true } })
  router.get('/readyz', async (ctx) => {
    ctx.set('Cache-Control', 'no-store')
    try { await checkReady() }
    catch { ctx.status = 503; ctx.body = { ok: false }; return }
    ctx.body = { ok: true }
  })
  router.get(publicBase + '/:filename(pet-community-[a-f0-9]{24}-[0-9]{1,2}[.]webp)', async (ctx) => {
    const asset = await reader.file(ctx.params.filename)
    ctx.set('Cache-Control', 'no-store')
    ctx.set('X-Content-Type-Options', 'nosniff')
    ctx.type = 'image/webp'
    ctx.length = asset.bytes
    if (ctx.method === 'HEAD') { asset.stream.destroy(); ctx.status = 200; return }
    ctx.body = asset.stream
  })
  if (!business) mountPublicAssetRoutes(router, reader)
  app.use(router.routes()).use(router.allowedMethods({ throw: true, methodNotAllowed: () => new HttpError('不支持该操作', 405), notImplemented: () => new HttpError('不支持该操作', 501) }))
  if (business) require('./routes/business').mountBusiness(app, { releases, gamePlugins, gamePluginAdmin, gamePluginAssetOrigin, gamePluginArchiveDir })
  return app
}
module.exports = { createApp }
