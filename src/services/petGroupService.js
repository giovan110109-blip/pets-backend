const { Types } = require('mongoose')
const Group = require('../models/petChatGroup')
const Messages = require('../models/petGroupMessage')
const Friendship = require('../models/petFriendship')
const User = require('../models/user')
const friends = require('./petFriendService')
const push = require('./petChatPushService')
const details = require('./petChatDetails')
const unreadSummary = require('./petUnreadSummary')
const { assertProductAccess } = require('./petAccountService')
const chatRateLimit = require('./petChatRateLimit')
const { HttpError } = require('../utils/response')

const PREFIX = 'pet-group:'
const OBJECT_ID = /^[a-f0-9]{24}$/
const MAX_MEMBERS = 20
const MAX_MENTIONS = 5
const PAGE_SIZE = 30
const INVITE_LIFETIME = 7 * 24 * 60 * 60_000
const MAX_INVITATIONS = 150

const idFor = (groupId) => PREFIX + String(groupId)
const isGroupId = (value) => typeof value === 'string' && value.startsWith(PREFIX)
const memberFilter = (groupId, userId) => ({ _id: groupId, 'members.userId': userId })
const visibility = (group, userId) => {
  const membership = group.members.find((member) => String(member.userId) === String(userId))
  if (!membership) throw new HttpError('群聊不存在或当前账号没有权限', 404)
  return { groupId: group._id, seq: { $gt: membership.joinedAfter } }
}

const messageView = (row, userId) => ({
  id: String(row._id), conversationId: idFor(row.groupId), kind: row.kind === 'reminder' ? 'reminder' : 'text',
  sender: String(row.senderId) === String(userId) ? 'pet' : 'admin',
  senderId: String(row.senderId), senderName: row.senderName,
  text: row.text, seq: row.seq, createdAt: row.createdAt,
  ...(row.kind === 'reminder' ? { gameNotice: true, gameId: row.gameId, gameKind: row.gameKind, gameResult: row.gameResult, gameOutcome: row.gameOutcome, gameLeader: row.gameLeader } : {}),
  ...(String(row.senderId) === String(userId) && typeof row.clientId === 'string' ? {clientId:row.clientId} : {}),
  ...(row.mentionAll === true ? { mentionAll: true } : {}),
  ...(row.mentionIds?.length ? { mentionIds: row.mentionIds.map(String) } : {}),
  ...details.mapDetails(row),
})

async function summaries(groups, userId) {
  const ids = [...new Set(groups.flatMap((group) => group.members.map((member) => String(member.userId))))]
  const profiles = ids.length ? await User.find({ _id: { $in: ids } }).select('username nickname avatar').lean() : []
  const byId = new Map(profiles.map((profile) => [String(profile._id), profile]))
  return groups.map((group) => ({
    conversationId: idFor(group._id),
    name: group.name,
    ownerId: group.ownerId ? String(group.ownerId) : null,
    memberCount: group.members.length,
    canInvite: true,
    canManage: String(group.ownerId) === String(userId),
    members: group.members.map((member) => friends.publicUser(byId.get(String(member.userId)), member.userId)),
  }))
}

async function list(userId, directory) {
  const groups = await Group.find({ 'members.userId': userId }).sort({ updatedAt: -1, _id: -1 }).lean()
  const [views, { friendships }] = await Promise.all([summaries(groups, userId), directory || friends.list(userId)])
  const eligible = new Set(friendships.filter((entry) => entry.canSend).map((entry) => entry.peer.id))
  const now = new Date()
  return views.map((view, i) => ({
    ...view,
    pendingInvitationUserIds: (groups[i].invitations || []).filter((row) =>
      live(row, now) && memberOf(groups[i], row.inviterId) && eligible.has(String(row.userId))).map((row) => String(row.userId)),
  }))
}

