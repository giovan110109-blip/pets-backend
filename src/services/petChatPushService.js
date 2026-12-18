const { EventEmitter } = require('node:events')
const State = require('../models/petChatPushState')

const BUS_TYPE = 'pets-chat-changed-v1'
const ACCOUNT_ID = /^[a-f0-9]{24}$/
const RING_SIZE = 256
const PAGE_SIZE = 30
const bus = new EventEmitter()
const isEnabled = () => process.env.PET_CHAT_PUSH_ENABLED !== '0'
const validIds = (ids) => Array.isArray(ids) && ids.length > 0 && ids.length <= 20 &&
  ids.every((id) => typeof id === 'string' && ACCOUNT_ID.test(id))

function local(ids) { bus.emit('changed', ids) }

function listen(fn) {
  bus.on('changed', fn)
  const inbound = (message) => {
    if (message?.type === BUS_TYPE && validIds(message.ids)) local(message.ids)
  }
  process.on('message', inbound)
  return () => { bus.off('changed', fn); process.off('message', inbound) }
}

// 在成功写入聊天记录后记录每个账号的增量位置。共享 Mongo 记录补掉
// 跨进程通知丢失；广播只做低延迟唤醒，不能充当消息存储。
async function publish(recipients, kind, id) {
  if (!isEnabled()) return
  const ids = [...new Set(recipients.map(String))]
  if (!validIds(ids)) return
  const ref = String(id)
  if (!['direct', 'group', 'receipt', 'dirty', 'directory', 'social', 'recallDirect', 'recallGroup'].includes(kind) || !/^[a-f0-9]{24}$/.test(ref)) return
  const save = async (account) => {
    const events = { $ifNull: ['$events', []] }
    const prior = { $ifNull: ['$revision', 0] }
    const next = { $add: [prior, 1] }
    // 发送重试可重复到达；因此按消息及变更类型合并。同一消息的新增与回执是两条不同事件。
    const duplicate = ['dirty', 'directory', 'social'].includes(kind) ? false : { $anyElementTrue: { $map: { input: events, as: 'e',
      in: { $and: [{ $eq: ['$$e.kind', kind] }, { $eq: ['$$e.ref', ref] }] } } } }
    const pipeline = [{ $set: {
      revision: { $cond: [duplicate, prior, next] },
      events: { $cond: [duplicate, events,
        { $slice: [{ $concatArrays: [events, [{ seq: next, kind, ref }]] }, -RING_SIZE] }] },
    } }]
    try { await State.updateOne({ _id: account }, pipeline, { upsert: true, maxTimeMS: 1500 }) }
    catch (error) {
      if (error.code !== 11000) throw error
      await State.updateOne({ _id: account }, pipeline, { maxTimeMS: 1500 })
    }
  }
  // 新通知逻辑不改变发送是否成功；即使写游出错，仍唤醒旧的 HTTPS 对账。
  const results = await Promise.allSettled(ids.map(save))
  if (results.some((item) => item.status === 'rejected')) console.warn('[pets-chat-push] unable to persist an event; reconciliation remains active')
  local(ids)
  if (process.connected && typeof process.send === 'function') {
    try { process.send({ type: BUS_TYPE, ids }, () => {}) } catch { /* 心跳对账会补查位置。 */ }
  }
}

async function page(userId, after) {
  const row = await State.findById(String(userId)).lean()
  const latest = row?.revision ?? 0
  if (after === undefined) return { cursor: latest, reset: true, events: [], more: false }
  const events = row?.events ?? []
  const reset = after > latest || Boolean(events.length && after < events[0].seq - 1)
  if (reset) return { cursor: latest, reset, events: [], more: false }
  const slice = events.filter((item) => item.seq > after).slice(0, PAGE_SIZE)
  const cursor = slice.at(-1)?.seq ?? latest
  return { cursor, reset, events: slice, more: cursor < latest }
}

async function revisions(ids) {
  const rows = await State.find({ _id: { $in: ids } }).select('revision').lean()
  return new Map(rows.map((row) => [row._id, row.revision]))
}

module.exports = { BUS_TYPE, validIds, isEnabled, listen, publish, page, revisions }
