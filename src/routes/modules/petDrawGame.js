const Router = require('@koa/router')
const { Types: { ObjectId } } = require('mongoose')
const { randomBytes,createHash } = require('node:crypto')
const { HttpError, Response } = require('../../utils/response')
const { getSessionUser, assertProductAccess } = require('../../services/petAccountService')
const friends = require('../../services/petFriendService')
const groups = require('../../services/petGroupService')
const push = require('../../services/petChatPushService')
const outbox = require('../../services/petResultOutbox')
const archive=require('../../services/petGameArchive')
const contest = require('../../services/petDrawCompetition')
const { sendGameReminder } = require('../../services/petGameReminder')
const User = require('../../models/user')
const Games = require('../../models/petDrawGame')
const Group = require('../../models/petChatGroup')
const Friendship = require('../../models/petFriendship')

const { invitation, notExpired } = require('../../services/petGameInvitation')
const waiting = game => !game.guesses.length

const router = new Router({ prefix: '/api/pets/games/draw' })
const oid = /^[a-f0-9]{24}$/i
const TERMS = require('../../services/petDrawBaseTerms')
const { catalog } = require('../../services/petDrawWeeklyCatalog')
const easy = new Set(['cat','dog','rabbit','elephant','penguin','apple','watermelon','umbrella','paper-plane','carrot','key','rainbow','banana','train','balloon','lightning','crescent','coffee','snowman','panda'])
const hard = new Set(['lighthouse','ferris-wheel','telescope','hot-air-balloon','litter-box','magnifying-glass','headphones','volcano','pineapple','watering-can'])
const difficulty = t => t.difficulty ?? (easy.has(t.id) || [...t.label].length===1 ? 'easy' : hard.has(t.id)||[...t.label].length>=4 ? 'hard' : 'normal')
function cleanPrompt(raw,max) {
  if(typeof raw!=='string'||/[\u0000-\u001f\u007f]/u.test(raw)||[...raw.trim()].length>max||!normalizedAnswer(raw))throw invalid('请检查自定义题目或提示')
  return raw.trim()
}
const termFor = game => game.customTerm ? {label:game.customTerm,alternatives:[]} : catalog.recorded(game.termId)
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
  return { key:'group:' + id, groupId:id, groupOwner:String(group.ownerId||''),members:group.members.map(m => String(m.userId)), userId }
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
  if (!game.directScope && invitation(game,waiting(game),now)?.remainingMs === 0) return 'expired'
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
  if(!game)return null
  const status=roundStatus(game,scope,now)
  const competition=contest.view(game,scope,status)
  if(!participates(game,scope)||game.termId==='lobby')return competition?{id:game.gameId,version:game.version,status:'lobby',competition}:null
  const eligible = eligibleMembers(game,scope)
  const myGuesses = guessesFor(game,scope.userId)
  const mine = myGuesses.at(-1)
  const invite = !game.directScope && invitation(game, waiting(game), now)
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
  if (!closed && game.hint) view.hint=game.hint
  if (view.isDrawer && status === 'active' && game.guesses.length) view.progress = progressText(game)
  if (myResult || mine) view.myResult = myResult || (mine.correct ? 'correct' : 'wrong')
  if (!closed && (game.drawerId === scope.userId || status === 'revealed')) view.term = termFor(game)?.label
  const proposal=liveNext(game,now)
  if(status==='revealed'&&!scope.groupId){
    view.nextTurn=proposal ? {state:proposal.state,id:proposal.id,mine:proposal.by===scope.userId,remainingMs:proposal.expiresAt-(now??new Date())} : null
  }
  if(competition)view.competition=competition
  if (status === 'revealed' && scope.groupId&&!game.contestId) view.standings = standings(game,scope)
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

