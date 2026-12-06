const { randomBytes } = require('node:crypto')
const { Types } = require('mongoose')
const Friendship = require('../models/petFriendship')
const Codes = require('../models/petFriendCode')
const Profiles = require('../models/petPublicProfile')
const User = require('../models/user')
const { getPetRelationship, assertProductAccess } = require('./petAccountService')
const { HttpError } = require('../utils/response')

const codeFormat = /^[A-F0-9]{16}$/
const requestFormat = /^[A-Fa-f0-9]{24}$/
const pairId = (members) => members.map(String).sort().join(':')
const otherMember = (pair, userId) => pair.memberIds.find((id) => String(id) !== String(userId))
const blocked = (pair) => Boolean(pair.blockedBy?.length)
const canSend = (pair) => pair.active && !blocked(pair)
const publicUser = (user, id = user._id) => ({
  id: String(id), username: user?.username || '', nickname: user?.nickname || '', avatar: user?.avatar || '',
})
const friendshipView = (pair, userId, peer, peerAllowed) => ({
  id: pair._id,
  conversationId: pair.conversationId,
  status: blocked(pair) ? 'blocked' : pair.active ? 'active' : 'removed',
  canSend: canSend(pair) && peerAllowed,
  blockedByMe: pair.blockedBy.some((id) => String(id) === String(userId)),
  peer: publicUser(peer, otherMember(pair, userId)),
})

async function peerCanUse(user) {
  try {
    await assertProductAccess(user)
    return true
  } catch (error) {
    if (error.status === 403) return false
    throw error
  }
}

async function initialize(memberIds, legacy) {
  const _id = pairId(memberIds)
  const existing = await Friendship.findById(_id).lean()
  if (existing) return existing
  const entry = {
    memberIds: legacy ? legacy.memberIds : memberIds.map(String).sort(),
    conversationId: legacy ? legacy.threadKey : 'pet-friends:' + _id,
    active: Boolean(legacy),
    everAccepted: Boolean(legacy),
    blockedBy: [],
    revision: 0,
  }
  try {
    return await Friendship.findOneAndUpdate({ _id }, { $setOnInsert: entry }, { upsert: true, new: true }).lean()
  } catch (error) {
    if (error.code !== 11000) throw error
    const pair = await Friendship.findById(_id).lean()
    if (!pair) throw error
    return pair
  }
}

async function legacyPair(userId) {
  const legacy = await getPetRelationship(userId)
  if (!legacy) return null
  return await Friendship.findById(pairId(legacy.memberIds)).lean() || initialize(legacy.memberIds, legacy)
}

async function getCode(userId) {
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const row = await Codes.findOneAndUpdate({ _id: userId }, {
        $setOnInsert: { code: randomBytes(8).toString('hex').toUpperCase() },
      }, { upsert: true, new: true }).lean()
      return row.code
    } catch (error) {
      if (error.code !== 11000) throw error
      const row = await Codes.findById(userId).lean()
      if (row) return row.code
    }
  }
  throw new HttpError('好友码暂时无法生成', 503)
}

async function lookup(userId, input) {
  const code = typeof input === 'string' ? input.trim().toUpperCase() : ''
  if (!codeFormat.test(code)) throw new HttpError('好友码格式无效', 400)
  const row = await Codes.findOne({ code }).lean()
  if (row && String(row._id) === String(userId)) throw new HttpError('不能添加自己', 400)
  const peer = row && await User.findById(row._id).select('username nickname avatar status roleIds').lean()
  try {
    await assertProductAccess(peer)
  } catch (error) {
    if (error.status !== 403) throw error
    throw new HttpError('好友码无效或账号不可用', 404)
  }
  const pair = await Friendship.findById(pairId([userId, peer._id])).lean()
  if (blocked(pair || {})) throw new HttpError('好友码无效或账号不可用', 404)
  return peer
}

async function listPairs(userId) {
  const legacy = await legacyPair(userId)
  const pairs = await Friendship.find({ memberIds: userId }).sort({ updatedAt: -1 }).lean()
  if (legacy) pairs.sort((a, b) => Number(b._id === legacy._id) - Number(a._id === legacy._id))
  return pairs
}

async function list(userId) {
  const [code, pairs] = await Promise.all([getCode(userId), listPairs(userId)])
  const users = await User.find({ _id: { $in: pairs.map((pair) => otherMember(pair, userId)) } }).select('username nickname avatar status roleIds').lean()
  const peers = new Map(users.map((user) => [String(user._id), user]))
  const visible = pairs.filter((pair) => pair.everAccepted || pair.blockedBy.some((id) => String(id) === String(userId)))
  const friendships = await Promise.all(visible.map(async (pair) => {
    const peer = peers.get(String(otherMember(pair, userId)))
    return friendshipView(pair, userId, peer, canSend(pair) && await peerCanUse(peer))
  }))
  return {
    code,
    friendships,
    requests: pairs.filter((pair) => pair.requestId && (!blocked(pair) || String(pair.requestedBy) === String(userId))).map((pair) => ({
      id: String(pair.requestId),
      direction: String(pair.requestedBy) === String(userId) ? 'outgoing' : 'incoming',
      status: pair.requestStatus,
      peer: publicUser(peers.get(String(otherMember(pair, userId))), otherMember(pair, userId)),
    })),
  }
}

