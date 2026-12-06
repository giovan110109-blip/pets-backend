const { HttpError, Response } = require('../../utils/response')
const PUBLIC = '/api/pets/assets'
const respond = (handler) => async (ctx) => {
  ctx.set('Cache-Control', 'no-store')
  try { ctx.body = Response.success(await handler(ctx)) }
  catch (error) {
    if (error instanceof HttpError) throw error
    throw new HttpError(ctx.method === 'DELETE' ? '清理未完成，请重新执行删除' : '素材库暂时不可用', 500)
  }
}

function mountPublicAssetRoutes(router, assets) {
  router.get(PUBLIC, respond((ctx) => assets.list({ kind: ctx.query.kind, before: ctx.query.before })))
  router.get(PUBLIC + '/:id/thumbnail', async (ctx) => {
    ctx.set('Cache-Control', 'no-store')
    try {
      ctx.body = await assets.thumbnail(ctx.params.id, 'role')
      ctx.type = 'image/webp'
    } catch (error) {
      if (error instanceof HttpError) throw error
      throw new HttpError('素材缩略图暂不可用', 503)
    }
  })
  router.get(PUBLIC + '/:id', respond((ctx) => assets.detail(ctx.params.id)))
  return router
}
module.exports = { mountPublicAssetRoutes, respond }
