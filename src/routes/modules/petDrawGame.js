const Router = require('@koa/router')
const { randomBytes } = require('node:crypto')
const { HttpError, Response } = require('../../utils/response')
const { getSessionUser, assertProductAccess } = require('../../services/petAccountService')
const friends = require('../../services/petFriendService')
const groups = require('../../services/petGroupService')
const push = require('../../services/petChatPushService')
const { sendGameReminder } = require('../../services/petGameReminder')
const User = require('../../models/user')
const Games = require('../../models/petDrawGame')
const Group = require('../../models/petChatGroup')
const Friendship = require('../../models/petFriendship')

const { invitation, notExpired } = require('../../services/petGameInvitation')
const waiting = game => !game.guesses.length

const router = new Router({ prefix: '/api/pets/games/draw' })
const oid = /^[a-f0-9]{24}$/i
const TERMS = Object.freeze([
  { id: 'litter-box', label: '猫砂盆', alternatives: ['猫沙盆','猫厕所','猫砂盒','猫砂箱'] },
  { id: 'paper-plane', label: '纸飞机', alternatives: ['纸飞行机'] },
  { id: 'jellyfish', label: '水母', alternatives: ['海蜇'] },
  { id: 'umbrella', label: '雨伞', alternatives: ['伞','撑伞'] },
  { id: 'ice-cream', label: '冰淇淋', alternatives: ['冰激凌','雪糕','甜筒'] },
  { id: 'snowman', label: '雪人', alternatives: ['堆雪人'] },
  { id: 'hot-air-balloon', label: '热气球', alternatives: ['热空气球'] },
  { id: 'panda', label: '熊猫', alternatives: ['大熊猫'] },
  { id: 'watermelon', label: '西瓜', alternatives: [] },
  { id: 'cactus', label: '仙人掌', alternatives: ['仙人球'] },
  { id: 'telescope', label: '望远镜', alternatives: ['天文望远镜'] },
  { id: 'coffee', label: '咖啡', alternatives: ['一杯咖啡','咖啡杯'] },
  { id: 'cat', label: '猫', alternatives: ['小猫','猫咪'] },
  { id: 'dog', label: '狗', alternatives: ['小狗','狗狗'] },
  { id: 'rabbit', label: '兔子', alternatives: ['小白兔','小兔子'] },
  { id: 'elephant', label: '大象', alternatives: ['象'] },
  { id: 'giraffe', label: '长颈鹿', alternatives: [] },
  { id: 'turtle', label: '乌龟', alternatives: ['龟','小乌龟'] },
  { id: 'penguin', label: '企鹅', alternatives: [] },
  { id: 'octopus', label: '章鱼', alternatives: ['八爪鱼'] },
  { id: 'whale', label: '鲸鱼', alternatives: ['鲸'] },
  { id: 'butterfly', label: '蝴蝶', alternatives: [] },
  { id: 'bee', label: '蜜蜂', alternatives: [] },
  { id: 'snail', label: '蜗牛', alternatives: [] },
  { id: 'owl', label: '猫头鹰', alternatives: [] },
  { id: 'fox', label: '狐狸', alternatives: [] },
  { id: 'crab', label: '螃蟹', alternatives: [] },
  { id: 'dolphin', label: '海豚', alternatives: [] },
  { id: 'banana', label: '香蕉', alternatives: [] },
  { id: 'pineapple', label: '菠萝', alternatives: ['凤梨'] },
  { id: 'strawberry', label: '草莓', alternatives: [] },
  { id: 'cherries', label: '樱桃', alternatives: ['车厘子'] },
  { id: 'carrot', label: '胡萝卜', alternatives: ['红萝卜'] },
  { id: 'corn', label: '玉米', alternatives: ['苞米'] },
  { id: 'mushroom', label: '蘑菇', alternatives: [] },
  { id: 'eggplant', label: '茄子', alternatives: [] },
  { id: 'pizza', label: '披萨', alternatives: ['比萨','披萨饼'] },
  { id: 'hamburger', label: '汉堡', alternatives: ['汉堡包'] },
  { id: 'donut', label: '甜甜圈', alternatives: ['多拿滋','甜圈'] },
  { id: 'birthday-cake', label: '生日蛋糕', alternatives: ['蛋糕'] },
  { id: 'popcorn', label: '爆米花', alternatives: [] },
  { id: 'lollipop', label: '棒棒糖', alternatives: [] },
  { id: 'dumplings', label: '饺子', alternatives: ['水饺'] },
  { id: 'bubble-tea', label: '珍珠奶茶', alternatives: ['奶茶','波霸奶茶'] },
  { id: 'bicycle', label: '自行车', alternatives: ['单车','脚踏车'] },
  { id: 'train', label: '火车', alternatives: ['列车'] },
  { id: 'sailboat', label: '帆船', alternatives: [] },
  { id: 'rocket', label: '火箭', alternatives: [] },
  { id: 'traffic-light', label: '红绿灯', alternatives: ['交通灯','交通信号灯'] },
  { id: 'lighthouse', label: '灯塔', alternatives: [] },
  { id: 'ferris-wheel', label: '摩天轮', alternatives: [] },
  { id: 'windmill', label: '风车', alternatives: [] },
  { id: 'tent', label: '帐篷', alternatives: [] },
  { id: 'kite', label: '风筝', alternatives: [] },
  { id: 'balloon', label: '气球', alternatives: [] },
  { id: 'hourglass', label: '沙漏', alternatives: [] },
  { id: 'alarm-clock', label: '闹钟', alternatives: [] },
  { id: 'magnifying-glass', label: '放大镜', alternatives: [] },
  { id: 'scissors', label: '剪刀', alternatives: [] },
  { id: 'watering-can', label: '浇水壶', alternatives: ['洒水壶','花洒壶'] },
  { id: 'toothbrush', label: '牙刷', alternatives: [] },
  { id: 'headphones', label: '耳机', alternatives: ['头戴耳机','头戴式耳机'] },
  { id: 'guitar', label: '吉他', alternatives: [] },
  { id: 'piano', label: '钢琴', alternatives: [] },
  { id: 'camera', label: '相机', alternatives: ['照相机'] },
  { id: 'key', label: '钥匙', alternatives: [] },
  { id: 'lock', label: '锁', alternatives: ['挂锁'] },
  { id: 'rainbow', label: '彩虹', alternatives: [] },
  { id: 'volcano', label: '火山', alternatives: [] },
  { id: 'crescent', label: '弯月', alternatives: ['月牙','月亮'] },
  { id: 'lightning', label: '闪电', alternatives: [] },
  { id: 'snowflake', label: '雪花', alternatives: [] },
  ...require('../../services/petDrawTerms'),
])
const termById = new Map(TERMS.map(t => [t.id,t]))
const MAX_ATTEMPTS_PER_USER = 3
const hide = () => new HttpError('互动不存在或当前账号没有权限',404)
const invalid = message => new HttpError(message,400)
const conflict = message => new HttpError(message,409)