async function getConversation(userId, conversationId) {
  if (conversationId === undefined) return legacyPair(userId)
  if (typeof conversationId !== 'string' || !conversationId || conversationId.length > 150) throw new HttpError('会话标识无效', 400)
  if (conversationId.startsWith('pet-friends:')) {
    return Friendship.findOne({ memberIds: userId, conversationId, everAccepted: true }).lean()
  }
  const pair = await legacyPair(userId)
  return pair?.conversationId === conversationId ? pair : null
}

async function mutate(filter, change) {
  // 乐观并发控制避免接受、拒绝、移除和拉黑互相覆盖。
  for (let attempt = 0; attempt < 6; attempt++) {
    const pair = await Friendship.findOne(filter).lean()
    if (!pair) throw new HttpError('好友关系或请求不存在', 404)
    const fields = change(pair)
    if (!fields) return pair
    const updated = await Friendship.findOneAndUpdate({ _id: pair._id, revision: pair.revision }, {
      $set: fields, $inc: { revision: 1 },
    }, { new: true }).lean()
    if (updated) return updated
  }
  throw new HttpError('关系刚刚发生变化，请重试', 409)
}

async function request(userId, code) {
  const peer = await lookup(userId, code)
  return requestPeer(userId, peer._id)
}

async function profile(userId, peerId, shareGroup = null) {
  if (typeof peerId !== 'string' || !requestFormat.test(peerId)) throw new HttpError('资料标识无效', 400)
  peerId = peerId.toLowerCase()
  const self = String(userId) === peerId
  let pair
  if (!self) {
    await legacyPair(userId)
    pair = await Friendship.findById(pairId([userId, peerId])).lean()
    if ((pair && blocked(pair)) || (!(pair && canSend(pair)) && !shareGroup)) {
      throw new HttpError('资料不可查看', 404)
    }
  }
  const peer = await User.findById(peerId).select('nickname avatar status roleIds').lean()
  if (!await peerCanUse(peer)) throw new HttpError('资料不可查看', 404)
  const bio = (await Profiles.findById(peerId).select('bio').lean())?.bio || ''
  const pending = pair?.requestStatus === 'pending'
  const friendStatus = self ? 'self' : (pair && canSend(pair)) ? 'friend' : pending
    ? String(pair.requestedBy) === String(userId) ? 'outgoing' : 'incoming' : 'available'
  return {
    id: peerId, nickname: peer.nickname || '桌宠好友', avatar: peer.avatar || '', bio, friendStatus,
    ...(friendStatus === 'friend' ? { conversationId: pair.conversationId } : {}),
    ...(pending && pair.requestId ? { requestId: String(pair.requestId) } : {}),
  }
}

async function requestPeer(userId, peerId) {
  await legacyPair(userId)
  const members = [userId, peerId]
  await initialize(members)
  const pair = await mutate({ _id: pairId(members) }, (current) => {
    if (blocked(current)) throw new HttpError('暂时不能添加这个好友', 409)
    if (current.active) return null
    if (current.requestStatus === 'pending') {
      if (String(current.requestedBy) === String(userId)) return null
      throw new HttpError('对方已发来申请，请先处理', 409)
    }
    return { requestId: new Types.ObjectId(), requestedBy: userId, requestStatus: 'pending' }
  })
  return { id: pair.requestId ? String(pair.requestId) : null, status: pair.active ? 'accepted' : pair.requestStatus }
}

async function respond(userId, id, action) {
  if (!requestFormat.test(id) || !['accept', 'reject'].includes(action)) throw new HttpError('好友请求参数无效', 400)
  const filter = { requestId: id, memberIds: userId, requestedBy: { $ne: userId } }
  if (action === 'accept') {
    const current = await Friendship.findOne(filter).lean()
    if (!current) throw new HttpError('好友请求不存在', 404)
    const peer = await User.findById(otherMember(current, userId)).select('status roleIds').lean()
    await assertProductAccess(peer)
  }
  const status = action === 'accept' ? 'accepted' : 'rejected'
  const pair = await mutate(filter, (current) => {
    if (current.requestStatus === status) return null
    if (current.requestStatus !== 'pending' || blocked(current)) throw new HttpError('好友请求已失效', 409)
    return { requestStatus: status, ...(action === 'accept' ? { active: true, everAccepted: true } : {}) }
  })
  return { peerId: otherMember(pair, userId), id: String(pair.requestId), status, ...(pair.everAccepted ? { conversationId: pair.conversationId } : {}) }
}

async function changeFriendship(userId, id, action) {
  if (!/^[a-f0-9]{24}:[a-f0-9]{24}$/i.test(id)) throw new HttpError('好友标识无效', 400)
  const pair = await mutate({ _id: id, memberIds: userId }, (current) => {
    const blockedBy = current.blockedBy.map(String)
    if (action === 'unblock') return blockedBy.includes(String(userId)) ? { blockedBy: blockedBy.filter((entry) => entry !== String(userId)) } : null
    if (!current.everAccepted) throw new HttpError('好友关系不存在', 404)
    const cancel = current.requestStatus === 'pending' ? { requestStatus: 'cancelled' } : {}
    if (action === 'remove') return { active: false, ...cancel }
    return { active: false, blockedBy: [...new Set([...blockedBy, String(userId)])], ...cancel }
  })
  const peer = await User.findById(otherMember(pair, userId)).select('username nickname avatar status roleIds').lean()
  return friendshipView(pair, userId, peer, canSend(pair) && await peerCanUse(peer))
}

module.exports = { canSend, changeFriendship, getConversation, legacyPair, list, listPairs, lookup, otherMember, publicUser, request, requestPeer, profile, respond }