// A new private drawing has its own document. Keep old pair-keyed games addressable:
// new clients can finish them without rewriting production data on upgrade.
function directDocs(scope, cursor) {
  return {$or:[{directScope:scope.key,...(cursor?{gameId:{$lt:cursor}}:{})},{_id:scope.key}]}
}
async function selected(scope,id) {
  const legacy=await Games.findById(scope.key).lean()
  if(!id || legacy?.gameId===id)return legacy
  return scope.groupId ? null : Games.findOne({directScope:scope.key,gameId:id}).lean()
}
const directOrder={directScope:-1,gameId:-1}
const listProjection='-strokes -history -pendingResults -contestHistory'
async function directInbox(scope,query) {
  const id=query.gameId===undefined?null:validGameId(query)
  const cursor=query.cursor===undefined?null:validGameId({gameId:query.cursor})
  const page=await Games.find(directDocs(scope,cursor)).sort(directOrder).limit(31).select(listProjection).lean()
  const rows=page.slice(0,30)
  const games=rows.map(row=>{
    const v=toView(row,scope)
    if(!v)return null
    const {id,isDrawer,status,myCanGuess,correctCount,updatedAt,myResult,hint}=v
    return {id,isDrawer,status,myCanGuess,correctCount,updatedAt,...(myResult?{myResult}:{}),...(hint?{hint}:{})}
  }).filter(Boolean)
  let choice=id || games.find(v=>v.myCanGuess)?.id
  // Clients which only render `game` must still find an unanswered incoming
  // drawing even when the most recent page contains only their own drawings.
  if(!choice&&!cursor){
    const unseen=await Games.findOne({directScope:scope.key,status:'active',eligibleIds:scope.userId}).sort({gameId:-1}).select(listProjection).lean()
    if(unseen&&toView(unseen,scope)?.myCanGuess)choice=unseen.gameId
    if(!choice){
      const previous=await Games.findById(scope.key).select(listProjection).lean()
      if(previous&&toView(previous,scope)?.myCanGuess)choice=previous.gameId
    }
  }
  choice??=games[0]?.id
  const game=choice ? toView(await selected(scope,choice),scope) : null
  if(id&&!game)throw hide()
  return {directMulti:true,game,games,nextCursor:page.length>rows.length?rows.at(-1).gameId:null}
}