async function auth(ctx, next) {
  ctx.set('Cache-Control','private, no-store')
  ctx.vary('Authorization')
  ctx.state.drawActor = await getSessionUser(ctx.get('Authorization'))
  ctx.state.drawUser = String(ctx.state.drawActor._id)
  await next()
}

async function friendScope(userId, peerId) {
  const ids = [userId,peerId].sort()
  let pair = await friends.getConversation(userId,'pet-friends:' + ids.join(':'))
  if (!pair) pair = await friends.legacyPair(userId)
  if (!pair || !friends.canSend(pair) || !pair.memberIds?.some(id => String(id) === peerId)) throw hide()
  const peer = await User.findById(peerId).select('status roleIds').lean()
  try { await assertProductAccess(peer) }
  catch (e) { if (e.status === 403) throw hide(); throw e }
  return { key:'friend:' + ids.join(':'), peerIds:ids, members:ids, userId }
}

async function scopeFor(userId, query) {
  if (!query || (query.peerId === undefined) === (query.groupId === undefined)) throw invalid('请选择好友或群聊')
  if (query.peerId !== undefined) {
    if (typeof query.peerId !== 'string' || !oid.test(query.peerId) || query.peerId.toLowerCase() === userId) throw invalid('好友标识无效')
    return friendScope(userId,query.peerId.toLowerCase())
  }
  const g = query.groupId
  if (typeof g !== 'string') throw invalid('群聊标识无效')
  const id = (g.startsWith(groups.PREFIX) ? g.slice(groups.PREFIX.length) : g).toLowerCase()
  if (!oid.test(id)) throw invalid('群聊标识无效')
  const group = await groups.groupFor(userId,id)
  return { key:'group:' + id, groupId:id, members:group.members.map(m => String(m.userId)), userId }
}

