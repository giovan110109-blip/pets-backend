const koaBody = require('koa-body')
const { getAdminUser, runInAuthorityScope } = require('../services/petAccountService')

const adminRoute = /^\/api\/admin\/(?:pet-assets(?:\/|$)|pet-chat(?:\/|$)|pet-overview\/groups\/?$)/i
const publicUpload = require('./modules/petUpload')
const scopes = require('../services/petRequestScopes')
const json = koaBody({ multipart: false, urlencoded: false, text: false, jsonLimit: '512kb' })
const businessRoutes = [
  './modules/petAssetManagement', './modules/petChat', './modules/petQuickReminders',
  './modules/petReminders', './modules/petSocial', './modules/petPresence', './modules/petOverview',
  './modules/petGomoku', './modules/petDrawGame',
]

function mountBusiness(app, { releases = false, gamePlugins = false, gamePluginAdmin = false, gamePluginAssetOrigin, gamePluginArchiveDir } = {}) {
  app.use(runInAuthorityScope)
  const releaseRoute = /^\/(?:api\/admin\/pet-releases|updates\/pets\/(?:windows\/x64|macos\/arm64))(?:\/|$)/i
  const releaseAdmin = /^\/api\/admin\/pet-releases(?:\/|$)/i
  const parseForm = releases && koaBody({ json: false, text: false, multipart: false, formLimit: '1kb' })
  const releaseService = releases && require('../services/petReleaseService')
  const releaseRateLimit = releases && require('../middleware/rateLimitTimestamp')()
  if (releases) app.use((ctx, next) => releaseRoute.test(ctx.path) ? releaseRateLimit(ctx, next) : next())
  app.use(async (ctx, next) => {
    if (adminRoute.test(ctx.path) || releases && releaseAdmin.test(ctx.path)) {
      ctx.set('Cache-Control', 'private, no-store')
      ctx.vary('Authorization')
      ctx.state.user = await getAdminUser(ctx.get('Authorization') || (ctx.get('X-Admin-Token') ? 'Bearer ' + ctx.get('X-Admin-Token') : ''))
    }
    if ((gamePlugins || gamePluginAdmin) && ctx.method==='POST' && ctx.path==='/api/admin/pet-game-plugins/imports') return next()
    if (releases && releaseService.isPetInstallPost(ctx)) return parseForm(ctx, next)
    if (releases && releaseService.isPetReleaseUpload(ctx)) return next()
    if (ctx.method === 'POST' && /^\/api\/pets\/social\/visit\/?$/.test(ctx.path)) return next()
    if (!scopes.desktopPublicAsset(ctx) && ['POST', 'PUT', 'PATCH'].includes(ctx.method)) return json(ctx, next)
    return next()
  })
  for (const name of businessRoutes) {
    const router = require(name)
    app.use(router.routes()).use(router.allowedMethods())
  }
  if (gamePlugins || gamePluginAdmin) {
    const pluginRouter=require('./modules/petGamePlugins').createRouter({assetSite:gamePluginAssetOrigin,archiveDir:gamePluginArchiveDir,
      players:gamePlugins,sameOriginAdmin:gamePluginAdmin})
    app.use(pluginRouter.routes()).use(pluginRouter.allowedMethods())
  }
  // A general upload or account-avatar upload is deliberately not served here.
  app.use(publicUpload.routes())
  if (releases) {
    const releaseRouter = require('./modules/petReleases')
    app.use(releaseRouter.routes()).use(releaseRouter.allowedMethods())
  }
}
module.exports = { mountBusiness }