async function start(scope, body) {
  const term = body?.termId==='custom' ? {id:'custom',label:cleanPrompt(body.customTerm,24),alternatives:[]} : catalog.available(body?.termId)
  if(!term)throw invalid('请选择有效题目')
  const hint=body.hint===undefined||body.hint===''?'':cleanPrompt(body.hint,48)
  if(hint&&[term.label,...term.alternatives].some(v=>normalizedAnswer(hint).includes(normalizedAnswer(v))))
    throw invalid('提示里不能直接写答案')
  const strokes = normalizeStrokes(body?.strokes)
  if (!scope.groupId) {
    const gameId=new ObjectId().toHexString()
    const eligibleIds=await allowedPlayers(scope)
    if(!eligibleIds.length)throw invalid('至少需要一位可以参与的好友')
    const key=body.clientId
    if(key!==undefined && (typeof key!=='string'||!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(key)))throw invalid('画题发送标识无效')
    const _id=key ? scope.key+':'+scope.userId+':'+key.toLowerCase() : scope.key+':'+gameId
    const customTerm=term.id==='custom'?term.label:''
    const sendHash=key && createHash('sha256').update(JSON.stringify([term.id,customTerm,hint,strokes])).digest('hex')
    let next
    try {
      next=(await Games.create({_id,directScope:scope.key,gameId,peerIds:scope.peerIds,sendHash,
        drawerId:scope.userId,termId:term.id,customTerm,hint,strokes,
        eligibleIds,guesses:[],correctBy:[],version:1,status:'active',archiveMigrated:true,updatedAt:new Date()})).toObject()
    }catch(err){
      if(!key||err.code!==11000)throw err
      const prior=await Games.findById(_id).lean()
      if(!prior||prior.sendHash!==sendHash)throw conflict('此发送标识已用于其他画题')
      return prior
    }
    await publish(scope,next,eligibleIds)
    return next
  }
  let existing = await Games.findById(scope.key).lean()
  if (existing && roundStatus(existing,scope) === 'active' && scope.members.includes(existing.drawerId)) throw conflict('还有一局没揭晓，请先完成这一局')
  const participants=await allowedPlayers(scope)
  const nextId=randomBytes(12).toString('hex')
  const match=contest.round(existing,scope,existing&&roundStatus(existing,scope),participants,nextId)
  const eligibleIds=match?.eligible||participants
  if (!eligibleIds.length) throw invalid('至少需要一位可以参与的好友')
  if ((existing?.pendingResults?.length || 0) >= 64) throw conflict('对局结果等待补送，请稍后再试')
  const scores = !scope.groupId || !existing ? [] : roundStatus(existing,scope) === 'revealed'&&!existing.contestId
    ? standings(existing,scope).map(({userId,nickname,points}) => ({userId,nickname,points}))
    : (existing.scores || []).filter(r => scope.members.includes(r.userId))
  // Save the last completed round in the same CAS update, without keeping private guesses.
  // Flush committed history BEFORE replacement, and fail closed if archiving failed.
  if(existing?.status==='active'&&roundStatus(existing,scope)==='revealed'){
    // A legacy round can derive completion from eligible members. Seal the
    // committed version before exposing it as an immutable replay, even if
    // this rollover loses a later race or archive storage is unavailable.
    const sealed=await Games.findOneAndUpdate({_id:scope.key,gameId:existing.gameId,status:'active',version:existing.version},
      {$set:{status:'revealed',settledAt:existing.updatedAt,endReason:existing.endReason||'completed'},$inc:{version:1}},{new:true}).lean()
    if(!sealed)throw conflict('画局状态已更新，请刷新后再试')
    existing=sealed
  }
  if(existing)await archiveDraw(existing,scope)
  const history = existing ? [...(roundStatus(existing,scope)==='revealed' ? [historySnapshot(existing,scope)] : []),...(existing.history||[])].slice(0,30) : []
  const patch = {
    archiveMigrated:true,archivedGame:'',settledAt:null,history,scores,competition:match?.competition||null,contestId:match?.competition?.id||'',
    contestHistory:match ? existing.contestHistory : contest.archives(existing,scope,existing&&roundStatus(existing,scope)),
    gameId:nextId, ...(scope.peerIds ? {peerIds:scope.peerIds} : {groupId:scope.groupId}),
    drawerId:scope.userId, termId:term.id,customTerm:term.id==='custom'?term.label:'',hint,strokes, eligibleIds, guesses:[], correctBy:[],
    version:(existing?.version ?? 0)+1, status:'active',endReason:'',nextTurn:null,updatedAt:new Date(),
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
  const guess = {gameGuess:view.myGuesses.at(-1).answer,...(ended ? {gameTerm:view.term} : {})}
  if (view.myResult === 'correct') return {guess,outcome:'sender',text:`猜对了！答案是「${view.term}」。`}
  return ended ? {guess,outcome:'peer',text:`猜错了，三次机会已用完。答案是「${view.term}」。`}
    : {guess,outcome:'miss',text:`猜错了，还可以猜 ${view.myAttemptsLeft} 次。`}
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
    const existing = await selected(scope,gameId)
    if (!existing || existing.gameId !== gameId || !participates(existing,scope)) throw hide()
    if (reveal && !canReveal(existing,scope)) throw new HttpError('群聊里只有画的人能揭晓答案',403)
    if (!reveal && !existing.eligibleIds.includes(scope.userId)) throw new HttpError('画的人不用猜自己的画',403)
    const at = new Date()
    const current = toView(existing,scope,undefined,at)
    if (current.status !== 'active') return current
    let fields = { status:'revealed',endReason:'revealed' }, myResult
    if (!reveal) {
      const mine = guessesFor(existing,scope.userId)
      if (existing.correctBy.includes(scope.userId)) return toView(existing,scope,'correct')
      if (mine.some(g => normalizedAnswer(g.answer) === normalized)) return toView(existing,scope,'wrong')
      if (attemptsLeft(mine.length) === 0) return current
      const t = termFor(existing)
      const correct = [t.label,...t.alternatives].some(a => normalizedAnswer(a) === normalized)
      const correctBy = correct ? [...existing.correctBy,scope.userId] : existing.correctBy
      myResult = correct ? 'correct' : 'wrong'
      const guesses = [...existing.guesses,{userId:scope.userId,answer,correct,...(scope.nickname ? {nickname:scope.nickname} : {})}]
      fields = { correctBy, guesses,
        status:settled({correctBy,guesses},eligibleMembers(existing,scope)) ? 'revealed' : 'active',
        endReason:settled({correctBy,guesses},eligibleMembers(existing,scope)) ? 'completed' : '' }
    }
    const version = existing.version + 1
    if(fields.status==='revealed')fields.settledAt=at
    const predicted = toView({...existing,...fields,version,updatedAt:at},scope,myResult,at)
    const card = resultCard(predicted,scope.groupId,reveal)
    const e = card && outbox.event({_id:scope.userId,nickname:scope.actorName},scope.groupId ? {groupId:scope.groupId} : {peerId:scope.members.find(id=>id!==scope.userId)},
      'drawResult',gameId,version,card,scope.members)
    const changed = await Games.findOneAndUpdate({_id:existing._id??scope.key,gameId,version:existing.version,status:'active',...(existing.directScope?{}:notExpired('guesses.0',at))},
      {$set:{...fields,updatedAt:at},$inc:{version:1},...(e && {$push:{pendingResults:e}})},{new:true}).lean()
    if (changed) {
      const view = toView(changed,scope,myResult)
      if (card && notify) await notify(changed,card.text,card.outcome,card.leader,e)
      if (reveal || changed.status === 'revealed') await publish(scope,changed, [changed.drawerId,...eligibleMembers(changed,scope)].filter(id=>scope.members.includes(id)))
      else if (scope.members.includes(changed.drawerId)) await publish(scope,changed,[changed.drawerId])
      return view
    }
  }
  throw conflict('画局正在更新，请再试一次')
}