function normalizeStrokes(input) {
  if (!Array.isArray(input) || !input.length || input.length > 100) throw invalid('请先画一笔，最多 100 笔')
  let total = 0
  const rows = input.map(stroke => {
    const { color, width, erase, points } = stroke || {}
    if (typeof color !== 'string' || !/^#(?:[a-f0-9]{3}|[a-f0-9]{6})$/i.test(color) ||
      !Number.isInteger(width) || width < 1 || width > 32 || typeof erase !== 'boolean' ||
      !Array.isArray(points) || !points.length || points.length > 400) throw invalid('笔迹参数无效')
    total += points.length
    if (total > 3600) throw invalid('这张画太复杂了，请减少一些笔迹')
    const c = color.toLowerCase()
    const path = points.map(p => {
      if (!Array.isArray(p) || p.length !== 2 || !p.every(n => typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= 1)) throw invalid('笔迹坐标无效')
      return p.map(n => Number(n.toFixed(4)))
    })
    return { color:c.length === 4 ? '#' + [...c.slice(1)].map(n=>n+n).join('') : c, width, erase, points:path }
  })
  if (!rows.some(s => !s.erase)) throw invalid('请先画一笔')
  if (Buffer.byteLength(JSON.stringify(rows)) > 64*1024) throw invalid('这张画太大了，请减少一些笔迹')
  return rows
}

const eligibleMembers = (game, scope) => game.eligibleIds.filter(id => scope.members.includes(id))
const participates = (game,scope) => game.drawerId === scope.userId || game.eligibleIds.includes(scope.userId)
const guessesFor = (game,id) => game.guesses.filter(guess => guess.userId === id)
const attemptsLeft = count => Math.max(0,MAX_ATTEMPTS_PER_USER-count)
const canReveal = (game,scope) => game.drawerId === scope.userId ||
  (!scope.groupId && game.eligibleIds.includes(scope.userId))
function settled(game, eligible) {
  return eligible.length > 0 && eligible.every(id =>
    game.correctBy.includes(id) || attemptsLeft(guessesFor(game,id).length) === 0)
}
function roundStatus(game,scope,now) {
  if (invitation(game,waiting(game),now)?.remainingMs === 0) return 'expired'
  // 旧版留下的进行中记录也遵守三次上限，下一局可直接替换。
  return game.status === 'active' && settled(game,eligibleMembers(game,scope)) ? 'revealed' : game.status
}

// Carry one total per current member. Only a revealed round contributes points.
function standings(game, scope) {
  const totals = new Map((game.scores || []).filter(r => scope.members.includes(r.userId)).map(r => [r.userId,{...r,earned:0}]))
  const eligible = eligibleMembers(game,scope)
  let rank = 0
  for (const guess of game.guesses) {
    if (!guess.correct || !eligible.includes(guess.userId)) continue
    const {userId,nickname} = guess
    const earned = Math.max(1,3-rank++)
    totals.set(userId,{userId,nickname,earned,points:(totals.get(userId)?.points || 0)+earned})
  }
  return [...totals.values()].sort((a,b) => b.points-a.points || b.earned-a.earned)
}

function toView(game, scope, myResult, now) {
  if (!game || !participates(game,scope)) return null
  const eligible = eligibleMembers(game,scope)
  const myGuesses = guessesFor(game,scope.userId)
  const mine = myGuesses.at(-1)
  const invite = invitation(game, waiting(game), now)
  const status = roundStatus(game,scope,now)
  const remaining = attemptsLeft(myGuesses.length)
  const canGuess = status === 'active' && eligible.includes(scope.userId) &&
    !game.correctBy.includes(scope.userId) && remaining > 0
  const closed = status === 'expired' || status === 'cancelled'
  const view = {
    id:game.gameId, version:game.version, drawerId:game.drawerId, strokes:closed ? [] : game.strokes,
    status, isDrawer:game.drawerId === scope.userId,
    myCanGuess:canGuess, canReveal:status === 'active' && canReveal(game,scope),
    maxAttempts:MAX_ATTEMPTS_PER_USER,
    ...(eligible.includes(scope.userId) && !closed ? {
      myAttemptsLeft:remaining,
      myGuesses:myGuesses.map(({answer,correct})=>({answer,correct})),
    } : {}),
    correctCount:eligible.filter(id => game.correctBy.includes(id)).length,
    eligibleCount:eligible.length, updatedAt:game.updatedAt,
    ...(invite && status === 'active' ? { invite:{ ...invite, canCancel:game.drawerId === scope.userId } } : {}),
  }
  if (view.isDrawer && status === 'active' && game.guesses.length) view.progress = progressText(game)
  if (myResult || mine) view.myResult = myResult || (mine.correct ? 'correct' : 'wrong')
  if (!closed && (game.drawerId === scope.userId || status === 'revealed')) view.term = termById.get(game.termId)?.label
  if (status === 'revealed' && scope.groupId) view.standings = standings(game,scope)
  if (status === 'revealed') view.guesses = game.guesses.filter(g => eligible.includes(g.userId)).map(({userId,answer,correct,nickname})=>({userId,answer,correct,...(nickname ? {nickname} : {})}))
  return view
}

