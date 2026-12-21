const Router = require('@koa/router')
const Messages = require('../../models/petChatMessage')
const User = require('../../models/user')
const { requireAdminPermission } = require('../../middleware/requirePermission')
const { assertProductAccess, getSessionUser } = require('../../services/petAccountService')
const friends = require('../../services/petFriendService')
const groups = require('../../services/petGroupService')
const rateLimit = require('../../services/petChatRateLimit')
const quickReminders = require('../../services/petQuickReminderService')
const details = require('../../services/petChatDetails')
const push = require('../../services/petChatPushService')
const unreadSummary = require('../../services/petUnreadSummary')
const { HttpError, Response } = require('../../utils/response')

const router = new Router()
const gomoku = require('./petGomoku')
const drawGame = require('./petDrawGame')
async function pendingGames(userId, pairs) {
  // Do not fail chat delivery if a game collection is temporarily unavailable.
  const lists = await Promise.allSettled([gomoku.listGameNotices(userId, pairs), drawGame.listGameNotices(userId)])
  if (lists.some(list => list.status === 'rejected')) return undefined
  return lists.flatMap(list => list.value).sort((a, b) => new Date(b.updatedAt) - new Date(a.updatedAt)).slice(0, 20)
}
const PAGE_SIZE = 30
const CHAT_ACTION_WINDOW_MS = 120_000
const OBJECT_ID = /^[a-f0-9]{24}$/i
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i
const PRESETS = {
  water: '喝水',
  stretch: '起来动一动',
  'look-away': '休息一下眼睛',
  lunch: '去吃饭',
  'end-of-day': '下班啦',
}

// 旧消息继续使用线程内的固定槽位；桌宠端则按当前账号映射成自己/对方。
const publicSlot = (scope, slot) => scope.surface === 'admin' ? slot : slot === scope.sender ? 'pet' : 'admin'
const toView = (message, scope, replied) => ({
  id: String(message._id),
  sender: publicSlot(scope, message.sender),
  senderId: String(scope.relationship.memberIds[message.sender === 'admin' ? 0 : 1]),
  senderName: message.senderName,
  // 旧桌宠和后台按普通文本显示敲敲，新桌宠读取 interaction 播放专属动作。
  kind: ['knock', 'football'].includes(message.kind) ? 'text' : message.kind,
  text: message.kind === 'knock' ? '敲敲你' : message.text,
  ...(message.kind === 'knock' && scope.surface === 'pet' ? { interaction: 'knock' } : {}),
  ...(scope.surface === 'pet' && message.kind === 'reminder' && message.gameNotice === true ? { gameNotice: true, gameId: message.gameId, gameKind: message.gameKind, gameResult: message.gameResult, gameOutcome: message.gameOutcome,
    gameGuess: message.gameGuess, gameTerm: message.gameTerm, gameBoard: message.gameBoard } : {}),
  ...(message.kind === 'football' && scope.surface === 'pet' ? {
    interaction: 'football', ...(message.sender !== scope.sender && replied ? { footballReplied: replied.has(String(message._id)) } : {}),
    ...(message.footballReplyTo ? { footballReplyTo: String(message.footballReplyTo) } : {}),
  } : {}),
  ...(scope.surface === 'pet' && ['visit', 'photo'].includes(message.social?.type) ? { social: message.social.type } : {}),
  ...(message.confirmedAt ? { confirmedAt: message.confirmedAt } : {}),
  preset: message.preset,
  createdAt: message.createdAt,
  ...(scope.surface === 'pet' ? { conversationId: scope.thread } : {}),
  ...(scope.surface === 'pet' && message.sender === scope.sender && UUID.test(message.footballRequestId || message.clientId || '') ?
    {clientId:message.footballRequestId || message.clientId} : {}),
  ...(message.reminderId ? { reminderId: message.reminderId, reminderAction: message.reminderAction } : {}),
  ...details.mapDetails(message),
})

async function footballReplies(rows, resolveScope) {
  const lookup = new Map()
  for (const row of rows) {
    if (row.kind !== 'football') continue
    const scope = resolveScope(row)
    if (!scope || scope.surface !== 'pet' || scope.sender === row.sender) continue
    const key = JSON.stringify([scope.thread, scope.sender])
    const filter = lookup.get(key) || { thread: scope.thread, sender: scope.sender, clientId: { $in: [] } }
    filter.clientId.$in.push('football-reply:' + row._id)
    lookup.set(key, filter)
  }
  if (!lookup.size) return new Set()
  const found = await Messages.find({ $or: [...lookup.values()] }).select('footballReplyTo').lean()
  return new Set(found.map(row => String(row.footballReplyTo)))
}