async function cancel(scope, body) {
  const gameId = validGameId(body)
  const existing = await selected(scope,gameId)
  if (!existing || existing.gameId !== gameId || !participates(existing,scope)) throw hide()
  if (existing.drawerId !== scope.userId) throw new HttpError('只有发起人能取消邀请',403)
  const at = new Date()
  const current = toView(existing,scope,undefined,at)
  if (current.status === 'expired' || current.status === 'cancelled') return current
  if (existing.directScope ? existing.guesses.length || existing.status!=='active' : !current.invite) throw conflict('已经有人参与，无法取消邀请')
  const next = await Games.findOneAndUpdate({_id:existing._id??scope.key,gameId,version:existing.version,status:'active',...(existing.directScope?{}:notExpired('guesses.0',at))},
    {$set:{status:'cancelled',updatedAt:at},$inc:{version:1}},{new:true,runValidators:true}).lean()
  if (!next) throw conflict('画局状态已更新，请刷新后再试')
  await publish(scope,next,[next.drawerId,...eligibleMembers(next,scope)])
  return toView(next,scope)
}

function historySnapshot(g,scope) {
  return { id:g.gameId,updatedAt:g.settledAt||g.updatedAt,drawerId:g.drawerId,eligibleIds:g.eligibleIds,
    term:termFor(g)?.label,correctCount:g.correctBy.length,eligibleCount:g.eligibleIds.length,
    endedReason:g.endReason || (settled(g,eligibleMembers(g,scope)) ? 'completed' : 'revealed'),
    // Previous records have a summary only. Actual playback is restricted to the latest round.
    winnerId:g.correctBy[0], winnerName:g.guesses.find(r=>r.correct)?.nickname,
    ...(scope.groupId&&!g.contestId ? {standings:standings(g,scope)} : {}),
    ...(g.contestId&&g.competition?.id===g.contestId?{competition:contest.view(g,scope,'revealed')}: {}) }
}
function drawHistory(row,scope,id) {
  const current=row && roundStatus(row,scope)==='revealed' && participates(row,scope) ? historySnapshot(row,scope) : null
  const tuples=[...(current?[current]:[]),...(row?.history||[])].filter(g=>g.drawerId===scope.userId||g.eligibleIds.includes(scope.userId))
  const safe=g=>({id:g.id,updatedAt:g.updatedAt,term:g.term,status:'revealed',isDrawer:g.drawerId===scope.userId,
    correctCount:g.correctCount,eligibleCount:g.eligibleCount,winnerId:g.winnerId,winnerName:g.winnerName,endReason:g.endedReason,replay:current?.id===g.id,
    ...(scope.groupId ? {standings:(g.standings||[]).filter(r=>scope.members.includes(r.userId))} : {}),
    ...(g.competition?{contestRound:g.competition.round,contestLimit:g.competition.limit}: {})})
  if (!id) return {history:tuples.map(safe)}
  const found=tuples.find(g=>g.id===id)
  return {game:found ? {...safe(found),...(current?.id===id ? {strokes:row.strokes} : {})} : null}
}
router.get('/overview',auth,async ctx=>{
  const userId=ctx.state.drawUser
  const {friendships}=await friends.list(userId)
  const peers=new Map(friendships.filter(f=>f.canSend).slice(0,400).map(f=>{
    const ids=[userId,f.peer.id].sort();return ['friend:'+ids.join(':'),{peerId:f.peer.id,members:ids,userId}]
  }))
  const memberships=await Group.find({'members.userId':userId}).select('_id ownerId members.userId').limit(200).lean()
  const accessible=new Map([...peers,...memberships.map(g=>['group:'+String(g._id),{
    groupId:String(g._id),groupOwner:String(g.ownerId||''),members:g.members.map(m=>String(m.userId)),userId
  }])])
  const keys=[...accessible.keys()]
  // Pick one entry per conversation; a still-answerable incoming drawing outranks a closed or outgoing drawing.
  const rows=await Games.aggregate([
    {$match:{$or:[{_id:{$in:keys}},{directScope:{$in:keys}}]}},
    {$project:{strokes:0,pendingResults:0}},
    {$set:{_priority:{$cond:[{$and:[{$eq:['$status','active']},{$ne:['$drawerId',userId]}]},1,0]}}},
    {$sort:{_priority:-1,updatedAt:-1,_id:-1}},
    {$group:{_id:{$ifNull:['$directScope','$_id']},row:{$first:'$$ROOT'}}},
    {$replaceRoot:{newRoot:'$row'}},{$sort:{updatedAt:-1,_id:-1}},{$limit:400}
  ])
  let budget=220
  const scopes=rows.map(row=>{
    const scope=accessible.get(row.directScope||row._id); const v=toView(row,scope); const c=v?.competition
    const seriesAction=c?.phase==='ready' ? !c.ready : c?.isMyTurn===true
    const active=v?.status==='active'||c&&c.phase!=='finished' ?
      {id:v.id,version:v.version,turn:v.myCanGuess||seriesAction?'mine':'waiting',updatedAt:row.updatedAt,remainingMs:v.invite?.remainingMs,
        steps:v.myAttemptsLeft,...(c?{series:c.phase,seriesRound:c.waitingForDrawer?c.completed+1:c.round}: {})}:null
    return {...(scope.groupId?{groupId:groups.PREFIX+scope.groupId}:{peerId:scope.peerId}),active,
      ...(scope.groupId ? {lastContest:contest.archives(row,scope,roundStatus(row,scope))[0]} : {}),history:drawHistory(row,scope).history.slice(0,Math.min(8,Math.max(0,budget))).map((h,i)=>{
      budget--;return i===0?h:{...h,standings:undefined}
    })}
  })
  ctx.body=Response.success({scopes})
})
async function archiveDraw(g,scope) {
  // Prefer the full committed current round when both the current and legacy
  // summary point at it. New live records are never exposed before settlement.
  const ended=g.status==='revealed'
  const rows=[...(g.archiveMigrated?[]:g.history||[])].map(r=>archive.drawing(r,scope.key))
  if(ended)rows.push(archive.drawing(historySnapshot(g,scope),scope.key,g.strokes))
  await archive.save(rows)
}
async function migrateDraw(scopes) {
  if(!scopes.size)return
  const keys=[...scopes.keys()]
  const cursor=Games.collection.find({$and:[{$or:[{_id:{$in:keys}},{directScope:{$in:keys}}]},
    {$or:[{archiveMigrated:{$ne:true}},{status:'revealed',$expr:{$ne:[{$ifNull:['$archivedGame','']},'$gameId']}}]}]})
  for await (const g of cursor){
    const scope=scopes.get(g.directScope||g._id)
    await archiveDraw(g,scope)
    await Games.collection.updateOne({_id:g._id,gameId:g.gameId,version:g.version},
      {$set:{archiveMigrated:true,...(g.status==='revealed'?{archivedGame:g.gameId}:{})}})
  }
}
async function historyScopes(userId,q){
  if(q.peerId!==undefined||q.groupId!==undefined){
    const scope=await scopeFor(userId,q)
    return new Map([[scope.key,scope]])
  }
  const {friendships}=await friends.list(userId)
  const scopes=new Map(friendships.filter(f=>f.canSend).map(f=>{
    const peerId=f.peer.id,members=[userId,peerId].sort(),key='friend:'+members.join(':')
    return [key,{key,peerId,members,userId}]
  }))
  if(q.kind!=='gomoku'){
    const rows=await Group.find({'members.userId':userId}).select('_id ownerId members.userId').lean()
    for(const g of rows){const groupId=String(g._id),key='group:'+groupId
      scopes.set(key,{key,groupId,userId,groupOwner:String(g.ownerId||''),members:g.members.map(m=>String(m.userId))})}
  }
  return scopes
}
router.get('/records',auth,async ctx=>{
  const q=ctx.query,uid=ctx.state.drawUser
  archive.pageArgs(q)
  const scopes=await historyScopes(uid,q)
  // The source remains authoritative until next-round archival succeeds. This
  // indexed read path catches old installations and a last round with no rematch.
  if(q.kind!=='gomoku')await migrateDraw(scopes)
  if(q.kind!=='draw')await require('./petGomoku').migrateArchive(scopes)
  ctx.body=Response.success(await archive.page(uid,scopes,q))
})
router.get('/history',auth,async ctx=>{
  const scope=await scopeFor(ctx.state.drawUser,ctx.query)
  const id=ctx.query.gameId
  if (id!==undefined && (typeof id!=='string'||!oid.test(id))) throw invalid('画局标识无效')
  let result
  if(!scope.groupId&&!id){
    const [newer,legacy]=await Promise.all([Games.find({directScope:scope.key,status:'revealed'}).sort({updatedAt:-1}).limit(30).select(listProjection).lean(),Games.findById(scope.key).lean()])
    result={history:[...newer,legacy].filter(Boolean).flatMap(g=>drawHistory(g,scope).history).sort((a,b)=>new Date(b.updatedAt)-new Date(a.updatedAt)).slice(0,30)}
  }else{
    const row=!scope.groupId ? await selected(scope,id)||await Games.findById(scope.key).lean() : await Games.findById(scope.key).lean()
    result=drawHistory(row,scope,id)
  }
  if(id&&(!result.game||!result.game.strokes)){
    const saved=await archive.detail('draw',id,scope)
    if(saved)result.game=saved
  }
  if(id&&!result.game)throw hide()
  ctx.body=Response.success(result)
})

