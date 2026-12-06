const Router = require('@koa/router')
const { requireAdminPermission } = require('../../middleware/requirePermission')
const { HttpError, Response } = require('../../utils/response')
const { getSessionUser } = require('../../services/petAccountService')
const assets = require('../../services/petPublicAssetService')
const router = new Router()
const ADMIN = '/api/admin/pet-assets'
const PUBLIC = '/api/pets/assets'
const guard = requireAdminPermission('admin.pet-assets.manage')
const respond = (handler) => async (ctx) => {
  ctx.set('Cache-Control', 'no-store')
  try { ctx.body = Response.success(await handler(ctx)) }
  catch (error) {
    if (error instanceof HttpError) throw error
    throw new HttpError(ctx.method === 'DELETE' ? '清理未完成，请重新执行删除' : '素材库暂时不可用', 500)
  }
}
router.get(PUBLIC, respond((ctx) => assets.list({ kind: ctx.query.kind, before: ctx.query.before })))
router.get(PUBLIC + '/owned-actions', respond(async (ctx) => {
  const user = await getSessionUser(ctx.get('Authorization'))
  const ids = ctx.query.ids
  if (typeof ids !== 'string' || ids.length > 3750) throw new HttpError('查询参数无效', 400)
  return { ...await assets.ownedActions(String(user._id), ctx.query.roleId, ids ? ids.split(',') : []),
    visibilityEnabled: process.env.PETS_ACTION_VISIBILITY_ENABLED === '1' }
}))
router.patch(PUBLIC + '/:id/visibility', respond(async (ctx) => {
  if (process.env.PETS_ACTION_VISIBILITY_ENABLED !== '1') throw new HttpError('动作公开状态切换尚未启用', 503)
  const user = await getSessionUser(ctx.get('Authorization'))
  return assets.setActionVisibility(String(user._id), ctx.params.id, ctx.request.body?.hidden)
}))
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
router.get(ADMIN, guard, respond((ctx) => assets.list({ ...ctx.query, admin: true })))
router.get(ADMIN + '/:id/thumbnail', guard, async (ctx) => {
  ctx.set('Cache-Control', 'private, no-store')
  ctx.vary('Authorization')
  try {
    ctx.body = await assets.thumbnail(ctx.params.id)
    ctx.type = 'image/webp'
  } catch (error) {
    if (error instanceof HttpError) throw error
    throw new HttpError('素材缩略图暂不可用', 503)
  }
})

router.patch(ADMIN + '/:id', guard, respond((ctx) => assets.rename(ctx.params.id, ctx.request.body?.name)))
router.delete(ADMIN + '/:id', guard, respond((ctx) => assets.remove(ctx.params.id)))
module.exports = router
