const Router = require('@koa/router')
const { connection } = require('mongoose')
const { getSessionUser } = require('../../services/petAccountService')
const friends = require('../../services/petFriendService')
const push = require('../../services/petChatPushService')
const { sendGameReminder } = require('../../services/petGameReminder')
const Friendship = require('../../models/petFriendship')
const User = require('../../models/user')
const { makeStore, pairKey, peerKey } = require('../../services/petGomokuService')
const { Response, HttpError } = require('../../utils/response')

const store = makeStore(() => connection.db.collection('pet_gomoku_games'), {
  onCommit: (participants, actorId) => push.publish(participants, 'dirty', actorId),
})
const prefix = '/api/pets/games/gomoku'

function createRouter({ getUser = getSessionUser, friendProfile = friends.profile, gameStore = store, notify = null } = {}) {
  const router = new Router({ prefix })
  async function scope(ctx, next) {
    ctx.set('Cache-Control', 'private, no-store')
    ctx.vary('Authorization')
    const user = await getUser(ctx.get('Authorization'))
    const input = ctx.method === 'GET' || ctx.method === 'HEAD' ? ctx.query : ctx.request.body || {}
    const peer = peerKey(user._id, input.peerId)
    if ((await friendProfile(user._id, peer)).friendStatus !== 'friend') {
      throw new HttpError('只能和当前好友下棋', 404)
    }
    ctx.state.gomoku = { userId: user._id, user, peer, input }
    await next()
  }
  router.get('/', scope, async ctx => {
    const { userId, peer } = ctx.state.gomoku
    ctx.body = Response.success({ game: await gameStore.get(userId, peer) })
  })
  router.post('/start', scope, async ctx => {
    const { userId, user, peer, input } = ctx.state.gomoku
    const game = await gameStore.start(userId, peer, input.x, input.y)
    // A duplicate start only retries delivery of the same reminder, not a new row.
    if (game?.version === 1 && game.you === 'black' && game.status === 'active') await notify?.(user,{peerId:peer},'gomokuStart',game.id,game.version)
    ctx.body = Response.success({ game })
  })
  router.post('/move', scope, async ctx => {
    const { userId, peer, input } = ctx.state.gomoku
    // The store publishes a non-chat dirty event to both boards after committing the move.
    // Only the original invitation belongs in the conversation.
    const game = await gameStore.move(userId, peer, input.gameId, input.version, input.x, input.y)
    ctx.body = Response.success({ game })
  })
  router.post('/cancel', scope, async ctx => {
    const { userId, peer, input } = ctx.state.gomoku
    ctx.body = Response.success({ game: await gameStore.cancel(userId, peer, input.gameId) })
  })
  router.post('/decline', scope, async ctx => {
    const { userId, peer, input } = ctx.state.gomoku
    ctx.body = Response.success({ game: await gameStore.decline(userId, peer, input.gameId) })
  })
  router.post('/resign', scope, async ctx => {
    const { userId, peer, input } = ctx.state.gomoku
    ctx.body = Response.success({ game: await gameStore.resign(userId, peer, input.gameId, input.version) })
  })
  return router
}

async function listGameNotices(userId, knownPairs) {
  // The aggregate poll already has the user's existing friendships. Only fetch
  // profiles for actual pending games, not for the entire friend list every time.
  const pairs = knownPairs ?? await Friendship.find({
    memberIds: userId, active: true, everAccepted: true, blockedBy: { $size: 0 },
  }).select('memberIds active everAccepted blockedBy').lean()
  const keys = pairs.filter(pair => pair.everAccepted && friends.canSend(pair))
    .map(pair => friends.otherMember(pair, userId)).filter(Boolean).map(peer => pairKey(userId, peer))
  const notices = await store.notices(userId, keys)
  if (!notices.length) return []
  const active = await User.find({ _id: { $in: notices.map(notice => notice.peerId) }, status: 'active' }).select('_id').lean()
  const ids = new Set(active.map(peer => String(peer._id)))
  return notices.filter(notice => ids.has(notice.peerId))
}

module.exports = createRouter({notify:sendGameReminder})
module.exports.createRouter = createRouter
module.exports.listGameNotices = listGameNotices