async function allowedPlayers(scope) {
  if (!scope.groupId) return scope.members.filter(id => id !== scope.userId)
  const users = await User.find({ _id:{ $in:scope.members.filter(id => id !== scope.userId) }, status:'active' }).select('status roleIds').lean()
  const results = await Promise.all(users.map(async user => {
    try { await assertProductAccess(user); return String(user._id) }
    catch (e) { if (e.status === 403) return null; throw e }
  }))
  return results.filter(Boolean).sort()
}

function validGameId(body) {
  if (typeof body?.gameId !== 'string' || !oid.test(body.gameId)) throw invalid('画局标识无效')
  return body.gameId.toLowerCase()
}

async function publish(scope, game, targets) {
  // The game row is authoritative. A missed notification is picked up by the next read.
  try { await push.publish(targets ?? scope.members,'dirty',game.gameId) }
  catch { /* optional hint */ }
}

async function start(scope, body) {
  const term = termById.get(body?.termId)
  if (!term) throw invalid('请选择有效题目')
  const strokes = normalizeStrokes(body?.strokes)
  const existing = await Games.findById(scope.key).lean()
  if (existing && roundStatus(existing,scope) === 'active' && scope.members.includes(existing.drawerId)) throw conflict('还有一局没揭晓，请先完成这一局')
  const eligibleIds = await allowedPlayers(scope)
  if (!eligibleIds.length) throw invalid('至少需要一位可以参与的好友')
  const scores = !scope.groupId || !existing ? [] : roundStatus(existing,scope) === 'revealed'
    ? standings(existing,scope).map(({userId,nickname,points}) => ({userId,nickname,points}))
    : (existing.scores || []).filter(r => scope.members.includes(r.userId))
  const patch = {
    scores,
    gameId:randomBytes(12).toString('hex'), ...(scope.peerIds ? {peerIds:scope.peerIds} : {groupId:scope.groupId}),
    drawerId:scope.userId, termId:term.id, strokes, eligibleIds, guesses:[], correctBy:[],
    version:(existing?.version ?? 0)+1, status:'active', updatedAt:new Date(),
  }
  try {
    const next = existing ?
      await Games.findOneAndUpdate({_id:scope.key,version:existing.version},{$set:patch},{new:true}).lean() :
      (await Games.create({_id:scope.key,...patch})).toObject()
    if (!next) throw conflict('画局状态已更新，请刷新后再试')
    await publish(scope,next,eligibleIds)
    return next
  } catch (e) {
    if (e.code === 11000) throw conflict('好友刚开了新一局，请刷新后再试')
    throw e
  }
}

const normalizedAnswer = value => value.normalize('NFKC').toLowerCase().replace(/[\p{White_Space}\p{Punctuation}]/gu,'')
function resultCard(view, group, reveal) {
  const ended = view.status === 'revealed'
  if (group) {
    if (!ended) return
    const winners = view.guesses.filter(g => g.correct)
    const names = winners.map(g => [...(g.nickname || '群友')].slice(0,8).join(''))
    const points = names.map((name,index) => `${name} +${Math.max(1,3-index)}`).join('、')
    return {outcome:'group',leader:names[0],text:`答案是「${view.term}」，${view.correctCount}/${view.eligibleCount} 人猜对了。` + (points ? '\n' + points : '')}
  }
  if (reveal) return {outcome:'closed',text:`提前揭晓，答案是「${view.term}」。`}
  if (view.myResult === 'correct') return {outcome:'sender',text:`猜对了！答案是「${view.term}」。`}
  return ended ? {outcome:'peer',text:`猜错了，三次机会已用完。答案是「${view.term}」。`}
    : {outcome:'miss',text:`猜错了，还可以猜 ${view.myAttemptsLeft} 次。`}
}

function progressText(row) {
  const last = row.guesses.at(-1)
  const left = attemptsLeft(guessesFor(row,last.userId).length)
  const outcome = last.correct ? '猜对了' : left ? `猜错了，还剩 ${left} 次机会` : '猜错了，机会已用完'
  return (last.nickname || '对方') + outcome
}

