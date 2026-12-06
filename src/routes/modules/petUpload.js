const Router = require('@koa/router')
const { desktopPublicAsset } = require('../../services/petRequestScopes')
const { uploadPublicAsset } = require('../../controllers/petPublicAssetController')
const router = new Router()
router.post('/api/upload', async (ctx, next) => {
  if (!desktopPublicAsset(ctx)) return next()
  return uploadPublicAsset(ctx)
})
module.exports = router
