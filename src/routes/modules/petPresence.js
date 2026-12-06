const Router = require('@koa/router')
const { getSessionUser } = require('../../services/petAccountService')
const presence = require('../../services/petPresenceService')
const { Response } = require('../../utils/response')

const router = new Router()
router.post('/api/pets/presence', async (ctx) => {
  ctx.set('Cache-Control', 'private, no-store')
  ctx.vary('Authorization')
  const user = await getSessionUser(ctx.get('Authorization'))
  ctx.body = Response.success(await presence.query(user._id, ctx.request.body ?? {}))
})

module.exports = router