async function petUser(ctx, next) {
  ctx.set('Cache-Control', 'private, no-store')
  ctx.vary('Authorization')
  ctx.state.petUser = await getSessionUser(ctx.get('Authorization'))
  await next()
}

const chatScope = (surface, user, relationship) => ({
  thread: relationship.conversationId,
  relationship,
  sender: String(relationship.memberIds[0]) === String(user._id) ? 'admin' : 'pet',
  user,
  surface,
})

function scopeFor(surface) {
  return async (ctx, next) => {
    ctx.set('Cache-Control', 'private, no-store')
    ctx.vary('Authorization')
    const user = surface === 'admin' ? ctx.state.user : ctx.state.petUser
    const conversationId = surface === 'pet' ? (ctx.method === 'GET' ? ctx.query.conversationId : ctx.request.body?.conversationId) : undefined
    if (surface === 'pet' && groups.isGroupId(conversationId)) {
      ctx.state.group = await groups.groupFor(user._id, conversationId.slice(groups.PREFIX.length))
      return next()
    }
    const relationship = await friends.getConversation(user._id, conversationId)
    if (!relationship) throw new HttpError('会话不存在或当前账号没有权限', conversationId === undefined ? 403 : 404)
    ctx.state.chat = chatScope(surface, user, relationship)
    if (surface === 'admin' && ctx.state.chat.sender !== 'admin') throw new HttpError('当前账号未绑定这条私聊', 403)
    await next()
  }
}

async function history(ctx) {
  const { before } = ctx.query
  if (before !== undefined && (typeof before !== 'string' || !OBJECT_ID.test(before))) throw new HttpError('消息位置无效', 400)
  if (ctx.state.group) {
    ctx.body = Response.success(await groups.history(ctx.state.petUser._id, ctx.state.group, before))
    return
  }
  const scope = ctx.state.chat
  const { thread, relationship } = scope
  const query = before ? { thread, _id: { $lt: before } } : { thread }
  // 首屏返回双方当前资料，旧消息也能显示当前昵称和头像。
  const [rows, users, firstUnread] = await Promise.all([
    Messages.find(query).sort({ _id: -1 }).limit(PAGE_SIZE + 1).lean(),
    before ? [] : User.find({ _id: { $in: relationship.memberIds } }).select('username nickname avatar').lean(),
    before || scope.surface!=='pet' ? null : Messages.findOne({...incomingFor(scope),readAt:null,recalledAt:null,$expr:unreadSummary.ordinary(false)}).sort({_id:1}).select('_id').lean(),
  ])
  const replied = await footballReplies(rows.slice(0, PAGE_SIZE), () => scope)
  const data = { messages: rows.slice(0, PAGE_SIZE).reverse().map((row) => toView(row, scope, replied)), more: rows.length > PAGE_SIZE }
  if (!before) {
    const participants = {}
    for (const [index, userId] of relationship.memberIds.entries()) {
      const user = users.find((item) => String(item._id) === String(userId))
      participants[publicSlot(scope, index === 0 ? 'admin' : 'pet')] = {
        id: String(userId),
        username: user?.username || '',
        nickname: user?.nickname || '',
        avatar: user?.avatar || '',
      }
    }
    data.participants = participants
    if(scope.surface==='pet') data.exactRead=true
    if(firstUnread) data.firstUnread=String(firstUnread._id)
  }
  ctx.body = Response.success(data)
}

const incomingFor = ({ thread, sender }) => ({ thread, sender: sender === 'admin' ? 'pet' : 'admin' })

async function poll(ctx) {
  if (ctx.state.group) throw new HttpError('群聊请使用统一消息轮询', 400)
  const scope = ctx.state.chat
  const incoming = incomingFor(scope)
  const actionCutoff = Date.now()
  // 快捷提醒和爱心动作按设备去重，不依赖共享的送达或已读状态。
  const recentActions = (kind) => scope.surface === 'pet' && friends.canSend(scope.relationship) ? Messages.find({
    ...incoming, kind,
    createdAt: { $gte: new Date(actionCutoff - CHAT_ACTION_WINDOW_MS), $lte: new Date(actionCutoff) },
  }).sort({ createdAt: -1, _id: -1 }).limit(PAGE_SIZE).lean() : null
  const canInteract = scope.surface === 'pet' && friends.canSend(scope.relationship)
  const [rows, unread, reminders, hearts, knocks, confirmations] = await Promise.all([
    Messages.find({ ...incoming, receivedAt: null }).sort({ _id: 1 }).limit(PAGE_SIZE + 1).lean(),
    Messages.exists({ ...incoming, readAt: null, recalledAt: null }),
    recentActions('reminder'),
    recentActions('heart'),
    recentActions('knock'),
    canInteract ? recentConfirmations([scope.thread], actionCutoff) : [],
  ])
  const replied = await footballReplies(rows.slice(0, PAGE_SIZE), () => scope)
  ctx.body = Response.success({
    messages: rows.slice(0, PAGE_SIZE).map((row) => toView(row, scope, replied)),
    ...(reminders ? { recentReminders: reminders.reverse().map((row) => toView(row, scope)) } : {}),
    ...(hearts ? { recentHearts: hearts.reverse().map((row) => toView(row, scope)) } : {}),
    ...(canInteract ? {
      recentKnocks: knocks.reverse().map((row) => toView(row, scope)),
      recentConfirmations: confirmations.map((row) => toView(row, scope)),
    } : {}),
    more: rows.length > PAGE_SIZE,
    unread: Boolean(unread),
    // 新消息可能在查询期间写入，客户端以生成响应时的时间判断动作时效。
    serverTime: Date.now(),
  })
}