async function groupFor(userId, groupId, withInvitations = false) {
  if (typeof groupId !== 'string' || !OBJECT_ID.test(groupId)) throw new HttpError('群聊标识无效', 400)
  const query = Group.findOne(memberFilter(groupId, userId))
  const group = await (withInvitations ? query : query.select('-invitations')).lean()
  if (!group) throw new HttpError('群聊不存在或当前账号没有权限', 404)
  return group
}

const live = (row, now) => row.status === 'pending' && row.expiresAt > now
const inviteId = (row) => String(row._id)
const memberOf = (group, userId) => group.members.some((member) => String(member.userId) === String(userId))

async function sharedGroup(userId, peerId, conversationId) {
  if (!isGroupId(conversationId)) throw new HttpError('群聊标识无效', 400)
  const group = await groupFor(userId, conversationId.slice(PREFIX.length))
  if (!memberOf(group, peerId)) throw new HttpError('目标不在当前群聊', 404)
  return group
}

function requestedFriends(userId, ids, allowEmpty = false) {
  if (!Array.isArray(ids) || (!allowEmpty && !ids.length) || ids.length >= MAX_MEMBERS ||
      ids.some((id) => typeof id !== 'string' || !OBJECT_ID.test(id) || id === String(userId))) {
    throw new HttpError('请选择有效的好友加入群聊', 400)
  }
  return [...new Set(ids)]
}

async function allowedFriends(userId) {
  const { friendships } = await friends.list(userId)
  return new Set(friendships.filter((entry) => entry.canSend).map((entry) => entry.peer.id))
}

async function publishDirectory(ids, id) {
  ids = [...new Set(ids.map(String))]
  for (let i = 0; i < ids.length; i += MAX_MEMBERS) {
    await push.publish(ids.slice(i, i + MAX_MEMBERS), 'directory', id)
  }
}

const invitation = (userId, inviterId, now) => ({
  _id: new Types.ObjectId(), userId, inviterId, status: 'pending', createdAt: now,
  expiresAt: new Date(now.getTime() + INVITE_LIFETIME),
})

async function create(userId, body) {
  const name = typeof body?.name === 'string' ? body.name.trim() : ''
  if (!name || [...name].length > 40) throw new HttpError('群聊名称需要填写 1 到 40 个字符', 400)
  const ids = requestedFriends(userId, body?.memberIds ?? [], true)
  if (ids.length) {
    const allowed = await allowedFriends(userId)
    if (ids.some((id) => !allowed.has(id))) throw new HttpError('只能邀请当前可发送消息的好友', 403)
  }
  const groupId = new Types.ObjectId()
  await chatRateLimit.reserveGroupInvite(userId, String(groupId))
  const now = new Date()
  const rows = ids.map((id) => invitation(id, userId, now))
  const group = await Group.create({ _id: groupId, name, ownerId: userId, members: [{ userId, joinedAfter: 0 }], invitations: rows })
  if (rows.length) await publishDirectory(ids, groupId)
  return {
    ...(await summaries([group], userId))[0],
    invitationResults: rows.map((row) => ({ userId: String(row.userId), status: 'invited', invitationId: inviteId(row) })),
  }
}

