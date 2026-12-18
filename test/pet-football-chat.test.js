'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const model = require('../src/models/petChatMessage')
const user = require('../src/models/user')
const auth = require('../src/services/petAccountService')
const friends = require('../src/services/petFriendService')
const limit = require('../src/services/petChatRateLimit')
const push = require('../src/services/petChatPushService')

// Exercise the registered handler with an in-memory equivalent of Mongo's unique-key upsert.
test('football uses ordinary private delivery and atomically allows one reply per turn', async (t) => {
  const lean = (value) => ({ lean: async () => value })
  const rows = []
  const keyMatch = (row, filter) => Object.keys(filter).every(key => (filter[key]?.$gt ? row[key] > filter[key].$gt : row[key] === filter[key]))
  const find = (filter) => rows.find(row => keyMatch(row, filter))
  t.mock.method(model, 'findOne', (filter) => lean(find(filter)))
  t.mock.method(model, 'exists', async filter => Boolean(find(filter)))
  t.mock.method(model, 'findOneAndUpdate', (identity, update) => {
    const existing = find(identity)
    if (existing) return lean(existing)
    const row = { ...update.$setOnInsert, _id: (rows.length + 1).toString(16).padStart(24, '0') }
    rows.push(row)
    return lean(row)
  })
  t.mock.method(user, 'findById', () => ({ select: () => lean({ status: 'active' }) }))
  t.mock.method(auth, 'assertProductAccess', async () => {})
  t.mock.method(friends, 'canSend', () => true)
  t.mock.method(friends, 'getConversation', async () => ({}))
  t.mock.method(friends, 'otherMember', (rel, current) => rel.memberIds.find(id => id !== current))
  t.mock.method(limit, 'reserve', async () => {})
  const notify = t.mock.method(push, 'publish', async () => {})
  const router = require('../src/routes/modules/petChat')
  const route = router.stack.find(row => row.path === '/api/pets/chat/messages' && row.methods.includes('POST'))
  const send = route.stack.at(-1)
  async function request(sender, options = {}, thread = 'friends') {
    const ctx = { request: { body: { kind: 'football', clientId: randomUUID(), conversationId: thread, ...options } },
      state: { chat: { thread, sender, surface: 'pet', user: { _id: sender === 'admin' ? 'a' : 'b' }, relationship: { memberIds: ['a','b'] } } } }
    await send(ctx)
    return ctx.body.data
  }
  const pass = await request('admin')
  assert.equal(pass.interaction, 'football')
  assert.equal(pass.kind, 'text')
  assert.equal(notify.mock.calls[0].arguments[1], 'direct')
  await assert.rejects(request('admin', { footballReplyTo: pass.id }), { status: 404 })
  await assert.rejects(request('pet', { footballReplyTo: pass.id }, 'other'), { status: 404 })
  const input = { footballReplyTo: pass.id, clientId: randomUUID() }
  const [reply, retry] = await Promise.all([request('pet', input), request('pet', input)])
  assert.equal(reply.id, retry.id)
  assert.equal(reply.footballReplyTo, pass.id)
  assert.equal(reply.text, '把球踢回来了')
  await assert.rejects(request('pet', { footballReplyTo: pass.id }), { status: 409 })
  assert.equal(rows.length, 2)
  const older=await request('admin')
  const newest=await request('admin')
  await assert.rejects(request('pet',{footballReplyTo:older.id}),{status:409})
  assert.equal((await request('pet',{footballReplyTo:newest.id})).footballReplyTo,newest.id)
})