// 回执更新原提醒，不占用新消息序列，也不影响送达、已读或未读。
function recentConfirmations(threads, now) {
  if (!threads.length) return []
  return Messages.find({
    thread: { $in: threads }, kind: 'reminder',
    confirmedAt: { $gte: new Date(now - CHAT_ACTION_WINDOW_MS), $lte: new Date(now) },
  }).sort({ confirmedAt: -1, _id: -1 }).limit(PAGE_SIZE).lean()
}

async function pollAll(ctx, next) {
  if (ctx.query.all !== '1') return next()
  const user = ctx.state.petUser
  let sync
  if (ctx.query.sync === '1' && push.isEnabled()) {
    const raw = ctx.query.after
    if (raw !== undefined && (typeof raw !== 'string' || !/^\d{1,16}$/.test(raw) || !Number.isSafeInteger(Number(raw)))) {
      throw new HttpError('同步位置无效', 400)
    }
    sync = await push.page(user._id, raw === undefined ? undefined : Number(raw))
  }
  const pairs = await friends.listPairs(user._id)
  const scopes = new Map(pairs.filter((pair) => pair.everAccepted)
    .map((pair) => [pair.conversationId, chatScope('pet', user, pair)]))
  const incoming = [...scopes.values()].map(incomingFor)
  const actionable = [...scopes.values()].filter((scope) => friends.canSend(scope.relationship)).map(incomingFor)
  const actionCutoff = Date.now()
  const recentActions = (kind) => actionable.length ? Messages.find({
    $or: actionable, kind, createdAt: { $gte: new Date(actionCutoff - CHAT_ACTION_WINDOW_MS), $lte: new Date(actionCutoff) },
  }).sort({ createdAt: -1, _id: -1 }).limit(PAGE_SIZE).lean() : []
  const syncIds = (kind) => [...new Set((sync?.events ?? []).filter((item) => item.kind === kind).map((item) => item.ref))]
  const newDirectIds = new Set([...syncIds('direct'),...syncIds('recallDirect')])
  const receiptIds = new Set(syncIds('receipt'))
  const directIds = [...new Set([...newDirectIds, ...receiptIds])]
  const groupIds = ctx.query.groups === '1' ? [...new Set([...syncIds('group'),...syncIds('recallGroup')])] : []
  const [rows, unreadThreads, reminders, hearts, knocks, confirmations, groupPoll, syncDirect, syncGroups, gameNotices] = await Promise.all([
    incoming.length ? Messages.find({ $or: incoming, receivedAt: null }).sort({ _id: 1 }).limit(PAGE_SIZE + 1).lean() : [],
    incoming.length ? Messages.aggregate([{ $match: { $or: incoming, readAt: null, recalledAt: null } }, { $group: { _id: '$thread', count: { $sum: 1 }, ...unreadSummary.fields(false) } }]) : [],
    recentActions('reminder'),
    recentActions('heart'),
    recentActions('knock'),
    recentConfirmations(actionable.map((scope) => scope.thread), actionCutoff),
    ctx.query.groups === '1' ? groups.poll(user._id) : null,
    directIds.length && scopes.size ? Messages.find({
      _id: { $in: directIds }, thread: { $in: [...scopes.keys()] },
    }).lean() : [],
    groups.syncMessages(user._id, groupIds),
    ctx.query.gameNotices === '1' ? pendingGames(user._id, pairs) : undefined,
  ])
  const drawProgress = ctx.query.drawProgress === '1' && groupPoll?.conversations?.length
    ? await drawGame.groupProgress(user._id,groupPoll.conversations).catch(() => undefined) : undefined
  const unread = new Map(unreadThreads.map((row) => [row._id, row]))
  const replied = await footballReplies([...rows.slice(0, PAGE_SIZE), ...syncDirect], (row) => scopes.get(row.thread))
  const view = (row) => toView(row, scopes.get(row.thread), replied)
  const changedReceipts = new Map(confirmations.map((row) => [String(row._id), row]))
  for (const row of syncDirect) if (receiptIds.has(String(row._id)) && row.confirmedAt) changedReceipts.set(String(row._id), row)
  ctx.body = Response.success({
    messages: [...rows.slice(0, PAGE_SIZE).map(view), ...(groupPoll?.messages || [])],
    recentReminders: reminders.reverse().map(view),
    recentHearts: hearts.reverse().map(view),
    recentKnocks: knocks.reverse().map(view),
    recentConfirmations: [...changedReceipts.values()].map(view),
    ...(drawProgress ? {drawProgress} : {}),
    ...(gameNotices !== undefined ? { gameNotices } : {}),
    ...(groupPoll ? { mentionsVersion: 1 } : {}),
    ...(sync ? {
      sync: { cursor: sync.cursor, reset: sync.reset, more: sync.more,
        directory: sync.events.some((event) => event.kind === 'directory'),
        social: sync.events.some((event) => event.kind === 'social'),
        messages: [...syncDirect.filter((row) => newDirectIds.has(String(row._id))).map((row) => {
          const message = view(row)
          // 作者自己的另一条通道先到时，可对上本地发送中卡片。对方不需要发送标识。
          return message.sender === 'pet' ? { ...message, clientId: row.footballRequestId || row.clientId } : message
        }), ...syncGroups] },
    } : {}),
    conversations: [
      ...[...scopes.keys()].map((conversationId) => ({ conversationId, unread: unread.has(conversationId), unreadCount: unread.get(conversationId)?.count || 0, ...unreadSummary.view(unread.get(conversationId)) })),
      ...(groupPoll?.conversations || []),
    ],
    incomingRequests: pairs.filter((pair) => pair.requestStatus === 'pending' &&
      String(pair.requestedBy) !== String(user._id) && !pair.blockedBy.length).map((pair) => String(pair.requestId)),
    more: rows.length > PAGE_SIZE || Boolean(groupPoll?.more),
    unread: unread.size > 0 || Boolean(groupPoll?.conversations.some((conversation) => conversation.unread)),
    serverTime: Date.now(),
  })
}