async function invite(userId, groupId, ids) {
  const requested = requestedFriends(userId, ids)
  const attemptId = String(new Types.ObjectId())
  for (let attempt = 0; attempt < 8; attempt++) {
    const current = await groupFor(userId, groupId, true)
    const allowed = await allowedFriends(userId)
    const now = new Date()
    const rows = (current.invitations || []).filter((row) =>
      row.expiresAt.getTime() + INVITE_LIFETIME > now.getTime())
    const pending = new Map(rows.filter((row) => live(row, now) && memberOf(current, row.inviterId)).map((row) => [String(row.userId), row]))
    const additions = []
    const results = requested.map((id) => {
      if (memberOf(current, id)) return { userId: id, status: 'member' }
      if (!allowed.has(id)) return { userId: id, status: 'ineligible' }
      if (pending.has(id)) return { userId: id, status: 'pending', invitationId: inviteId(pending.get(id)) }
      if (current.members.length >= MAX_MEMBERS) return { userId: id, status: 'ineligible' }
      const row = invitation(id, userId, now)
      additions.push(row)
      return { userId: id, status: 'invited', invitationId: inviteId(row) }
    })
    if (!additions.length) return { results }
    // Bound recent invitations for the group independently of the per-account rolling limit.
    if (rows.filter((row) => now.getTime() - row.createdAt.getTime() < 60_000).length + additions.length > 40 ||
        pending.size + additions.length > MAX_INVITATIONS) {
      throw new HttpError('群聊邀请过于频繁，请稍后再试', 429)
    }
    await chatRateLimit.reserveGroupInvite(userId, attemptId)
    const historySlots = MAX_INVITATIONS - pending.size - additions.length
    const retain = [...pending.values(),
      ...(historySlots ? rows.filter((row) => pending.get(String(row.userId)) !== row).slice(-historySlots) : [])]
    const result = await Group.updateOne({ _id: current._id, membershipRevision: current.membershipRevision }, {
      $set: { invitations: [...retain, ...additions] }, $inc: { membershipRevision: 1 },
    })
    if (result.modifiedCount) {
      await publishDirectory([...additions.map((row) => row.userId), ...current.members.map((member) => member.userId)], groupId)
      return { results }
    }
  }
  throw new HttpError('群聊邀请刚刚发生变化，请重试', 409)
}

async function listInvitations(userId, directory) {
  const now = new Date()
  const [groups, { friendships }] = await Promise.all([
    Group.find({ invitations: { $elemMatch: { userId, status: 'pending', expiresAt: { $gt: now } } } })
      .select('name members.userId invitations').sort({ updatedAt: -1 }).limit(100).lean(),
    directory || friends.list(userId),
  ])
  const allowed = new Set(friendships.filter((entry) => entry.canSend).map((entry) => entry.peer.id))
  const rows = groups.flatMap((group) => group.invitations.filter((row) =>
    String(row.userId) === String(userId) && live(row, now) && allowed.has(String(row.inviterId)) &&
    memberOf(group, row.inviterId) && !memberOf(group, userId)
  ).map((row) => ({ group, row })))
  const peers = new Map((await User.find({ _id: { $in: [...new Set(rows.map(({ row }) => String(row.inviterId)))] } })
    .select('nickname avatar').lean()).map((user) => [String(user._id), user]))
  return rows.sort((a, b) => b.row.createdAt - a.row.createdAt).slice(0, 100).map(({ row, group }) => {
    const inviterId = String(row.inviterId)
    const inviter = peers.get(inviterId)
    return {
      id: inviteId(row), groupId: String(group._id), conversationId: idFor(group._id), groupName: group.name,
      inviter: { id: inviterId, nickname: inviter?.nickname || '桌宠好友', avatar: inviter?.avatar || '' },
      status: row.status, createdAt: row.createdAt, expiresAt: row.expiresAt,
    }
  })
}

