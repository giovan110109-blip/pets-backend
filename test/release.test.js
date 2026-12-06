'use strict'
const assert = require('node:assert/strict')
const test = require('node:test')
const { createHash, createHmac } = require('node:crypto')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { Readable } = require('node:stream')
const Koa = require('koa')
const koaBody = require('koa-body')
const { makePetReleaseService, FEED } = require('../src/services/petReleaseService')
const { makePetReleaseRouter } = require('../src/routes/modules/petReleases')
const { makePetQiniuStorage } = require('../src/services/petQiniuStorage')
const { HttpError } = require('../src/utils/response')

const artifact = Buffer.alloc(70)
artifact.write('MZ')
artifact.writeUInt32LE(64, 60)
artifact.write('PE\0\0', 64)
const sha512 = createHash('sha512').update(artifact).digest('base64')
const version = '0.2.4'
const name = 'Pets-Setup-' + version + '-x64.exe'
const env = { PET_RELEASE_QINIU_ACCESS_KEY: 'fake-limited-test-key', PET_RELEASE_QINIU_SECRET_KEY: 'fake-test-secret' }
const signedAt = 1796283000000
const matchDigest = (value) => createHmac('sha1', env.PET_RELEASE_QINIU_SECRET_KEY).update(value).digest('base64').replace(/\+/g, '-').replace(/\//g, '_')

test('Qiniu upload is immutable, private and read-back verified before becoming available', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pets-qiniu-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const file = { path: path.join(root, 'exe'), size: artifact.length, sha512, name }
  await fs.writeFile(file.path, artifact)
  const calls = []
  let tampered = false
  let publicObject = false
  const cloud = makePetQiniuStorage({ env, now: () => signedAt, fetcher: async (url, options) => {
    calls.push(url)
    assert.equal(options.redirect, 'error')
    if (url === 'https://up-z1.qiniup.com') {
      const chunks = []
      for await (const part of options.body) chunks.push(part)
      const raw = Buffer.concat(chunks)
      assert.equal(raw.length, +options.headers['Content-Length'])
      assert.ok(raw.includes(artifact))
      const [, token] = /name="token"\r\n\r\n([^\r\n]+)/.exec(raw.toString())
      const [key, sig, policy] = token.split(':')
      assert.equal(key, env.PET_RELEASE_QINIU_ACCESS_KEY)
      assert.equal(sig, matchDigest(policy))
      const data = JSON.parse(Buffer.from(policy, 'base64url'))
      assert.equal(data.insertOnly, 1)
      assert.ok(data.scope.startsWith('giovan-pets-updates:pets/windows/x64/'))
      assert.ok(data.scope.endsWith('/' + name))
      assert.equal(data.fsizeLimit, artifact.length)
      return new Response(null, { status: 200 })
    }
    if (!url.includes('&token=')) return new Response(null, { status: publicObject ? 206 : 401 })
    const signedPart = url.split('&token=')[0]
    assert.ok(url.endsWith(':' + matchDigest(signedPart)))
    return new Response(tampered ? Buffer.alloc(artifact.length, 1) : artifact)
  } })
  assert.equal(makePetQiniuStorage({ env: {} }), null)
  await cloud.mirror(file)
  assert.equal(calls.length, 3)
  assert.match(cloud.signedUrl(file, signedAt + 15_000), /\?e=1796283015&token=/)
  tampered = true
  await assert.rejects(() => cloud.mirror(file), /完整性校验失败/)
  publicObject = true
  await assert.rejects(() => cloud.mirror(file), /私有访问验证失败/)
})