async function acknowledge(ctx) {
  const { received = [], readThrough, readIds } = ctx.request.body || {}
  if (readIds !== undefined && (readThrough !== undefined || !Array.isArray(readIds) || !readIds.length ||
      readIds.length > PAGE_SIZE || readIds.some(id => typeof id !== 'string' || !OBJECT_ID.test(id)))) {
    throw new HttpError('消息位置无效', 400)
  }
  const signal = readThrough || readIds?.[0]
  if (!Array.isArray(received) || received.length > PAGE_SIZE || received.some((id) => typeof id !== 'string' || !OBJECT_ID.test(id)) ||
    (readThrough !== undefined && (typeof readThrough !== 'string' || !OBJECT_ID.test(readThrough)))) {
    throw new HttpError('消息位置无效', 400)
  }
  if (ctx.state.group) {
    const read = await groups.acknowledge(ctx.state.petUser._id, ctx.state.group, { received, readThrough, readIds, includeMentions: ctx.request.body?.includeMentions === true })
    if (signal && ctx.request.body?.syncRead === true) await push.publish([ctx.state.petUser._id], 'dirty', signal)
    ctx.body = Response.success(readIds ? {...read,exactRead:true} : read)
    return
  }
  const incoming = incomingFor(ctx.state.chat)
  const now = new Date()
  if (readThrough && !await Messages.exists({ ...incoming, _id: readThrough })) throw new HttpError('消息不存在', 404)
  await Promise.all([
    received.length && Messages.updateMany({ ...incoming, _id: { $in: received }, receivedAt: null }, { $set: { receivedAt: now } }),
    signal && Messages.updateMany({ ...incoming, _id: readIds ? { $in: readIds } : { $lte: readThrough }, readAt: null, recalledAt: null }, { $set: { readAt: now } }),
  ])
  if (signal && ctx.request.body?.syncRead === true) await push.publish([ctx.state.chat.user._id], 'dirty', signal)
  if (ctx.state.chat.surface === 'pet' && ctx.request.body?.conversationId !== undefined) {
    const [summary] = await Messages.aggregate([{ $match: { ...incoming, readAt: null, recalledAt: null } },
      { $group: { _id: null, count: { $sum: 1 }, ...unreadSummary.fields(false) } }])
    const unreadCount = summary?.count || 0
    ctx.body = Response.success({ ...(readIds ? {exactRead:true} : {}), unread: unreadCount > 0, unreadCount, ...unreadSummary.view(summary) })
    return
  }
  ctx.body = Response.success({ ...(readIds ? {exactRead:true} : {}), unread: Boolean(await Messages.exists({ ...incoming, readAt: null, recalledAt: null })) })
}