// Only the drawer receives live group progress. The group gets one summary on reveal.
async function groupProgress(userId, conversations) {
  const keys = conversations.map(c => 'group:' + c.conversationId.slice(groups.PREFIX.length))
  const rows = await Games.find({_id:{$in:keys},drawerId:String(userId),status:'active',
    'guesses.0':{$exists:true},updatedAt:{$gte:new Date(Date.now()-120000)}})
    .select('gameId groupId version updatedAt guesses.userId guesses.nickname guesses.correct correctBy eligibleIds').limit(20).lean()
  return rows.map(row => {
    return {id:row.gameId,gameId:row.gameId,version:row.version,conversationId:groups.PREFIX+row.groupId,
      createdAt:row.updatedAt,text:`${progressText(row)} · ${row.correctBy.length}/${row.eligibleIds.length} 人猜中`}
  })
}

async function update(scope, body, reveal, notify) {
  const gameId = validGameId(body)
  let answer, normalized
  if (!reveal) {
    if (typeof body?.answer !== 'string' || body.answer.length > 160 || /[\u0000-\u001f\u007f]/u.test(body.answer)) throw invalid('请输入 1 到 48 个字符')
    answer = body.answer.trim()
    normalized = normalizedAnswer(answer)
    if (!normalized || [...answer].length > 48) throw invalid('请输入 1 到 48 个字符')
  }
  for (let i=0;i<8;i++) {
    const existing = await Games.findById(scope.key).lean()
    if (!existing || existing.gameId !== gameId || !participates(existing,scope)) throw hide()
    if (reveal && !canReveal(existing,scope)) throw new HttpError('群聊里只有画的人能揭晓答案',403)
    if (!reveal && !existing.eligibleIds.includes(scope.userId)) throw new HttpError('画的人不用猜自己的画',403)
    const at = new Date()
    const current = toView(existing,scope,undefined,at)
    if (current.status !== 'active') return current
    let fields = { status:'revealed' }, myResult
    if (!reveal) {
      const mine = guessesFor(existing,scope.userId)
      if (existing.correctBy.includes(scope.userId)) return toView(existing,scope,'correct')
      if (mine.some(g => normalizedAnswer(g.answer) === normalized)) return toView(existing,scope,'wrong')
      if (attemptsLeft(mine.length) === 0) return current
      const t = termById.get(existing.termId)
      const correct = [t.label,...t.alternatives].some(a => normalizedAnswer(a) === normalized)
      const correctBy = correct ? [...existing.correctBy,scope.userId] : existing.correctBy
      myResult = correct ? 'correct' : 'wrong'
      const guesses = [...existing.guesses,{userId:scope.userId,answer,correct,...(scope.nickname ? {nickname:scope.nickname} : {})}]
      fields = { correctBy, guesses,
        status:settled({correctBy,guesses},eligibleMembers(existing,scope)) ? 'revealed' : 'active' }
    }
    const changed = await Games.findOneAndUpdate({_id:scope.key,gameId,version:existing.version,status:'active',...notExpired('guesses.0',at)},
      {$set:{...fields,updatedAt:at},$inc:{version:1}},{new:true}).lean()
    if (changed) {
      const view = toView(changed,scope,myResult)
      const card = resultCard(view,scope.groupId,reveal)
      if (card && notify) await notify(changed,card.text,card.outcome,card.leader)
      if (reveal || changed.status === 'revealed') await publish(scope,changed, [changed.drawerId,...eligibleMembers(changed,scope)].filter(id=>scope.members.includes(id)))
      else if (scope.members.includes(changed.drawerId)) await publish(scope,changed,[changed.drawerId])
      return view
    }
  }
  throw conflict('画局正在更新，请再试一次')
}

async function cancel(scope, body) {
  const gameId = validGameId(body)
  const existing = await Games.findById(scope.key).lean()
  if (!existing || existing.gameId !== gameId || !participates(existing,scope)) throw hide()
  if (existing.drawerId !== scope.userId) throw new HttpError('只有发起人能取消邀请',403)
  const at = new Date()
  const current = toView(existing,scope,undefined,at)
  if (current.status === 'expired' || current.status === 'cancelled') return current
  if (!current.invite) throw conflict('已经有人参与，无法取消邀请')
  const next = await Games.findOneAndUpdate({_id:scope.key,gameId,version:existing.version,status:'active',...notExpired('guesses.0',at)},
    {$set:{status:'cancelled',updatedAt:at},$inc:{version:1}},{new:true,runValidators:true}).lean()
  if (!next) throw conflict('画局状态已更新，请刷新后再试')
  await publish(scope,next,[next.drawerId,...eligibleMembers(next,scope)])
  return toView(next,scope)
}

