const Router = require('@koa/router')
const { Types } = require('mongoose')
const User = require('../../models/user')
const Group = require('../../models/petChatGroup')
const Message = require('../../models/petGroupMessage')
const { requireAdminPermission } = require('../../middleware/requirePermission')
const { HttpError, Response } = require('../../utils/response')

const router = new Router({ prefix: '/api/admin/pet-overview' })
const guard = requireAdminPermission('admin.pet-overview.read')
const LIMIT = 24
const MAX_TIME = 3500

function readCursor(ctx) {
  ctx.set('Cache-Control', 'private, no-store')
  ctx.vary('Authorization')
  const before = ctx.query.before
  if (before === undefined) return undefined
  if (typeof before !== 'string' || !/^[a-f0-9]{24}$/i.test(before)) throw new HttpError('分页标识无效', 400)
  return new Types.ObjectId(before)
}

const nextPage = (rows) => rows.length > LIMIT ? { next: String(rows[LIMIT - 1]._id) } : {}

router.get('/groups', guard, async (ctx) => {
  const before = readCursor(ctx)
  const [rows, total] = await Promise.all([
    Group.aggregate([
      { $match: { 'members.0': { $exists: true }, ...(before && { _id: { $lt: before } }) } },
      { $sort: { _id: -1 } }, { $limit: LIMIT + 1 },
      { $project: { name: 1, ownerId: 1, memberCount: { $size: '$members' } } },
      { $lookup: { from: User.collection.name, localField: 'ownerId', foreignField: '_id',
        pipeline: [{ $project: { _id: 0, nickname: 1, username: 1 } }], as: 'owner' } },
      // 按群消息已有的 groupId + seq 索引找最后一条真实消息，仅投影时间。
      { $lookup: { from: Message.collection.name, localField: '_id', foreignField: 'groupId',
        pipeline: [{ $sort: { seq: -1 } }, { $limit: 1 }, { $project: { _id: 0, createdAt: 1 } }], as: 'latest' } },
    ]).option({ maxTimeMS: MAX_TIME }),
    Group.countDocuments({ 'members.0': { $exists: true } }).maxTimeMS(MAX_TIME),
  ])
  const items = rows.slice(0, LIMIT).map((row) => ({
    id: String(row._id), name: row.name, ownerName: row.owner[0]?.nickname || row.owner[0]?.username || null,
    memberCount: row.memberCount, lastActivityAt: row.latest[0]?.createdAt || null,
  }))
  ctx.body = Response.success({ total, items, ...nextPage(rows) })
})

module.exports = router