// Exact lookup by the authenticated sender and scoped thread. Retrying an unknown
// response must not depend on whether a message is still in the latest history page.
async function sendStatus(ctx) {
  const clientId=ctx.query.clientId
  if(typeof clientId!=='string'||!UUID.test(clientId)) throw new HttpError('发送标识无效',400)
  if(ctx.state.group){
    const message=await groups.sendStatus(ctx.state.petUser._id,ctx.state.group,clientId)
    ctx.body=Response.success({message})
    return
  }
  const scope=ctx.state.chat
  // The special football reply dedupe key is internal; ordinary chat and reminder
  // retries use the original UUID stored in the unique thread/sender/clientId key.
  const row=await Messages.findOne({thread:scope.thread,sender:scope.sender,clientId}).lean()
  ctx.body=Response.success({message:row?toView(row,scope):null})
}
async function searchMessages(ctx){
  const q=details.searchTerm(ctx.query.q)
  if(ctx.state.group){
    ctx.body=Response.success({messages:await groups.search(ctx.state.petUser._id,ctx.state.group,q)})
    return
  }
  const scope=ctx.state.chat
  const rows=await Messages.find({thread:scope.thread}).sort({_id:-1}).limit(500)
    .select('_id thread kind sender senderName text createdAt recalledAt replyTo social.type').lean()
  ctx.body=Response.success({messages:details.searchRows(rows.filter(r=>r.kind==='text'),q).map(row=>toView(row,scope))})
}
async function aroundMessage(ctx){
  const id=ctx.query.id
  if(!details.validId(id))throw new HttpError('消息位置无效',400)
  if(ctx.state.group){
    ctx.body=Response.success({messages:await groups.around(ctx.state.petUser._id,ctx.state.group,id)})
    return
  }
  const scope=ctx.state.chat
  const target=await Messages.findOne({_id:id,thread:scope.thread}).lean()
  if(!target)throw new HttpError('当前会话找不到这条消息',404)
  const thread=scope.thread
  const [before,after]=await Promise.all([
    Messages.find({thread,_id:{$lt:id}}).sort({_id:-1}).limit(9).lean(),
    Messages.find({thread,_id:{$gt:id}}).sort({_id:1}).limit(10).lean()
  ])
  ctx.body=Response.success({messages:[...before.reverse(),target,...after].map(row=>toView(row,scope))})
}
async function recallMessage(ctx){
  const id=ctx.request.body?.id
  if(!details.validId(id))throw new HttpError('消息标识无效',400)
  if(ctx.state.group){
    const message=await groups.recallMessage(ctx.state.petUser._id,ctx.state.group,id)
    ctx.body=Response.success(message)
    return
  }
  const scope=ctx.state.chat
  if(!friends.canSend(scope.relationship))throw new HttpError('当前会话不可撤回消息',403)
  const {row,changed}=await details.recall(Messages,{_id:id,thread:scope.thread,sender:scope.sender,kind:'text',social:null})
  if(changed) await push.publish(scope.relationship.memberIds,'recallDirect',row._id)
  ctx.body=Response.success(toView(row,scope))
}
async function send(ctx) {
  const { clientId, kind, text, preset, reminderId, reminderRole, mentionIds, mentionAll, footballReplyTo, replyTo } = ctx.request.body || {}
  if (typeof clientId !== 'string' || !UUID.test(clientId)) throw new HttpError('发送标识无效', 400)
  const roleReminder = kind === 'reminder' && reminderRole !== undefined && quickReminders.isRoleReminder(reminderId)
  if (reminderRole !== undefined && !roleReminder) throw new HttpError('角色提醒无效', 400)
  if (footballReplyTo !== undefined && (kind !== 'football' || typeof footballReplyTo !== 'string' || !OBJECT_ID.test(footballReplyTo))) {
    throw new HttpError('回踢标识无效', 400)
  }
  const replyId = footballReplyTo?.toLowerCase()
  if(replyTo!==undefined&&(kind!=='text'||!details.validId(replyTo)))throw new HttpError('只能引用当前会话中的普通消息',400)
  if (ctx.state.group) {
    if (kind === 'football') throw new HttpError('踢足球仅支持好友私聊', 400)
    if (roleReminder) throw new HttpError('角色提醒仅支持好友私聊', 400)
    if (kind === 'knock') throw new HttpError('敲敲仅支持好友私聊', 400)
    ctx.body = Response.success(await groups.send(ctx.state.petUser, ctx.state.group, { clientId, kind, text, preset, reminderId, mentionIds, mentionAll, replyTo }))
    return
  }
  const { thread, sender, user, relationship, surface } = ctx.state.chat
  if (mentionIds !== undefined || mentionAll !== undefined) throw new HttpError('@ 成员仅支持群聊', 400)
  if (!friends.canSend(relationship)) throw new HttpError('当前好友关系不可发送消息', 403)
  // 同一收件人的多端回踢共用一条记录；使用既有唯一索引，无需数据库迁移。
  const identity = { thread, sender, clientId: replyId ? "football-reply:" + replyId : clientId }
  const content = typeof text === 'string' ? text.trim() : ''
  const personalReminder = kind === 'reminder' && reminderId === undefined && preset === undefined
  if (roleReminder) {
    if (surface !== 'pet' || ctx.request.body?.conversationId !== thread || preset !== undefined ||
        typeof reminderRole !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(reminderRole) ||
        !content || content.length > 100 || /[\u0000-\u001f\u007f]/.test(content)) throw new HttpError('角色提醒无效', 400)
  } else if (personalReminder) {
    // 只传这一次实际发送的正文，个人模板标题、排序和启停都留在设备上。
    if (surface !== 'pet' || ctx.request.body?.conversationId !== thread || !content || content.length > 100) {
      throw new HttpError('个人提醒仅支持好友私聊，正文需为 1 到 100 个字符', 400)
    }
  } else if (kind === 'text') {
    if (!content || content.length > 500) throw new HttpError('消息需要填写 1 到 500 个字符', 400)
  } else if (kind === 'football' || kind === 'knock') {
    if (surface !== 'pet' || ctx.request.body?.conversationId !== thread ||
        text !== undefined || preset !== undefined || reminderId !== undefined) throw new HttpError(kind === 'football' ? '踢足球仅支持好友私聊' : '敲敲仅支持好友私聊', 400)
  } else if (kind === 'reminder' && reminderId !== undefined) {
    if (preset !== undefined || typeof reminderId !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(reminderId)) throw new HttpError('提醒标识无效', 400)
  } else if (kind !== 'heart' && !(kind === 'reminder' && typeof preset === 'string' && Object.hasOwn(PRESETS, preset))) {
    throw new HttpError('不支持这种消息', 400)
  }
  const existing = await Messages.findOne(identity).lean()
  const reminderRef = kind === 'reminder' ? reminderId : undefined
  if (existing) {
    if(existing.recalledAt&&kind==='text'){ctx.body=Response.success(toView(existing,ctx.state.chat));return}
    if (replyId && existing.footballRequestId !== clientId) throw new HttpError('这次传球已经回踢', 409)
    if (existing.kind !== kind || String(existing.replyTo||'')!==String(replyTo||'') || (kind === 'football' && String(existing.footballReplyTo || '') !== (replyId || '')) || ((kind === 'text' || personalReminder || roleReminder) && existing.text !== content) ||
      (roleReminder && existing.reminderAction?.roleKey !== reminderRole) ||
      (kind === 'reminder' && (existing.reminderId !== reminderRef || existing.preset !== preset))) {
      throw new HttpError('发送标识已经用于另一条消息', 409)
    }
    ctx.body = Response.success(toView(existing, ctx.state.chat))
    return
  }
  const recipientId = friends.otherMember(relationship, user._id)
  if (surface === 'pet') {
    const recipient = await User.findById(recipientId).select('status roleIds').lean()
    await assertProductAccess(recipient)
  }
  const reminder = roleReminder ? await quickReminders.resolveRoleReminder(recipientId, reminderRole, reminderRef, content)
    : reminderRef ? await quickReminders.resolveOfficialReminder({ reminderId: reminderRef, recipientId: String(recipientId) }) : null
  if (roleReminder && !reminder) throw new HttpError('提醒选项已更新，请刷新后再试', 409)
  if (reminderRef && !reminder) throw new HttpError('提醒未发布或不可用', 404)
  // 回查发送权限，避免在读取配置或校验收件人时已移除/拉黑仍可提交。
  if (!friends.canSend(await friends.getConversation(user._id, thread) || {})) throw new HttpError('当前好友关系不可发送消息', 403)
  if(replyTo&&!await Messages.exists({thread,_id:replyTo,kind:'text',recalledAt:null,social:null}))throw new HttpError('引用的消息已撤回或不可见',404)
  if (replyId && !await Messages.exists({ ...incomingFor(ctx.state.chat), kind: 'football', _id: replyId })) {
    throw new HttpError('没有找到能回踢的传球', 404)
  }
  if (replyId && await Messages.exists({thread,kind:'football',_id:{$gt:replyId}})) throw new HttpError('已有更新的传球，这次来球已失效', 409)
  await rateLimit.reserve({ senderId: String(user._id), recipientId: String(recipientId), conversationId: thread, clientId: identity.clientId, kind })
  const senderName = user.nickname || user.username || '桌宠'
  const entry = {
    ...identity, senderName, kind, createdAt: new Date(),
    ...(kind === 'text' ? { text: content,...(replyTo ? {replyTo} : {}) } : {}),
    ...(kind === 'football' ? { text: replyId ? '把球踢回来了' : '传球给你', ...(replyId ? { footballReplyTo: replyId, footballRequestId: clientId } : {}) } : {}),
    ...(reminder ? { reminderId: reminderRef, text: reminder.text, ...(reminder.action ? { reminderAction: reminder.action } : {}) }
      : personalReminder ? { text: content } : kind === 'reminder' ? { preset, text: PRESETS[preset] } : {}),
  }
  let message
  try {
    message = await Messages.findOneAndUpdate(identity, { $setOnInsert: entry }, { new: true, upsert: true }).lean()
  } catch (error) {
    if (error.code !== 11000) throw error
    message = await Messages.findOne(identity).lean()
    if (!message) throw error
  }
  if (replyId && message.footballRequestId !== clientId) throw new HttpError('这次传球已经回踢', 409)
  if(message.recalledAt&&kind==='text'){ctx.body=Response.success(toView(message,ctx.state.chat));return}
  if (String(message.replyTo||'')!==String(replyTo||'') || message.kind !== entry.kind || message.preset !== entry.preset || message.reminderId !== entry.reminderId ||
      (kind === 'football' && String(message.footballReplyTo || '') !== (replyId || '')) ||
      ((kind === 'text' || personalReminder || roleReminder) && message.text !== entry.text) ||
      (roleReminder && message.reminderAction?.roleKey !== reminderRole)) {
    throw new HttpError('发送标识已经用于另一条消息', 409)
  }
  await push.publish(relationship.memberIds, 'direct', message._id)
  ctx.body = Response.success(toView(message, ctx.state.chat))
}