async function respondInvitation(userId, id, action) {
  if (typeof id !== 'string' || !OBJECT_ID.test(id) || !['accept', 'reject'].includes(action)) {
    throw new HttpError('群聊邀请参数无效', 400)
  }
  const status = action === 'accept' ? 'accepted' : 'rejected'
  for (let attempt = 0; attempt < 8; attempt++) {
    const current = await Group.findOne({ invitations: { $elemMatch: { _id: id, userId } } }).lean()
    if (!current) throw new HttpError('群聊邀请不存在', 404)
    const row = current.invitations.find((item) => inviteId(item) === id)
    const response = { id, status, ...(status === 'accepted' && { conversationId: idFor(current._id) }) }
    if (row.status === status) {
      if (status === 'accepted' && !memberOf(current, userId)) throw new HttpError('你已经离开该群', 409)
      return response
    }
    const now = new Date()
    if (!live(row, now)) throw new HttpError('群聊邀请已过期或已处理', 409)
    const joining = action === 'accept' && !memberOf(current, userId)
    if (action === 'accept') {
      if (!memberOf(current, row.inviterId)) throw new HttpError('邀请人已离开群聊', 409)
      if (joining && current.members.length >= MAX_MEMBERS) throw new HttpError('群聊已满，暂时无法加入', 409)
      const inviter = await User.findById(row.inviterId).select('status roleIds').lean()
      try { await assertProductAccess(inviter) } catch (error) {
        if (error.status !== 403) throw error
        throw new HttpError('该好友邀请已失效', 409)
      }
      if (!(await allowedFriends(row.inviterId)).has(String(userId))) throw new HttpError('该好友邀请已失效', 409)
    }
    // Invite consumption and membership write are one group-document update; lastSeq defines the visibility fence.
    const updated = await Group.updateOne({
      _id: current._id, membershipRevision: current.membershipRevision,
      ...(joining && { lastSeq: current.lastSeq }),
      invitations: { $elemMatch: { _id: id, userId, status: 'pending', expiresAt: { $gt: new Date() } } },
    }, {
      $set: { 'invitations.$.status': status, 'invitations.$.respondedAt': now },
      ...(joining && { $push: { members: { userId, joinedAfter: current.lastSeq } } }),
      $inc: { membershipRevision: 1 },
    })
    if (updated.modifiedCount) {
      await publishDirectory([userId, row.inviterId, ...(joining ? current.members.map((member) => member.userId) : [])], id)
      return response
    }
  }
  throw new HttpError('群聊成员刚刚发生变化，请重试', 409)
}

async function leave(userId, groupId) {
  for (let attempt = 0; attempt < 8; attempt++) {
    const current = await groupFor(userId, groupId, true)
    const members = current.members.filter((member) => String(member.userId) !== String(userId))
    const ownerId = String(current.ownerId) === String(userId) ? members[0]?.userId || null : current.ownerId
    const now = new Date()
    const cancelled = (current.invitations || []).filter((row) => String(row.inviterId) === String(userId) && live(row, now))
    const cancellations = new Set(cancelled.map(inviteId))
    const invitations = (current.invitations || []).map((row) =>
      cancellations.has(inviteId(row)) ? { ...row, status: 'cancelled', respondedAt: now } : row)
    const result = await Group.updateOne({ _id: current._id, membershipRevision: current.membershipRevision }, {
      $set: { members, ownerId, invitations }, $inc: { membershipRevision: 1 },
    })
    if (result.modifiedCount) {
      const invitees = cancelled.map((row) => row.userId)
      await publishDirectory([userId, ...members.map((m) => m.userId), ...invitees], groupId)
      return { conversationId: idFor(groupId), left: true }
    }
  }
  throw new HttpError('群聊成员刚刚发生变化，请重试', 409)
}