function liveNext(game, now = new Date()) {
  return game.nextTurn && game.nextTurn.expiresAt>now ? game.nextTurn : null
}
function nextTurnPatch(game,scope,body,now=new Date()) {
  if(!game||scope.groupId||!participates(game,scope))throw hide()
  if(game.version!==body.version||roundStatus(game,scope,now)!=='revealed')throw conflict('画局已更新，请刷新')
  const original=liveNext(game,now)
  if(body.decision==='request'){
    if(original||game.drawerId===scope.userId)throw conflict('只有上一局猜方能申请换我画')
    return {by:scope.userId,id:randomBytes(12).toString('hex'),state:'pending',expiresAt:new Date(now.valueOf()+5*60_000)}
  }
  if(!original||original.id!==body.offerId||!['cancel','accept','reject'].includes(body.decision))throw conflict('换画邀请已处理或超时')
  if((original.by===scope.userId)!==(body.decision==='cancel'))throw new HttpError('只能确认对方发来的换画邀请',403)
  if(body.decision!=='cancel'&&original.state!=='pending')throw conflict('这条邀请已经接受')
  return body.decision==='accept'?{...original,state:'accepted',expiresAt:new Date(now.valueOf()+15*60_000)}:null
}
router.post('/next-turn',auth,async ctx=>{
  const body=ctx.request.body
  const scope=await scopeFor(ctx.state.drawUser,body)
  const gameId=validGameId(body)
  const game=await selected(scope,gameId)
  if(game?.gameId!==gameId)throw hide()
  const nextTurn=nextTurnPatch(game,scope,body)
  const changed=await Games.findOneAndUpdate({_id:game._id,gameId,version:game.version},{$set:{nextTurn},$inc:{version:1}},{new:true}).lean()
  if(!changed)throw conflict('画局已更新，请刷新')
  await publish(scope,changed)
  ctx.body=Response.success({game:toView(changed,scope)})
})