async function confirmReminder(ctx) {
  const { id, conversationId } = ctx.request.body || {}
  if (typeof id !== 'string' || !OBJECT_ID.test(id) || typeof conversationId !== 'string' || ctx.state.group) {
    throw new HttpError('只能确认好友私聊提醒', 400)
  }
  const scope = ctx.state.chat
  if (conversationId !== scope.thread || !friends.canSend(scope.relationship)) throw new HttpError('当前好友关系不可确认提醒', 403)
  const peer = await User.findById(friends.otherMember(scope.relationship, scope.user._id)).select('status roleIds').lean()
  await assertProductAccess(peer)
  if (!friends.canSend(await friends.getConversation(scope.user._id, scope.thread) || {})) throw new HttpError('当前好友关系不可确认提醒', 403)
  const match = { ...incomingFor(scope), _id: id, kind: 'reminder' }
  // 只允许收件人确认。用原提醒上的条件更新保证多端和网络重试只记录一次。
  const changed = await Messages.findOneAndUpdate({ ...match, confirmedAt: null },
    { $currentDate: { confirmedAt: true } }, { new: true }).lean()
  const confirmed = changed || await Messages.findOne(match).lean()
  if (!confirmed?.confirmedAt) throw new HttpError('没有找到可确认的提醒', 404)
  if (changed) await push.publish(scope.relationship.memberIds, 'receipt', confirmed._id)
  ctx.body = Response.success(toView(confirmed, scope))
}