router.get('/terms',auth,async ctx => {
  ctx.body = Response.success({terms:TERMS.map(({id,label,category})=>({id,label,category:category || '经典'}))})
})
router.get('/',auth,async ctx => {
  const scope = await scopeFor(ctx.state.drawUser,ctx.query)
  ctx.body = Response.success({game:toView(await Games.findById(scope.key).lean(),scope)})
})
router.post('/start',auth,async ctx => {
  const body = ctx.request.body
  const scope = await scopeFor(ctx.state.drawUser,body)
  const game = await start(scope,body)
  const target = scope.groupId ? {groupId:scope.groupId} : {peerId:scope.peerIds.find(id=>id!==scope.userId)}
  const gameMessage = await sendGameReminder(ctx.state.drawActor,target,'draw',game.gameId,game.version)
  ctx.body = Response.success({game:toView(game,scope),gameMessage})
})
for (const [path,reveal] of [['/guess',false],['/reveal',true]]) router.post(path,auth,async ctx => {
  const body = ctx.request.body
  const scope = await scopeFor(ctx.state.drawUser,body)
  if (scope.groupId) scope.nickname = ctx.state.drawActor.nickname || '群友'
  const target = scope.groupId ? {groupId:scope.groupId} : {peerId:scope.peerIds.find(id=>id!==scope.userId)}
  let gameMessage
  const notify = async (game,text,outcome,leader) => {
    gameMessage = await sendGameReminder(ctx.state.drawActor,target,'drawResult',game.gameId,game.version,text,outcome,leader)
  }
  const game = await update(scope,body,reveal,notify)
  ctx.body = Response.success({game,gameMessage})
})

router.post('/cancel',auth,async ctx => {
  const body = ctx.request.body
  const scope = await scopeFor(ctx.state.drawUser,body)
  ctx.body = Response.success({game:await cancel(scope,body)})
})

async function listGameNotices(userId) {
  const uid = String(userId)
  if (!oid.test(uid)) return []
  const rows = await Games.find({
    status:'active',eligibleIds:uid,correctBy:{$ne:uid},...notExpired('guesses.0'),
    $expr:{$lt:[{$size:{$filter:{input:{$ifNull:['$guesses',[]]},as:'guess',cond:{$eq:['$$guess.userId',uid]}}}},MAX_ATTEMPTS_PER_USER]},
  })
    .sort({updatedAt:-1}).limit(20).select('gameId version groupId peerIds updatedAt').lean()
  if (!rows.length) return []
  const direct = rows.filter(row=>!row.groupId && row.peerIds?.length === 2 && row.peerIds.includes(uid))
  const groupIds = rows.filter(row=>row.groupId).map(row=>row.groupId)
  const peers = direct.map(row=>row.peerIds.find(id=>id!==uid))
  const [pairs, memberships, peersActive] = await Promise.all([
    direct.length ? Friendship.find({ _id:{$in:direct.map(row=>row.peerIds.join(':'))}, memberIds:uid, active:true })
      .select('active blockedBy').lean() : [],
    groupIds.length ? Group.find({ _id:{$in:groupIds}, 'members.userId':uid }).select('_id').lean() : [],
    peers.length ? User.find({ _id:{$in:peers}, status:'active' }).select('_id').lean() : [],
  ])
  const friendPairs = new Set(pairs.filter(friends.canSend).map(row=>String(row._id)))
  const memberGroups = new Set(memberships.map(row=>String(row._id)))
  const activeIds = new Set(peersActive.map(row=>String(row._id)))
  return rows.flatMap(row=>{
    const peerId = row.peerIds?.find(id=>id!==uid)
    const target = row.groupId ?
      (memberGroups.has(row.groupId) ? {groupId:groups.PREFIX+row.groupId} : null) :
      (peerId && activeIds.has(peerId) && friendPairs.has(row.peerIds.join(':')) ? {peerId} : null)
    if (!target) return []
    return [{kind:'draw',event:'guess',...target,gameId:row.gameId,version:row.version,updatedAt:row.updatedAt}]
  })
}

module.exports = router
module.exports.groupProgress = groupProgress
module.exports.listGameNotices = listGameNotices
module.exports._test = {normalizeStrokes, normalizedAnswer, toView, update, TERMS}