async function sendStatus(userId,group,clientId){
  const row=await Messages.findOne({...visibility(group,userId),senderId:userId,clientId}).lean()
  return row ? messageView(row,userId) : null
}
async function search(userId,group,q){
  const rows=await Messages.find(visibility(group,userId)).sort({seq:-1}).limit(500).lean()
  return details.searchRows(rows,q).map(row=>messageView(row,userId))
}
async function around(userId,group,id){
  const scope=visibility(group,userId)
  const target=await Messages.findOne({...scope,_id:id}).lean()
  if(!target)throw new HttpError('当前群聊找不到这条消息',404)
  const [before,after]=await Promise.all([
    Messages.find({...scope,seq:{...scope.seq,$lt:target.seq}}).sort({seq:-1}).limit(9).lean(),
    Messages.find({...scope,seq:{$gt:Math.max(target.seq,scope.seq.$gt)}}).sort({seq:1}).limit(10).lean()
  ])
  return [...before.reverse(),target,...after].map(row=>messageView(row,userId))
}
async function recallMessage(userId,group,id){
  const scope=visibility(group,userId)
  if(!await Group.exists({...memberFilter(group._id,userId),members:{$elemMatch:{userId,joinedAfter:scope.seq.$gt}}})){
    throw new HttpError('群聊不存在或当前账号没有权限',404)
  }
  const {row,changed}=await details.recall(Messages,{...scope,_id:id,senderId:userId,kind:{$ne:'reminder'}})
  if(changed)await push.publish(group.members.map(m=>m.userId),'recallGroup',row._id)
  return messageView(row,userId)
}
async function history(userId, group, before) {
  const filter = visibility(group, userId)
  if (before) {
    const cursor = await Messages.findOne({ ...filter, _id: before }).select('seq').lean()
    if (!cursor) throw new HttpError('消息位置无效', 404)
    filter.seq.$lt = cursor.seq
  }
  const [rows,firstUnread]=await Promise.all([
    Messages.find(filter).sort({seq:-1}).limit(PAGE_SIZE+1).lean(),
    before?null:Messages.findOne({...filter,senderId:{$ne:userId},readBy:{$ne:userId},recalledAt:null,$expr:unreadSummary.ordinary(true)}).sort({seq:1}).select('_id').lean()
  ])
  return {exactRead:true,messages:rows.slice(0,PAGE_SIZE).reverse().map(row=>messageView(row,userId)),more:rows.length>PAGE_SIZE,
    ...(firstUnread?{firstUnread:String(firstUnread._id)}:{})}

}

// 按当前群成员及其加入边界读取增量记录，不信任增量队列的历史成员快照。
async function syncMessages(userId, ids) {
  if (!ids.length) return []
  const groups = await Group.find({ 'members.userId': userId }).select('-invitations').lean()
  if (!groups.length) return []
  const records = await Messages.find({ _id: { $in: ids }, $or: groups.map((group) => visibility(group, userId)) }).lean()
  return records.map((row) => messageView(row, userId))
}

const allToken = /(?:^|[\s([{，。！？：；、])@全体成员(?=$|[\s)\]}，。！？：；、,.!?;:])/u
const mentionPair = (senderId, id) => [senderId, id].sort().join(':')

async function allMentionIds(current, senderId) {
  const others = current.members.map(member => String(member.userId)).filter(id => id !== senderId)
  if (!others.length) return []
  const blocked = await Friendship.find({
    _id: { $in: others.map(id => mentionPair(senderId, id)) }, 'blockedBy.0': { $exists: true },
  }).select('_id').lean()
  const excluded = new Set(blocked.map(pair => String(pair._id)))
  return others.filter(id => !excluded.has(mentionPair(senderId, id))).sort()
}