router.post('/competition',auth,async ctx=>{
  const body=ctx.request.body||{}
  const scope=await scopeFor(ctx.state.drawUser,body)
  const game=await Games.findById(scope.key).lean()
  if(game && (game.gameId!==body.gameId||game.version!==body.version))throw conflict('群赛已更新，请刷新')
  const status=game?roundStatus(game,scope):null
  scope.nickname=ctx.state.drawActor.nickname||ctx.state.drawActor.username
  const patch=contest.change(game,scope,status,body.command,body.limit)
  if(body.command==='configure')patch.contestHistory=contest.archives(game,scope,status)
  let updated
  try{
    updated=game ? await Games.findOneAndUpdate({_id:scope.key,gameId:game.gameId,version:game.version},
      {$set:patch,$inc:{version:1}},{new:true}).lean() : (await Games.create({
      _id:scope.key,groupId:scope.groupId,gameId:randomBytes(12).toString('hex'),drawerId:scope.userId,termId:'lobby',
      version:1,status:'cancelled',strokes:[],eligibleIds:[],guesses:[],correctBy:[],updatedAt:new Date(),...patch
    })).toObject()
  }catch(error){if(error.code===11000)throw conflict('群赛刚建立，请刷新');throw error}
  if(!updated)throw conflict('群赛已更新，请刷新')
  await publish(scope,updated)
  ctx.body=Response.success({game:toView(updated,scope)})
})

