const test = require('node:test')
const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const { runInNewContext } = require('node:vm')
const { HttpError, Response } = require('../src/utils/response')

test('public uploads have no hourly quota, but still enforce size and concurrency', async () => {
  let publish = async () => ({ id: 'fixture' })
  const MAX_PACKAGE = 16 * 1024 * 1024
  const dependencies = {
    'koa-body': () => async (ctx) => {
      ctx.request = { body: { metadata: '{"kind":"action"}' },
        files: { file: { originalFilename: 'sheet.webp', filepath: '/fixture' } } }
    },
    'node:fs/promises': { mkdtemp: async () => '/fixture', rm: async () => {},
      stat: async () => ({ isFile: () => true, size: 16 }), readFile: async () => Buffer.alloc(16) },
    '../utils/response': { HttpError, Response },
    '../services/petAccountService': { getSessionUser: async (id) => ({ _id: id }) },
    '../services/petPublicAssetService': { MAX_PACKAGE, MAX_FILE: 8 * 1024 * 1024, publish: (...args) => publish(...args) },
  }
  const mod = { exports: {} }
  runInNewContext(readFileSync(require.resolve('../src/controllers/petPublicAssetController'), 'utf8'),
    { module: mod, require: (name) => Object.hasOwn(dependencies, name) ? dependencies[name] : require(name) })
  const { uploadPublicAsset } = mod.exports
  const context = (owner, bytes = 1024) => ({
    is: () => true, set: () => {}, get: (key) => key === 'Authorization' ? owner : String(bytes),
  })
  for (let i = 0; i < 25; i++) {
    const ctx = context('same-owner')
    await uploadPublicAsset(ctx)
    assert.equal(ctx.status, 201)
  }
  await assert.rejects(uploadPublicAsset(context('same-owner', MAX_PACKAGE + 128 * 1024 + 1)), { status: 413 })

  const started = []
  const unblock = []
  publish = (_metadata, _parts, owner) => new Promise((resolve) => {
    started.push(owner)
    unblock.push(() => resolve({ id: 'fixture' }))
  })
  const a = uploadPublicAsset(context('a'))
  const b = uploadPublicAsset(context('b'))
  try {
    await new Promise(setImmediate)
    assert.deepEqual(started.sort(), ['a', 'b'])
    await assert.rejects(uploadPublicAsset(context('a')), { status: 429 })
    await assert.rejects(uploadPublicAsset(context('c')), { status: 429 })
  } finally {
    unblock.forEach((done) => done())
    await Promise.all([a, b])
  }
  publish = async () => ({ id: 'fixture' })
  const resumed = context('a')
  await uploadPublicAsset(resumed)
  assert.equal(resumed.status, 201)
})