test('legacy and opted-in authenticated feeds coexist; only verified published installers get a cloud URL', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pets-qiniu-router-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const local = makePetReleaseService(root, null)
  await local.create(version, 'fixture')
  const manifest = Buffer.from(JSON.stringify({ version, path: name, sha512, files: [{ url: name, size: artifact.length, sha512 }] }))
  for (const [kind, filename, bytes] of [['installer', name, artifact], ['manifest', 'latest.yml', manifest], ['blockmap', name + '.blockmap', Buffer.from('map')]]) {
    await local.upload({ version, kind, name: filename, length: bytes.length, request: Readable.from([bytes]) })
  }
  const published = await local.publish(version, 'fixture')
  let mirrored = 0
  const signed = 'https://pets-updates.giovan.cn/fixture.exe?e=2000000000&token=fixture'
  const cloud = { mirror: async file => { assert.equal(file.sha512, sha512); mirrored++ }, signedUrl: () => signed }
  const service = makePetReleaseService(root, cloud)
  const router = makePetReleaseRouter(service, async (auth) => { if (auth !== 'Bearer fixture') throw new HttpError('Unauthorized', 401) })
  const app = new Koa()
  app.use(koaBody()).use(router.routes()).use(router.allowedMethods())
  const listener = app.listen(0, '127.0.0.1')
  t.after(() => new Promise(resolve => { listener.close(resolve); listener.closeAllConnections() }))
  await new Promise(resolve => listener.once('listening', resolve))
  const endpoint = 'http://127.0.0.1:' + listener.address().port + FEED
  const headers = { Authorization: 'Bearer fixture', 'X-Pets-Download': 'qiniu' }
  const target = endpoint + '/' + name
  assert.equal((await fetch(target, { method: 'HEAD', headers })).headers.get('X-Pets-Download-Url'), null)
  await assert.rejects(() => service.mirrorCurrent('0.2.3'), /当前已发布版本已变化/)
  await service.mirrorCurrent(version)
  assert.equal(mirrored, 1)
  assert.equal((await service.list())[0].publishedAt, published.publishedAt)
  assert.equal((await fetch(target, { method: 'HEAD', headers })).headers.get('X-Pets-Download-Url'), signed)
  const legacy = await fetch(target, { headers: { Authorization: 'Bearer fixture', Range: 'bytes=0-1' } })
  assert.equal(legacy.status, 206)
  assert.equal(await legacy.text(), 'MZ')
  const anonymous = await fetch(target, { method: 'HEAD', headers: { 'X-Pets-Download': 'qiniu' } })
  assert.equal(anonymous.status, 401)
  assert.equal(anonymous.headers.get('X-Pets-Download-Url'), null)
  const { token } = await service.createInstallLink()
  const redeemed = await fetch(endpoint + '/install', { method: 'POST', body: new URLSearchParams({ token }), redirect: 'manual' })
  assert.equal(redeemed.status, 303)
  assert.equal(redeemed.headers.get('Location'), signed)
  assert.match((await fetch(endpoint + '/latest.yml', { headers })).headers.get('Content-Type'), /yaml/)
})

test('Mac DMG is private and uses an independent version, installer, invite and rollback', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pets-mac-router-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const { MAC_FEED, isPetInstallPost } = require('../src/services/petReleaseService')
  const mac = makePetReleaseService(root, null, 'macos')
  const windows = makePetReleaseService(root, null)
  const filename = (v) => 'Pets-Setup-' + v + '-arm64.dmg'
  const dmg = Buffer.alloc(520)
  dmg.write('koly', 8)
  dmg.writeUInt32BE(4, 12)
  dmg.writeUInt32BE(512, 16)
  const upload = (v, bytes) => mac.upload({
    version: v, kind: 'installer', name: filename(v), length: bytes.length, request: Readable.from([bytes]),
  })
  await windows.create(version)
  await mac.create(version)
  await assert.rejects(() => upload(version, artifact), /不是有效的 macOS DMG/)
  await upload(version, dmg)
  await assert.rejects(() => mac.getFeedFile('latest.yml'), e => e.status === 404)
  await mac.publish(version, 'fixture')
  const next = '0.2.5'
  await mac.create(next)
  await upload(next, dmg)
  await mac.publish(next, 'fixture')
  const { path: landing, token } = await mac.createInstallLink()
  assert.equal(landing, MAC_FEED + '/install')
  assert.equal(isPetInstallPost({ method: 'POST', path: landing }), true)
  await assert.rejects(() => windows.redeemInstallLink(token), e => e.status === 403)
  assert.equal((await windows.list())[0].status, 'draft')
  const router = makePetReleaseRouter(windows, async (auth) => {
    if (auth !== 'Bearer fixture') throw new HttpError('Unauthorized', 401)
  }, mac)
  const app = new Koa()
  app.use(koaBody()).use(router.routes()).use(router.allowedMethods())
  const listener = app.listen(0, '127.0.0.1')
  t.after(() => new Promise(resolve => { listener.close(resolve); listener.closeAllConnections() }))
  await new Promise(resolve => listener.once('listening', resolve))
  const base = 'http://127.0.0.1:' + listener.address().port
  const headers = { Authorization: 'Bearer fixture' }
  assert.equal((await fetch(base + MAC_FEED + '/latest.yml')).status, 401)
  assert.match(await (await fetch(base + landing)).text(), /下载 macOS 安装包/)
  const response = await fetch(base + landing, { method: 'POST', body: new URLSearchParams({ token }) })
  assert.equal(response.status, 200)
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), dmg)
  const newest = await (await fetch(base + MAC_FEED + '/latest.yml', { headers })).text()
  assert.match(newest, /version: 0\.2\.5/)
  await mac.rollback(version)
  const restored = await (await fetch(base + MAC_FEED + '/latest.yml', { headers })).text()
  assert.match(restored, /version: 0\.2\.4/)
  await assert.rejects(() => mac.redeemInstallLink(token), e => e.status === 403)
  assert.equal((await fetch(base + MAC_FEED + '/' + filename(next), { headers })).status, 404)
  assert.equal((await windows.list())[0].status, 'draft')
})
