const Buckets = require('../models/petChatRateBucket')
const { HttpError } = require('../utils/response')

const RATE_LIMIT_CODE = 'PET_CHAT_RATE_LIMIT'

async function reserve({ senderId, recipientId, conversationId, clientId, kind }) {
  const isText = kind === 'text'
  const scope = isText ? 'text' : 'quick'
  const windowMs = isText ? 10_000 : 5_000
  const limit = isText ? 12 : 1
  const bucketId = isText ? 'text:' + senderId : 'quick:' + senderId + ':' + recipientId
  return reserveBucket({ scope, windowMs, limit, bucketId, keyValue: JSON.stringify([conversationId, clientId]) })
}

function reserveGroupInvite(userId, keyValue) {
  return reserveBucket({ scope: 'group-invitation', windowMs: 60_000, limit: 8, bucketId: 'group-invite:' + userId, keyValue })
}

async function reserveBucket({ scope, windowMs, limit, bucketId, keyValue }) {
  const key = { $literal: keyValue }
  // MongoDB primary time and an atomic per-bucket update coordinate all client sessions and worker processes.
  const stages = [
    { $set: { entries: { $filter: {
      input: { $ifNull: ['$entries', []] }, as: 'entry',
      cond: { $gt: ['$$entry.at', { $subtract: ['$$NOW', windowMs] }] },
    } } } },
    { $set: {
      duplicate: { $in: [key, '$entries.key'] },
      full: { $gte: [{ $size: '$entries' }, limit] },
    } },
    { $set: {
      retryAfterSeconds: { $cond: [
        { $and: ['$full', { $not: ['$duplicate'] }] },
        { $max: [1, { $ceil: { $divide: [
          { $subtract: [{ $add: [{ $min: '$entries.at' }, windowMs] }, '$$NOW'] }, 1000,
        ] } }] },
        0,
      ] },
      entries: { $cond: [
        { $or: ['$duplicate', '$full'] }, '$entries',
        { $concatArrays: ['$entries', [{ key, at: '$$NOW' }]] },
      ] },
    } },
    { $set: { expiresAt: { $add: [{ $max: '$entries.at' }, windowMs] } } },
    { $unset: ['duplicate', 'full'] },
  ]
  let result
  try {
    result = await Buckets.findOneAndUpdate({ _id: bucketId }, stages, { new: true, upsert: true }).lean()
  } catch (error) {
    if (error.code !== 11000) throw error
    // Two first writes can race to insert the same bucket; retry as an update.
    result = await Buckets.findOneAndUpdate({ _id: bucketId }, stages, { new: true }).lean()
    if (!result) result = await Buckets.findOneAndUpdate({ _id: bucketId }, stages, { new: true, upsert: true }).lean()
  }
  if (result.retryAfterSeconds > 0) {
    throw new HttpError(`发送太频繁，请 ${result.retryAfterSeconds} 秒后再试`, 429, {
      code: RATE_LIMIT_CODE, retryAfterSeconds: result.retryAfterSeconds, scope,
    })
  }
}

module.exports = { reserve, reserveGroupInvite, RATE_LIMIT_CODE }
