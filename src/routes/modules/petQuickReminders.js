const Router = require('@koa/router')
const { assertProductAccess, getSessionUser } = require('../../services/petAccountService')
const User = require('../../models/user')
const { HttpError, Response } = require('../../utils/response')
const service = require('../../services/petQuickReminderService')
const { getConversation, otherMember, canSend } = require('../../services/petFriendService')

const router = new Router()
const BASE = service.BASE_PATH
router.use(BASE, async (ctx, next) => {
  ctx.set('Cache-Control', 'private, no-store')
  ctx.vary('Authorization')
  ctx.state.quickReminderUser = await getSessionUser(ctx.get('Authorization'))
  await next()
})

router.get(BASE, async (ctx) => {
  const { _id } = ctx.state.quickReminderUser
  const { conversationId } = ctx.query
  const pair = await getConversation(_id, conversationId)
  if (conversationId !== undefined && !pair) throw new HttpError('未找到该好友会话', 404)
  const recipient = pair && canSend(pair) ? otherMember(pair, _id) : null
  if (conversationId !== undefined && !recipient) throw new HttpError('当前好友关系不可发送提醒', 403)
  if (recipient) await assertProductAccess(await User.findById(recipient).select('status roleIds').lean())
  if (ctx.query.roleActions === '1') {
    if (!recipient) throw new HttpError('当前好友关系不可发送提醒', 403)
    ctx.body = Response.success(await service.listRoleReminders(recipient))
    return
  }
  ctx.body = Response.success(await service.listOfficialReminders(recipient))
})

router.put(BASE + '/active-role', async (ctx) => {
  const { roleKey, source } = ctx.request.body || {}
  ctx.body = Response.success(await service.setActiveRole(ctx.state.quickReminderUser._id, roleKey, source))
})

router.get(BASE + '/role-preferences/:roleKey', async (ctx) => {
  ctx.body = Response.success(await service.getRolePreferences(ctx.state.quickReminderUser._id, ctx.params.roleKey))
})

router.put(BASE + '/role-preferences/:roleKey', async (ctx) => {
  ctx.body = Response.success(await service.getRolePreferences(ctx.state.quickReminderUser._id, ctx.params.roleKey, ctx.request.body ?? null))
})

router.get(BASE + '/actions/:id/manifest', async (ctx) => {
  const { manifest } = await service.getOfficialAction(ctx.state.quickReminderUser._id, ctx.params.id)
  ctx.body = Response.success(manifest)
})

router.get(BASE + '/actions/:id/sheet.webp', async (ctx) => {
  const { sheet } = await service.getOfficialAction(ctx.state.quickReminderUser._id, ctx.params.id)
  ctx.type = 'image/webp'
  ctx.body = sheet
})

module.exports = router
