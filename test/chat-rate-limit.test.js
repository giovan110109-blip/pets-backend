const assert = require('node:assert/strict')
const test = require('node:test')
const buckets = require('../src/models/petChatRateBucket')
const { reserve, reserveGroupInvite } = require('../src/services/petChatRateLimit')

test('chat allows twelve text messages per account every ten seconds and allows three quick interactions per recipient every five seconds', async (t) => {
  let attempts = []
  t.mock.method(buckets, 'findOneAndUpdate', (filter, stages) => {
    attempts.push({ filter, stages })
    return { lean: async () => ({ retryAfterSeconds: 0 }) }
  })
  const seed = { senderId: 'owner', recipientId: 'friend', conversationId: 'private', clientId: 'same' }
  await reserve({ ...seed, kind: 'text' })
  await reserve({ ...seed, recipientId: undefined, conversationId: 'group', kind: 'text' })
  await reserve({ ...seed, kind: 'heart' })
  await reserve({ ...seed, kind: 'knock' })
  await reserve({ ...seed, kind: 'reminder' })
  await reserveGroupInvite('owner', 'invite')
  assert.deepEqual(attempts.map(({filter}) => filter._id),
    ['text:owner', 'text:owner', 'quick:owner:friend', 'quick:owner:friend', 'quick:owner:friend', 'group-invite:owner'])
  assert.deepEqual(attempts.map(({stages}) => stages[1].$set.full.$gte[1]), [12, 12, 3, 3, 3, 8])
  assert.deepEqual(attempts.map(({stages}) => stages[0].$set.entries.$filter.cond.$gt[1].$subtract[1]),
    [10000, 10000, 5000, 5000, 5000, 60000])
})

test('sending too fast keeps the actual retry duration and rate limit scope', async (t) => {
  t.mock.method(buckets, 'findOneAndUpdate', () => ({ lean: async () => ({ retryAfterSeconds: 3 }) }))
  await assert.rejects(reserve({ senderId: 'owner', conversationId: 'private', clientId: 'x', kind: 'text' }),
    { message: '发送太频繁，请 3 秒后再试', details: { code: 'PET_CHAT_RATE_LIMIT', retryAfterSeconds: 3, scope: 'text' } })
})
