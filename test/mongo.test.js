const assert = require('node:assert/strict')
const test = require('node:test')
const { randomUUID } = require('node:crypto')
const { mkdtemp, rm, writeFile } = require('node:fs/promises')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const mongoose = require('mongoose')
const sharp = require('sharp')
const { start } = require('../src/index')

test('real Mongo: existing collection, read-only user, persistent asset file and no index creation', { skip: !process.env.PET_TEST_MONGO_PORT }, async (t) => {
  const port = process.env.PET_TEST_MONGO_PORT
  const rootPassword = process.env.PET_TEST_MONGO_PASSWORD
  assert.match(port, /^\d{1,5}$/)
  assert.match(rootPassword, /^[a-f0-9]{24,64}$/)
  const dbName = 'pets_catalog_test_' + randomUUID().replaceAll('-', '')
  const admin = await mongoose.createConnection('mongodb://fixtureAdmin:' + rootPassword + '@127.0.0.1:' + port + '/' + dbName + '?authSource=admin', { serverSelectionTimeoutMS: 3000 }).asPromise()
  t.after(() => admin.close())
  const dir = await mkdtemp(join(tmpdir(), 'pets-real-mongo-fixture-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const id = new mongoose.Types.ObjectId()
  const filename = 'pet-community-' + id + '-0.webp'
  await writeFile(join(dir, filename), await sharp({ create: { width: 12, height: 10, channels: 4, background: { r: 0, g: 100, b: 0, alpha: 0.6 } } }).webp().toBuffer())
  const records = admin.db.collection('petpublicassets')
  await records.insertMany([
    { _id: id, kind: 'role', roleId: 'real-mongo-fixture', name: 'Mongo 测试角色', frameWidth: 12, frameHeight: 10, deleting: false, importedBy: new mongoose.Types.ObjectId(), files: [{ name: 'sheet.webp', filename, bytes: 20, sha256: 'fixture' }], manifest: { motions: { idle: { sheet: 'sheet.webp', row: 0, frames: [0] } } } },
    { kind: 'role', roleId: 'hidden', deleting: true },
  ])
  const indexes = await records.indexes()
  const password = randomUUID().replaceAll('-', '')
  await admin.db.command({ createUser: 'fixtureReader', pwd: password, roles: [{ role: 'read', db: dbName }] })
  const { server, db } = await start({ PORT: '0', HOST: '127.0.0.1',
    PETS_MONGO_URI: 'mongodb://fixtureReader:' + password + '@127.0.0.1:' + port + '/' + dbName, PETS_FILES_DIR: dir })
  t.after(async () => {
    await new Promise(resolve => server.close(resolve))
    await db.disconnect()
  })
  const call = (path) => fetch('http://127.0.0.1:' + server.address().port + path)
  assert.equal((await call('/readyz')).status, 200)
  assert.deepEqual((await (await call('/api/pets/assets?kind=role')).json()).data.items.map(a => a.id), [String(id)])
  const detail = (await (await call('/api/pets/assets/' + id)).json()).data
  assert.equal(detail.importedBy, undefined)
  assert.equal(detail.files[0].path, '/uploads/files/' + filename)
  assert.equal((await call('/api/pets/assets/' + id + '/thumbnail')).status, 200)
  await assert.rejects(db.connection.db.collection('petpublicassets').insertOne({ kind: 'action' }), { code: 13 })
  assert.equal(await records.countDocuments(), 2)
  assert.deepEqual(await records.indexes(), indexes)
})