router.get('/terms',auth,async ctx => {
  ctx.body = Response.success({terms:catalog.list().map(t=>({id:t.id,label:t.label,category:t.category || '经典',difficulty:difficulty(t)}))})
})
router.get('/',auth,async ctx => {
  const scope = await scopeFor(ctx.state.drawUser,ctx.query)
  ctx.body = Response.success(scope.groupId?{game:toView(await Games.findById(scope.key).lean(),scope),
    groupOrganizer:contest.isOrganizer(scope)}:await directInbox(scope,ctx.query))
})
router.post('/start',auth,async ctx => {
  const body = ctx.request.body
  const scope = await scopeFor(ctx.state.drawUser,body)
  const game = await start(scope,body)
  const target = scope.groupId ? {groupId:scope.groupId} : {peerId:scope.peerIds.find(id=>id!==scope.userId)}
  const gameMessage = await sendGameReminder(ctx.state.drawActor,target,'draw',game.gameId,game.directScope?1:game.version)
  ctx.body = Response.success({game:toView(game,scope),gameMessage})
})
for (const [path,reveal] of [['/guess',false],['/reveal',true]]) router.post(path,auth,async ctx => {
  const body = ctx.request.body
  const scope = await scopeFor(ctx.state.drawUser,body)
  scope.actorName = ctx.state.drawActor.nickname || ctx.state.drawActor.username
  if (scope.groupId) scope.nickname = ctx.state.drawActor.nickname || '群友'
  let gameMessage
  const notify = async (row,_text,_outcome,_leader,e) => {
    gameMessage = await outbox.deliver(Games.collection,row._id,e,sendGameReminder)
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
  if (Games.db.readyState === 1) await outbox.replay(Games.collection,{},userId,sendGameReminder)
  const uid = String(userId)
  if (!oid.test(uid)) return []
  const rows = await Games.aggregate([{$match:{
    status:'active',eligibleIds:uid,correctBy:{$ne:uid},$or:[{directScope:{$type:'string'}},...notExpired('guesses.0').$or],
    $expr:{$lt:[{$size:{$filter:{input:{$ifNull:['$guesses',[]]},as:'guess',cond:{$eq:['$$guess.userId',uid]}}}},MAX_ATTEMPTS_PER_USER]},
  }},{$sort:{updatedAt:-1,_id:-1}},{$group:{_id:{$ifNull:['$directScope','$_id']},row:{$first:{
    gameId:'$gameId',version:'$version',groupId:'$groupId',peerIds:'$peerIds',updatedAt:'$updatedAt'
  }}}},{$replaceRoot:{newRoot:'$row'}},{$sort:{updatedAt:-1,gameId:-1}},{$limit:20}])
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
module.exports._test = {archiveDraw,migrateDraw,historyScopes,directInbox,start,normalizeStrokes, normalizedAnswer, toView, update, drawHistory, nextTurnPatch, TERMS}
