const Lease = require('../models/petPresenceLease')
const Friendship = require('../models/petFriendship')
const Relationship = require('../models/petRelationship')
const groups = require('./petGroupService')
const push = require('./petChatPushService')
const { HttpError } = require('../utils/response')

const TTL_MS = 70_000
const ACCOUNT_ID = /^[a-f0-9]{24}$/i
const QUERY_LIMIT = { maxTimeMS: 1500 }

// 一条已鉴权的桌面连接一份租约。关掉一台机器不会清空同账号的其他在线设备。
async function attach(leaseId, userId) {
  await Lease.updateOne({ _id: leaseId }, { $set: { userId, expiresAt: new Date(Date.now() + TTL_MS) } },
    { upsert: true, ...QUERY_LIMIT })
}
async function refresh(leaseIds) {
  // 只续存在的记录；异步续租不能复活已关闭连接刚清理掉的记录。
  const result = await Lease.updateMany({ _id: { $in: leaseIds } }, { $set: { expiresAt: new Date(Date.now() + TTL_MS) } }, QUERY_LIMIT)
  return result.matchedCount
}
async function detach(leaseId) {
  await Lease.deleteOne({ _id: leaseId }, QUERY_LIMIT)
}

async function query(userId, { userIds, conversationId } = {}) {
  if (!Array.isArray(userIds) || userIds.length > 50 || userIds.some((id) => typeof id !== 'string' || !ACCOUNT_ID.test(id))) {
    throw new HttpError('在线状态查询成员无效', 400)
  }
  if (conversationId !== undefined && (!groups.isGroupId(conversationId) ||
      !/^[a-f0-9]{24}$/.test(conversationId.slice(groups.PREFIX.length)))) throw new HttpError('群聊标识无效', 400)
  const self = String(userId)
  const requested = [...new Set(userIds.map((id) => id.toLowerCase()))].filter((id) => id !== self)
  if (!push.isEnabled() || !requested.length) return { knownIds: [], onlineIds: [] }
  const group = conversationId === undefined ? null : await groups.groupFor(userId, conversationId.slice(groups.PREFIX.length))
  const pairId = (id) => [self, id].sort().join(':')
  const pairs = await Friendship.find({ _id: { $in: requested.map(pairId) } }).select('active blockedBy').lean()
  const byId = new Map(pairs.map((row) => [row._id, row]))
  // 旧会话关系尚未迁移成好友记录时也可查询，但频繁读取在线状态不触发迁移写入。
  const legacy = !group && requested.some((id) => !byId.has(pairId(id)))
    ? await Relationship.findOne({ memberIds: userId, active: true }).sort({ createdAt: 1, _id: 1 }).select('memberIds').lean()
    : null
  const legacyPeer = legacy?.memberIds.map(String).find((id) => id !== self)
  const groupMembers = new Set(group?.members.map((member) => String(member.userId)) ?? [])
  const knownIds = requested.filter((id) => {
    const pair = byId.get(pairId(id))
    if (pair?.blockedBy?.length) return false
    return group ? groupMembers.has(id) : pair ? pair.active === true : legacyPeer === id
  })
  if (!knownIds.length) return { knownIds, onlineIds: [] }
  // Mongo TTL 清理异步执行；查询也检查超时，不被残留记录误报为在线。
  const online = await Lease.distinct('userId', { userId: { $in: knownIds }, expiresAt: { $gt: new Date() } }).maxTimeMS(1500)
  const onlineSet = new Set(online.map(String))
  return { knownIds, onlineIds: knownIds.filter((id) => onlineSet.has(id)) }
}

module.exports = { attach, refresh, detach, query }