for (const [side, prefix] of [['admin', '/api/admin/pet-chat'], ['pet', '/api/pets/chat']]) {
  const guards = side === 'admin' ? [requireAdminPermission('admin.pet-chat.read'), scopeFor(side)] : [petUser, scopeFor(side)]
  router.get(prefix + '/messages', ...guards, history)
  if (side === 'pet') {
    router.get(prefix + '/message-status', ...guards, sendStatus)
    router.get(prefix + '/message-search', ...guards, searchMessages)
    router.get(prefix + '/message-around', ...guards, aroundMessage)
    router.post(prefix + '/message-recall', ...guards, recallMessage)
  }
  router.post(prefix + '/messages', ...guards, async (ctx) => {
    try {
      await send(ctx)
    } catch (error) {
      if (error.details?.code === rateLimit.RATE_LIMIT_CODE) ctx.set('Retry-After', String(error.details.retryAfterSeconds))
      throw error
    }
  })
  if (side === 'admin') router.get(prefix + '/poll', ...guards, poll)
  else router.get(prefix + '/poll', petUser, pollAll, scopeFor(side), poll)
  router.post(prefix + '/ack', ...guards, acknowledge)
  if (side === 'pet') router.post(prefix + '/reminder-confirmation', ...guards, confirmReminder)
}

