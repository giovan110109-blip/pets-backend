const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const test = require('node:test')
const { once } = require('node:events')
const { mkdtemp, writeFile, rm, symlink } = require('node:fs/promises')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const sharp = require('sharp')
const { createApp } = require('../src/app')
const { makeAssetReader } = require('../src/services/petPublicAssetReader')

test('public catalog preserves role/action pagination, detail privacy, thumbnail and read-only boundaries', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pets-catalog-fixture-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const id = 'a'.repeat(24)
  const actionId = 'b'.repeat(24)
  const deleted = 'd'.repeat(24)
  const filename = 'pet-community-' + id + '-0.webp'
  const fixture = await sharp({ create: { width: 16, height: 16, channels: 4, background: { r: 200, g: 100, b: 0, alpha: 0.5 } } }).webp().toBuffer()
  await writeFile(join(dir, filename), fixture)
  const role = { _id: id, kind: 'role', name: '测试角色', roleId: 'test-role', deleting: false, frameWidth: 16, frameHeight: 16,
    importedBy: 'should-not-leak', source: 'internal-source', digest: 'secret',
    manifest: { motions: { idle: { sheet: 'sheet.webp', row: 0, frames: [0] } } },
    files: [{ name: 'sheet.webp', filename, bytes: fixture.length, sha256: createHash('sha256').update(fixture).digest('hex') }] }
  const rows = [role, { ...role, _id: actionId, kind: 'action' }, { ...role, _id: deleted, deleting: true },
    ...Array.from({length: 24}, (_, i) => ({ ...role, _id: (i + 1).toString(16).padStart(24, '0') }))]
  const matches = (filter, row) => Object.entries(filter).every(([k, v]) => (k === '_id' && v?.$lt) ? row._id < v.$lt : v && Object.hasOwn(v,'$ne') ? row[k] !== v.$ne : row[k] === v)
  const model = {
    find(filter) {
      let out = rows.filter((row) => matches(filter, row))
      return { sort() { out.sort((a, b) => b._id.localeCompare(a._id)); return this },
        limit(n) { out = out.slice(0, n); return this },
        select(fields) { assert.equal(fields, '-importedBy -source'); out = out.map(({ importedBy, source, ...r }) => r); return this },
        lean() { return Promise.resolve(out) } }
    },
    findOne(filter) { return { select() { return this }, lean() { return Promise.resolve(rows.find((row) => matches(filter, row))) } } },
  }
  let ready = true
  const reader = makeAssetReader({ model, dir, sharp, publicPath: (f) => '/uploads/files/' + f })
  const app = createApp({ reader, checkReady: async () => { if (!ready) throw Error('offline') } })
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolve => server.close(resolve)))
  const call = (path, init) => fetch('http://127.0.0.1:' + server.address().port + path, init)
  const get = (suffix) => call('/api/pets/assets' + suffix)
  assert.equal((await call('/healthz')).status, 200)
  assert.equal((await call('/readyz')).status, 200)
  ready = false
  assert.equal((await call('/readyz')).status, 503)
  const first = await (await get('?kind=role')).json()
  assert.equal(first.data.items.length, 24)
  assert.equal(first.data.items[0].id, id)
  assert.equal((await (await get('?kind=role&before=' + first.data.next)).json()).data.items.length, 1)
  assert.equal((await (await get('?kind=action')).json()).data.items[0].id, actionId)
  assert.equal((await get('?kind=admin')).status, 400)
  assert.equal((await get('?kind=role&kind=action')).status, 400)
  const detail = (await (await get('/' + id)).json()).data
  assert.equal(detail.files[0].path, '/uploads/files/' + filename)
  assert.match(detail.version,/^[a-f0-9]{64}$/)
  assert.equal(first.data.items[0].version,detail.version)
  assert.equal(first.data.items[0].files,undefined)
  const { assetCacheVersion } = require('../src/services/petAssetCacheVersion')
  const row = rows.find(item=>String(item._id)===id)
  assert.notEqual(assetCacheVersion({...row, files:row.files.map(file=>({...file,sha256:'f'.repeat(64)}))}), detail.version)
  for (const field of ['importedBy', 'source', 'digest', 'deleting']) assert.equal(detail[field], undefined)
  assert.equal((await get('/' + deleted)).status, 404)
  assert.equal((await get('/bad-id')).status, 400)
  const download = await call(detail.files[0].path)
  assert.equal(download.status, 200)
  assert.match(download.headers.get('content-type'), /^image\/webp/)
  assert.deepEqual(Buffer.from(await download.arrayBuffer()), fixture)
  const head = await call(detail.files[0].path, { method:'HEAD' })
  assert.equal(head.status, 200)
  assert.equal(Number(head.headers.get('content-length')), fixture.length)
  const deletedFile = 'pet-community-' + deleted + '-0.webp'
  await writeFile(join(dir, deletedFile), fixture)
  assert.equal((await call('/uploads/files/' + deletedFile)).status, 404)
  const unlisted = 'pet-community-' + id + '-1.webp'
  await writeFile(join(dir, unlisted), fixture)
  assert.equal((await call('/uploads/files/' + unlisted)).status, 404)
  const symlinkFile = 'pet-community-' + id + '-2.webp'
  await symlink(join(dir, filename), join(dir, symlinkFile))
  role.files.push({ name:'other.webp', filename:symlinkFile, bytes:fixture.length })
  assert.equal((await call('/uploads/files/' + symlinkFile)).status, 404)
  assert.equal((await call('/uploads/files/not-a-pet.webp')).status, 404)
  const image = await get('/' + id + '/thumbnail')
  assert.equal(image.status, 200)
  assert.match(image.headers.get('content-type'), /^image\/webp/)
  assert.equal((await sharp(Buffer.from(await image.arrayBuffer())).metadata()).width, 72)
  assert.equal((await get('/' + actionId + '/thumbnail')).status, 404)
  assert.equal((await call('/api/admin/pet-assets')).status, 404)
  assert.equal((await call('/api/pets/auth/session')).status, 404)
  assert.equal((await call('/api/pets/assets/' + id, { method: 'DELETE' })).status, 405)
})
