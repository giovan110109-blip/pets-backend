const Router = require('@koa/router')
const koaBody = require('koa-body')
const { MAX_VISIT_ART_BYTES } = require('../../services/petVisitArt')
const { getSessionUser } = require('../../services/petAccountService')
const social = require('../../services/petSocialService')
const { HttpError, Response } = require('../../utils/response')

const router = new Router({ prefix: '/api/pets/social' })
// The visit can contain both base64 animation and the legacy custom still.
// Parse this bounded larger body only after authenticating the visit sender.
const visitJson = koaBody({ multipart: false, urlencoded: false, text: false, jsonLimit: '768kb' })
async function auth(ctx, next) {
  ctx.set('Cache-Control', 'private, no-store')
  ctx.vary('Authorization')
  ctx.state.petUser = await getSessionUser(ctx.get('Authorization'))
  try {
    await next()
  } catch (error) {
    if (error instanceof HttpError && error.details?.retryAfterSeconds) {
      ctx.set('Retry-After', String(error.details.retryAfterSeconds))
    }
    throw error
  }
}

router.get('/capabilities', auth, (ctx) => {
  ctx.body = Response.success({ version: 1, photoVersion: 2, visitVersion: 2, visitArtVersion: 1, visitArtMaxBytes: MAX_VISIT_ART_BYTES })
})
router.get('/album', auth, async ctx => {ctx.body=Response.success(await social.album(ctx.state.petUser,ctx.query))})
router.get('/album/count', auth, async ctx => {ctx.body=Response.success(await social.albumCount(ctx.state.petUser,ctx.query))})
router.post('/photo/:id/favorite', auth, async ctx => {ctx.body=Response.success(await social.favorite(ctx.state.petUser,ctx.params.id,ctx.request.body ?? {}))})
router.get('/recent', auth, async (ctx) => {
  ctx.body = Response.success(await social.recent(ctx.state.petUser))
})
router.get('/record', auth, async (ctx) => {
  ctx.body = Response.success(await social.record(ctx.state.petUser, ctx.query))
})
router.get('/', auth, async (ctx) => {
  ctx.body = Response.success(await social.history(ctx.state.petUser, ctx.query))
})
router.post('/visit', auth, visitJson, async (ctx) => {
  ctx.body = Response.success(await social.create(ctx.state.petUser, 'visit', ctx.request.body ?? {}))
})
router.post('/photo', auth, async (ctx) => {
  ctx.body = Response.success(await social.create(ctx.state.petUser, 'photo', ctx.request.body ?? {}))
})
router.post('/photo/:id/respond', auth, async (ctx) => {
  ctx.body = Response.success(await social.respond(ctx.state.petUser, ctx.params.id, ctx.request.body ?? {}))
})
module.exports = router