const friendPrefix = '/api/pets/friends'
router.get(friendPrefix, petUser, async (ctx) => {
  const userId = ctx.state.petUser._id
  const directory = friends.list(userId)
  const [list, groupList, groupInvitations] = await Promise.all([
    directory,
    ctx.query.groups === '1' ? groups.list(userId, directory) : null,
    ctx.query.groups === '1' ? groups.listInvitations(userId, directory) : null,
  ])
  ctx.body = Response.success({ ...list, chatDetailVersion:1, interactions: true, friendProfiles: true, personalReminderVersion: 1, roleReminderVersion: 2, gamesVersion: 1, gameInviteVersion: 1, footballVersion: 1,
    ...(push.isEnabled() ? { pushVersion: 1 } : {}),
    ...(groupList ? { groups: groupList, groupInvitations, mentionsVersion: 1, mentionAllVersion: 1 } : {}) })
})
router.get(friendPrefix + '/profile', petUser, async (ctx) => {
  const userId = ctx.state.petUser._id
  const peerId = typeof ctx.query.userId === 'string' ? ctx.query.userId.toLowerCase() : ''
  const group = ctx.query.conversationId === undefined ? null : await groups.sharedGroup(userId, peerId, ctx.query.conversationId)
  ctx.body = Response.success(await friends.profile(userId, peerId, group))
})
router.post(friendPrefix + '/lookup', petUser, async (ctx) => {
  const peer = await friends.lookup(ctx.state.petUser._id, ctx.request.body?.code)
  ctx.body = Response.success({ peer: friends.publicUser(peer) })
})
router.post(friendPrefix + '/requests', petUser, async (ctx) => {
  const userId = ctx.state.petUser._id
  const body = ctx.request.body && typeof ctx.request.body === 'object' ? ctx.request.body : {}
  let peerId
  if ('peerId' in body || 'conversationId' in body) {
    peerId = typeof body.peerId === 'string' ? body.peerId.toLowerCase() : ''
    const group = await groups.sharedGroup(userId, peerId, body.conversationId)
    const profile = await friends.profile(userId, peerId, group)
    if (profile.friendStatus === 'self') throw new HttpError('不能添加自己为好友', 400)
  } else {
    peerId = (await friends.lookup(userId, body.code))._id
  }
  const result = await friends.requestPeer(userId, peerId)
  if (result.id) await push.publish([userId, peerId], 'directory', result.id)
  ctx.body = Response.success(result)
})
router.post(friendPrefix + '/requests/:id/respond', petUser, async (ctx) => {
  const userId = ctx.state.petUser._id
  const { peerId, ...result } = await friends.respond(userId, ctx.params.id, ctx.request.body?.action)
  await push.publish([userId, peerId], 'directory', result.id)
  ctx.body = Response.success(result)
})
for (const action of ['remove', 'block', 'unblock']) {
  router.post(friendPrefix + '/:id/' + action, petUser, async (ctx) => {
    const userId = ctx.state.petUser._id
    const result = await friends.changeFriendship(userId, ctx.params.id, action)
    await push.publish([userId, result.peer.id], 'directory', result.peer.id)
    ctx.body = Response.success(result)
  })
}

const groupPrefix = '/api/pets/chat/groups'
router.post(groupPrefix, petUser, async (ctx) => {
  ctx.body = Response.success(await groups.create(ctx.state.petUser._id, ctx.request.body))
})
router.post(groupPrefix + '/:id/members', petUser, async (ctx) => {
  ctx.body = Response.success(await groups.invite(ctx.state.petUser._id, ctx.params.id, ctx.request.body?.memberIds))
})
router.post('/api/pets/chat/group-invitations/:id/respond', petUser, async (ctx) => {
  ctx.body = Response.success(await groups.respondInvitation(ctx.state.petUser._id, ctx.params.id, ctx.request.body?.action))
})
router.post(groupPrefix + '/:id/leave', petUser, async (ctx) => {
  ctx.body = Response.success(await groups.leave(ctx.state.petUser._id, ctx.params.id))
})

module.exports = router
module.exports._sendStatus = sendStatus
module.exports._messageDetails={searchMessages,aroundMessage,recallMessage}