async function send(user, group, { clientId, kind, text, preset, reminderId, mentionIds, mentionAll, replyTo, gameId, gameKind, gameResult, gameOutcome, gameLeader }, gameReminder = false) {
  if (kind !== (gameReminder ? 'reminder' : 'text') || preset !== undefined || reminderId !== undefined ||
      gameReminder && (mentionIds !== undefined || mentionAll !== undefined)) throw new HttpError('群聊目前只支持文字消息', 400)
  if(replyTo!==undefined&&(gameReminder||!details.validId(replyTo)))throw new HttpError('只能引用当前群聊中的文字消息',400)
  const content = typeof text === 'string' ? text.trim() : ''
  if (!content || content.length > 500) throw new HttpError('消息需要填写 1 到 500 个字符', 400)
  const senderId = String(user._id)
  const all = mentionAll === true
  if (mentionAll !== undefined && (!all || mentionIds !== undefined || !allToken.test(content))) {
    throw new HttpError('请选择「全体成员」进行群聊提及', 400)
  }
  if (mentionIds === undefined) mentionIds = []
  if (!Array.isArray(mentionIds) || mentionIds.length > MAX_MENTIONS || new Set(mentionIds).size !== mentionIds.length ||
      mentionIds.some((id) => typeof id !== 'string' || !OBJECT_ID.test(id) || id === senderId)) {
    throw new HttpError('请选择不超过 5 位不同的群成员', 400)
  }
  // 按账号而非昵称保存，重试时成员的选择顺序无关紧要。
  const mentions = [...mentionIds].sort()
  const identity = { groupId: group._id, senderId: user._id, clientId }
  const filter = visibility(group, user._id)
  const memberScope = { _id: group._id, members: { $elemMatch: { userId: user._id, joinedAfter: filter.seq.$gt } } }
  let message = await Messages.findOne(identity).lean()
  let audience
  if (message && message.seq <= filter.seq.$gt) throw new HttpError('发送标识已用于上次加入群聊时的消息', 409)
  if (!message) {
    if(replyTo&&!await Messages.exists({...filter,_id:replyTo,kind:{$ne:'reminder'},recalledAt:null}))throw new HttpError('引用的消息已撤回或不可见',404)
    if (mentions.some((id) => !memberOf(group, id))) throw new HttpError('被提及的用户已不在群聊', 400)
    if (mentions.length && await Friendship.exists({
      _id: { $in: mentions.map((id) => mentionPair(senderId, id)) }, 'blockedBy.0': { $exists: true },
    })) throw new HttpError('当前关系不可提及该成员', 400)
    if (!await Group.exists(memberScope)) throw new HttpError('群聊不存在或当前账号没有权限', 404)
    if (!gameReminder) await chatRateLimit.reserve({ senderId: String(user._id), conversationId: idFor(group._id), clientId, kind })
    // 与取序号同时确认被提及成员仍在群内，避免使用加锁前的成员名单。
    const sendScope = mentions.length ? { ...memberScope, 'members.userId': { $all: mentions.map((id) => new Types.ObjectId(id)) } } : memberScope
    const current = await Group.findOneAndUpdate(sendScope, { $inc: { lastSeq: 1 } }, { new: true }).select('-invitations').lean()
    if (!current) {
      if (mentions.length && await Group.exists(memberScope)) throw new HttpError('被提及的用户已不在群聊', 400)
      throw new HttpError('群聊不存在或当前账号没有权限', 404)
    }
    audience = current.members.map((member) => member.userId)
    const recipients = all ? await allMentionIds(current, senderId) : mentions
    try {
      message = await Messages.findOneAndUpdate(identity, { $setOnInsert: {
        ...identity, seq: current.lastSeq, text: content,...(replyTo?{replyTo}:{}),
        ...(gameReminder ? {kind:'reminder',gameId,gameKind,gameResult,gameOutcome,gameLeader} : {}),
        ...(all ? { mentionAll: true } : {}),
        ...(recipients.length ? { mentionIds: recipients } : {}),
        senderName: user.nickname || user.username || '桌宠', createdAt: new Date(),
      } }, { new: true, upsert: true }).lean()
    } catch (error) {
      if (error.code !== 11000) throw error
      message = await Messages.findOne(identity).lean()
      if (!message) throw error
    }
    if (message.seq <= filter.seq.$gt) throw new HttpError('发送标识已用于上次加入群聊时的消息', 409)
  }
  if(message.recalledAt&&!gameReminder)return messageView(message,user._id)
  const priorMentions = (message.mentionIds || []).map(String).sort()
  if (String(message.replyTo||'')!==String(replyTo||'') || message.text !== content || (message.kind === 'reminder') !== gameReminder || (message.mentionAll === true) !== all ||
      (!all && (priorMentions.length !== mentions.length || mentions.some((id, index) => id !== priorMentions[index])))) {
    throw new HttpError('发送标识已经用于另一条消息', 409)
  }
  if (audience || gameReminder) await push.publish(audience || group.members.map(member => member.userId), 'group', message._id)
  return messageView(message, user._id)
}

