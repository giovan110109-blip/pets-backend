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

const outbox = require('../../services/petResultOutbox')
const collection = () => connection.db.collection('pet_gomoku_games')
const archive=require('../../services/petGameArchive')
async function archiveRounds(row) {
  const eligible=['won','draw'].includes(row.status)
  await archive.save([...(eligible?[row]:[]),...(row.archiveMigrated?[]:row.history||[])].map(g=>archive.chess(g,'friend:'+row._id)))
}
async function migrateArchive(scopes) {
  const ids=[...scopes.keys()].filter(k=>k.startsWith('friend:')).map(k=>k.slice(7))
  if(!ids.length)return
  const c=collection()
  const cursor=c.find({_id:{$in:ids},$or:[{archiveMigrated:{$ne:true}},
    {status:{$in:['won','draw']},$expr:{$ne:[{$ifNull:['$archivedGame','']},'$gameId']}}]})
  for await(const row of cursor){
    await archiveRounds(row)
    await c.updateOne({_id:row._id,gameId:row.gameId,version:row.version},
      {$set:{archiveMigrated:true,...(['won','draw'].includes(row.status)?{archivedGame:row.gameId}:{})}})
  }
}
const store = makeStore(() => connection.db.collection('pet_gomoku_games'), {
  archiveRounds,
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
  router.get('/overview',async ctx=>{
    ctx.set('Cache-Control','private, no-store');ctx.vary('Authorization')
    const user=await getUser(ctx.get('Authorization'))
    const {friendships}=await friends.list(user._id)
    const ids=friendships.filter(f=>f.canSend).map(f=>f.peer.id).slice(0,400)
    ctx.body=Response.success({scopes:await gameStore.overview(user._id,ids)})
  })
  router.get('/', scope, async ctx => {
    const { userId, peer } = ctx.state.gomoku
    ctx.body = Response.success({ game: await gameStore.get(userId, peer) })
  })
  router.get('/history', scope, async ctx => {
    const {userId,peer,input} = ctx.state.gomoku
    const id = input.gameId
    if (id !== undefined && (typeof id!=='string'||!/^[a-f0-9-]{36}$/i.test(id))) throw new HttpError('棋局标识无效',400)
    const result=await gameStore.history(userId,peer,id)
    if(id&&!result.game&&gameStore===store)result.game=await archive.detail('gomoku',id,{key:'friend:'+pairKey(userId,peer),userId:String(userId),members:[String(userId),peer],peerId:peer})
    if (id && !result.game) throw new HttpError('没有这局棋谱',404)
    ctx.body=Response.success(result)
  })
  router.post('/start', scope, async ctx => {
    const { userId, user, peer, input } = ctx.state.gomoku
    const game = await gameStore.start(userId, peer, input.x, input.y, input.guestFirst === true)
    // A duplicate start only retries delivery of the same reminder, not a new row.
    const gameMessage = game?.version === 1 && game.invite?.canCancel && game.status === 'active'
      ? await notify?.(user,{peerId:peer},'gomokuStart',game.id,game.version) : undefined
    ctx.body = Response.success({ game, gameMessage })
  })
  async function finish({user,peer}, game) {
    if (game.status !== 'won' && game.status !== 'draw') return
    const outcome = game.status === 'draw' ? 'tie' : game.winner === game.you ? 'sender' : 'peer'
    const winner = game.winner === 'black' ? '黑棋' : '白棋'
    const reason = game.endReason === 'resigned' ? '认输结束' : '五子连线'
    const result = outcome === 'tie' ? '五子棋平局' : `五子棋 · ${winner}获胜 · ${reason}`
    if (gameStore === store) {
      const e = outbox.event(user,{peerId:peer},'gomokuResult',game.id,game.version,{text:result+' · 共 '+game.moves.length+' 手',outcome},[user._id,peer])
      return outbox.deliver(collection(),pairKey(user._id,peer),e,notify)
    }
    return notify?.(user,{peerId:peer},'gomokuResult',game.id,game.version,`${result} · 共 ${game.moves.length} 手`,outcome)
  }
  router.post('/move', scope, async ctx => {
    const { userId, peer, input } = ctx.state.gomoku
    const game = await gameStore.move(userId, peer, input.gameId, input.version, input.x, input.y, ctx.state.gomoku.user)
    ctx.body = Response.success({ game, gameMessage:await finish(ctx.state.gomoku,game) })
  })
  router.post('/cancel', scope, async ctx => {
    const { userId, peer, input } = ctx.state.gomoku
    ctx.body = Response.success({ game: await gameStore.cancel(userId, peer, input.gameId) })
  })
  router.post('/decline', scope, async ctx => {
    const { userId, peer, input } = ctx.state.gomoku
    ctx.body = Response.success({ game: await gameStore.decline(userId, peer, input.gameId) })
  })
  router.post('/offer',scope,async ctx=>{
    const {user,userId,peer,input}=ctx.state.gomoku
    const game=await gameStore.negotiate(userId,peer,input,user)
    const gameMessage=input.type==='draw'&&input.decision==='accept'?await finish(ctx.state.gomoku,game):undefined
    ctx.body=Response.success({game,gameMessage})
  })
  router.post('/resign', scope, async ctx => {
    const { userId, peer, input } = ctx.state.gomoku
    const game = await gameStore.resign(userId, peer, input.gameId, input.version, ctx.state.gomoku.user)
    ctx.body = Response.success({ game, gameMessage:await finish(ctx.state.gomoku,game) })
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
  if (connection.readyState === 1 && keys.length) await outbox.replay(collection(),{_id:{$in:keys}},userId,sendGameReminder)
  const notices = await store.notices(userId, keys)
  if (!notices.length) return []
  const active = await User.find({ _id: { $in: notices.map(notice => notice.peerId) }, status: 'active' }).select('_id').lean()
  const ids = new Set(active.map(peer => String(peer._id)))
  return notices.filter(notice => ids.has(notice.peerId))
}

module.exports = createRouter({notify:sendGameReminder})
module.exports.createRouter = createRouter
module.exports.listGameNotices = listGameNotices
module.exports.migrateArchive=migrateArchive