const unreadMention = (userId) => ({ $max: { $in: [new Types.ObjectId(String(userId)), { $ifNull: ['$mentionIds', []] }] } })

async function acknowledge(userId, group, { received, readThrough, readIds, includeMentions }) {
  const filter = visibility(group, userId)
  const incoming = { ...filter, senderId: { $ne: userId } }
  const cursor = readThrough ? await Messages.findOne({ ...filter, _id: readThrough }).select('seq').lean() : null
  if (readThrough && !cursor) throw new HttpError('消息不存在', 404)
  // 按可见序列写每个用户的独立读/送达记号。并发晚落库的旧序列不会被一起误标为已读。
  await Promise.all([
    received.length && Messages.updateMany({ ...incoming, _id: { $in: received }, receivedBy: { $ne: userId } }, { $addToSet: { receivedBy: userId } }),
    readIds && Messages.updateMany({ ...incoming, _id: { $in: readIds }, readBy: { $ne: userId } }, { $addToSet: { readBy: userId } }),
    cursor && Messages.updateMany({ ...incoming, seq: { ...filter.seq, $lte: cursor.seq }, readBy: { $ne: userId } }, { $addToSet: { readBy: userId } }),
  ])
  const unreadQuery = { ...incoming, recalledAt: null, readBy: { $ne: userId } }
  if (includeMentions) {
    const [summary] = await Messages.aggregate([{ $match: unreadQuery }, {
      $group: { _id: null, unreadCount: { $sum: 1 }, mentionedUnread: unreadMention(userId), ...unreadSummary.fields(true) },
    }])
    const unreadCount = summary?.unreadCount || 0
    return { unread: unreadCount > 0, unreadCount, mentionedUnread: summary?.mentionedUnread === true, ...unreadSummary.view(summary) }
  }
  const unreadCount = await Messages.countDocuments(unreadQuery)
  return { unread: unreadCount > 0, unreadCount }
}

async function poll(userId) {
  const groups = await Group.find({ 'members.userId': userId }).select('-invitations').lean()
  if (!groups.length) return { messages: [], conversations: [], more: false }
  const filters = groups.map((group) => visibility(group, userId))
  const recipientId = new Types.ObjectId(String(userId))
  const scope = { $or: filters, senderId: { $ne: recipientId } }
  const unreadQuery = { ...scope, recalledAt: null, readBy: scope.senderId }
  const [rows, unread, latest] = await Promise.all([
    Messages.find({ ...scope, receivedBy: scope.senderId }).sort({ _id: 1 }).limit(PAGE_SIZE + 1).lean(),
    Messages.aggregate([{ $match: unreadQuery }, { $group: { _id: '$groupId', count: { $sum: 1 },
      mentionedUnread: unreadMention(recipientId), ...unreadSummary.fields(true),
    } }]),
    // 不以分配出的 lastSeq 为准：并发重试可能留下没有消息的序号。
    Promise.all(filters.map((filter) => Messages.findOne(filter).sort({ seq: -1 }).select('seq').lean())),
  ])
  const counts = new Map(unread.map((row) => [String(row._id), row]))
  return {
    messages: rows.slice(0, PAGE_SIZE).map((row) => messageView(row, userId)),
    conversations: groups.map((group, index) => {
      const count = counts.get(String(group._id))
      const unreadCount = count?.count || 0
      return { conversationId: idFor(group._id), unread: unreadCount > 0, unreadCount,
        latestSeq: latest[index]?.seq || 0, mentionedUnread: count?.mentionedUnread === true, ...unreadSummary.view(count) }
    }),
    more: rows.length > PAGE_SIZE,
  }
}

module.exports = { PREFIX, isGroupId, list, groupFor, sharedGroup, create, invite, listInvitations, respondInvitation, leave, history, syncMessages, sendStatus, search, around, recallMessage, send, sendGameReminder: (user,group,args) => send(user,group,args,true), acknowledge, poll }
