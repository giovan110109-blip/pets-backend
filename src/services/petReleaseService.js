const fs = require('node:fs')
const fsp = require('node:fs/promises')
const path = require('node:path')
const { createHash, randomBytes, randomUUID } = require('node:crypto')
const { load, dump, JSON_SCHEMA } = require('js-yaml')
const { HttpError } = require('../utils/response')
const { makePetQiniuStorage } = require('./petQiniuStorage')

const VERSION = /^(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})$/
const FILE_LIMITS = { installer: 250 * 1024 ** 2, blockmap: 10 * 1024 ** 2, manifest: 128 * 1024 }
const ROOT = path.resolve(process.env.PET_RELEASES_DIR || path.join(__dirname, '../../.pet-releases'))
const FEED = '/updates/pets/windows/x64'
const INSTALL_LANDING = FEED + '/install'
const MAC_FEED = '/updates/pets/macos/arm64'
const MAC_INSTALL_LANDING = MAC_FEED + '/install'
const INSTALL_LINK_TTL_MS = 30 * 60 * 1000
const isPetInstallPost = (ctx) => ctx.method === 'POST' && [INSTALL_LANDING, MAC_INSTALL_LANDING].includes(ctx.path)
const RAW_PATH = /^\/api\/admin\/pet-releases\/[^/]+\/files\/(installer|blockmap|manifest)\/?$/
const isPetReleaseUpload = (ctx) => ctx.method === 'PUT' && RAW_PATH.test(ctx.path)
const isPetFeed = (ctx) => ['GET', 'HEAD'].includes(ctx.method) && [FEED, MAC_FEED].some((feed) => ctx.path === feed || ctx.path.startsWith(feed + '/'))

const namesFor = (version) => {
  const installer = 'Pets-Setup-' + version + '-x64.exe'
  return { installer, blockmap: installer + '.blockmap', manifest: 'latest.yml' }
}
const hashInstallToken = (token) => createHash('sha256').update(token).digest('hex')
const fail = (status, message) => { throw new HttpError(message, status) }

function checkVersion(version) {
  if (typeof version !== 'string' || !VERSION.test(version)) fail(400, '版本号必须为 X.Y.Z，例如 0.1.4')
  return version
}

function compareVersions(a, b) {
  const aa = a.split('.').map(Number)
  const bb = b.split('.').map(Number)
  return aa[0] - bb[0] || aa[1] - bb[1] || aa[2] - bb[2]
}

function makePetReleaseService(root = ROOT, cloud = makePetQiniuStorage(), platform = 'windows') {
  const mac = platform === 'macos'
  if (!mac && platform !== 'windows') throw new TypeError('Unsupported Pets release platform')
  if (mac) root = path.join(root, 'macos-arm64')
  const limits = mac ? { installer: FILE_LIMITS.installer } : FILE_LIMITS
  const landing = mac ? MAC_INSTALL_LANDING : INSTALL_LANDING
  const channelNames = (version) => mac
    ? { installer: 'Pets-Setup-' + version + '-arm64.dmg' }
    : namesFor(version)
  const catalogPath = path.join(root, 'catalog.json')
  const lockPath = path.join(root, '.write-lock')
  const artifactPath = (version, kind) => path.join(root, version, channelNames(version)[kind])

  async function readCatalog() {
    try {
      return JSON.parse(await fsp.readFile(catalogPath, 'utf8'))
    } catch (err) {
      if (err.code !== 'ENOENT') throw err
      return { current: null, releases: {} }
    }
  }

  // 同一个持久卷上的多个 Koa worker 共用排他锁；读者只会看到重命名后的完整目录清单。
  async function mutate(fn) {
    await fsp.mkdir(root, { recursive: true, mode: 0o750 })
    try {
      await fsp.mkdir(lockPath, { mode: 0o700 })
    } catch (err) {
      if (err.code === 'EEXIST') fail(409, '另一个发版操作正在进行，请稍后重试')
      throw err
    }
    try {
      return await fn(await readCatalog())
    } finally {
      await fsp.rmdir(lockPath)
    }
  }

  async function writeCatalog(catalog) {
    const temp = path.join(root, '.catalog-' + randomUUID())
    const handle = await fsp.open(temp, 'wx', 0o640)
    try {
      try {
        await handle.writeFile(JSON.stringify(catalog))
        await handle.sync()
      } finally {
        await handle.close()
      }
      await fsp.rename(temp, catalogPath)
    } finally {
      await fsp.rm(temp, { force: true })
    }
  }

  function find(catalog, version) {
    const release = catalog.releases[checkVersion(version)]
    if (!release) fail(404, '未找到该桌宠版本')
    return release
  }

  function view(catalog, release) {
    const { feed, ...record } = release
    return {
      ...record,
      status: release.version === catalog.current ? 'published' : release.publishedAt ? 'superseded' : 'draft',
    }
  }

  function assertDraft(release) {
    if (release.publishedAt) fail(409, '已发布版本不能修改，请创建新版本')
  }

  function installerEntry(release, expiresAt = Infinity) {
    const file = { ...release.files.installer, path: artifactPath(release.version, 'installer') }
    const cloudUrl = cloud && release.qiniuSha512 === file.sha512 ? cloud.signedUrl(file, expiresAt) : null
    return cloudUrl ? { ...file, cloudUrl } : file
  }

  function publishedInstaller(catalog, version, expiresAt) {
    const release = catalog.releases[version]
    if (!release?.publishedAt || !release.files.installer) fail(404, '暂无可下载的已发布桌宠版本')
    return installerEntry(release, expiresAt)
  }

  async function assertInstaller(installer, size) {
    const pe = await fsp.open(installer, 'r')
    try {
      if (mac) {
        const trailer = Buffer.alloc(512)
        if (size <= trailer.length ||
            (await pe.read(trailer, 0, trailer.length, size - trailer.length)).bytesRead !== trailer.length ||
            trailer.toString('ascii', 0, 4) !== 'koly' || trailer.readUInt32BE(4) !== 4 ||
            trailer.readUInt32BE(8) !== 512) fail(422, '安装包不是有效的 macOS DMG 文件')
        return
      }
      const head = Buffer.alloc(64)
      const sig = Buffer.alloc(4)
      const { bytesRead } = await pe.read(head, 0, head.length, 0)
      const offset = head.readUInt32LE(60)
      if (bytesRead !== head.length || head.toString('ascii', 0, 2) !== 'MZ' ||
          offset < 64 || offset > size - 4 ||
          (await pe.read(sig, 0, sig.length, offset)).bytesRead !== sig.length ||
          !sig.equals(Buffer.from([80, 69, 0, 0]))) {
        fail(422, '安装包不是有效的 Windows PE 文件')
      }
    } finally {
      await pe.close()
    }
  }

  async function validateRelease(release) {
    const { version, files, notes } = release
    const names = channelNames(version)
    if (Object.keys(limits).some((kind) => !files[kind])) fail(422, mac ? '请先上传 macOS arm64 安装包' : '请先上传安装包、blockmap 和 latest.yml')
    const sha = files.installer.sha512
    let manifest
    if (!mac) {
      const raw = await fsp.readFile(artifactPath(version, 'manifest'), 'utf8')
      try {
        manifest = load(raw, { schema: JSON_SCHEMA })
      } catch {
        fail(422, 'latest.yml 格式错误')
      }
      const entry = Array.isArray(manifest?.files) && manifest.files.length === 1 ? manifest.files[0] : null
      if (manifest?.version !== version || manifest.path !== names.installer || manifest.sha512 !== sha ||
          entry?.url !== names.installer || entry.sha512 !== sha || entry.size !== files.installer.size) {
        fail(422, 'latest.yml 的版本、文件名、大小或 SHA-512 与安装包不一致')
      }
    }
    // 重新读取安装包校验，避免上传后磁盘上的文件被替换。
    await assertInstaller(artifactPath(version, 'installer'), files.installer.size)
    for (const kind of Object.keys(limits)) {
      const digest = createHash('sha512')
      let size = 0
      for await (const chunk of fs.createReadStream(artifactPath(version, kind))) {
        digest.update(chunk)
        size += chunk.length
      }
      if (size !== files[kind].size || digest.digest('base64') !== files[kind].sha512) {
        fail(422, names[kind] + ' 在上传后发生了变化，请在草稿中重新上传')
      }
    }
    // 用校验后的同源文件名生成标准清单，不将上传清单里的额外 URL 或灰度字段发布出去。
    return dump({
      version,
      files: [{ url: names.installer, sha512: sha, size: files.installer.size }],
      path: names.installer,
      sha512: sha,
      releaseNotes: notes,
      releaseDate: typeof manifest?.releaseDate === 'string' && Number.isFinite(Date.parse(manifest.releaseDate))
        ? new Date(manifest.releaseDate).toISOString() : new Date().toISOString(),
    }, { noRefs: true, lineWidth: -1 })
  }

  return {
    async createInstallLink() {
      return mutate(async (catalog) => {
        const version = catalog.current
        const file = publishedInstaller(catalog, version)
        const now = Date.now()
        const token = randomBytes(32).toString('hex')
        const expiresAt = new Date(now + INSTALL_LINK_TTL_MS).toISOString()
        const active = Object.entries(catalog.installLinks || {}).filter(([, link]) => Date.parse(link.expiresAt) > now)
        if (active.length >= 100) fail(429, '有效下载链接过多，请等待已有链接过期')
        catalog.installLinks = Object.fromEntries(active)
        catalog.installLinks[hashInstallToken(token)] = { version, expiresAt }
        await writeCatalog(catalog)
        return { path: landing, token, version, fileName: file.name, expiresAt }
      })
    },

    async redeemInstallLink(token) {
      if (typeof token !== 'string' || !/^[0-9a-f]{64}$/.test(token)) fail(403, '下载链接无效或已过期，请联系发送者重新生成。')
      const catalog = await readCatalog()
      const link = catalog.installLinks?.[hashInstallToken(token)]
      if (!link || !(Date.parse(link.expiresAt) > Date.now())) fail(403, '下载链接无效或已过期，请联系发送者重新生成。')
      return publishedInstaller(catalog, link.version, Date.parse(link.expiresAt))
    },

    async list() {
      const catalog = await readCatalog()
      return Object.values(catalog.releases).sort((a, b) => compareVersions(b.version, a.version))
        .map((release) => view(catalog, release))
    },

    async create(version, notes = '') {
      checkVersion(version)
      if (typeof notes !== 'string' || notes.length > 4000) fail(400, '更新说明不能超过 4000 字')
      return mutate(async (catalog) => {
        if (catalog.releases[version]) fail(409, '该版本已存在')
        if (Object.values(catalog.releases).some((item) => item.publishedAt && compareVersions(version, item.version) <= 0)) fail(409, '版本必须高于当前发布版本')
        const release = { version, notes: notes.trim(), createdAt: new Date().toISOString(), publishedAt: null, publishedBy: null, files: {} }
        catalog.releases[version] = release
        await writeCatalog(catalog)
        return view(catalog, release)
      })
    },

    async upload({ version, kind, name, length, request }) {
      const release = find(await readCatalog(), version)
      assertDraft(release)
      if (!Object.hasOwn(limits, kind) || name !== channelNames(version)[kind]) fail(400, '上传文件名与版本不匹配')
      const limit = limits[kind]
      if (!Number.isSafeInteger(length) || length < 1) fail(411, '上传必须包含有效的 Content-Length')
      if (length > limit) fail(413, '文件超过大小上限')
      if (release.files[kind]) fail(409, '该文件已存在，请先移除草稿文件')
      const directory = path.join(root, version)
      await fsp.mkdir(directory, { recursive: true, mode: 0o750 })
      const temp = path.join(directory, '.upload-' + randomUUID())
      const handle = await fsp.open(temp, 'wx', 0o640)
      const hash = createHash('sha512')
      let size = 0
      try {
        try {
          for await (const chunk of request.iterator({ destroyOnReturn: false })) {
            size += chunk.length
            if (size > limit || size > length) fail(413, '文件超过大小上限或声明长度')
            hash.update(chunk)
            await handle.writeFile(chunk)
          }
          if (request.aborted || size !== length) fail(400, '上传不完整，请重试')
          await handle.sync()
        } finally {
          await handle.close()
        }
        const file = { name, size, sha512: hash.digest('base64') }
        if (kind === 'installer' && (mac || cloud)) await assertInstaller(temp, size)
        if (cloud && kind === 'installer') {
          // The upload endpoint permits large transfers; keep publish itself fast and atomic.
          await cloud.mirror({ ...file, path: temp })
        }
        return await mutate(async (catalog) => {
          const draft = find(catalog, version)
          assertDraft(draft)
          if (draft.files[kind]) fail(409, '该文件已存在，请先移除草稿文件')
          const target = artifactPath(version, kind)
          // 未写入目录清单的文件只是上次中断留下的草稿残片。
          await fsp.rename(temp, target)
          draft.files[kind] = file
          if (cloud && kind === 'installer') draft.qiniuSha512 = file.sha512
          await writeCatalog(catalog)
          return view(catalog, draft)
        })
      } finally {
        await fsp.rm(temp, { force: true })
      }
    },

    async remove(version, kind) {
      if (!Object.hasOwn(limits, kind)) fail(400, '未知文件类型')
      return mutate(async (catalog) => {
        const draft = find(catalog, version)
        assertDraft(draft)
        if (!draft.files[kind]) fail(404, '该草稿文件不存在')
        delete draft.files[kind]
        if (kind === 'installer') delete draft.qiniuSha512
        await writeCatalog(catalog)
        await fsp.rm(artifactPath(version, kind), { force: true })
        return view(catalog, draft)
      })
    },

    async validate(version) {
      const release = find(await readCatalog(), version)
      await validateRelease(release)
      return { version, valid: true }
    },

    async publish(version, username) {
      return mutate(async (catalog) => {
        const release = find(catalog, version)
        if (catalog.current === version) return view(catalog, release)
        assertDraft(release)
        if (Object.values(catalog.releases).some((item) => item.publishedAt && compareVersions(version, item.version) <= 0)) fail(409, '版本必须高于当前发布版本')
        release.feed = await validateRelease(release)
        if (cloud && release.qiniuSha512 !== release.files.installer.sha512) {
          fail(422, '请重新上传草稿安装包，以完成七牛同步校验')
        }
        release.publishedAt = new Date().toISOString()
        release.publishedBy = username
        catalog.current = version
        await writeCatalog(catalog)
        return view(catalog, release)
      })
    },

    async rollback(version) {
      if (!mac) fail(400, '仅支持回退 macOS 发布渠道')
      return mutate(async (catalog) => {
        const release = find(catalog, version)
        if (!release.publishedAt || !release.feed || !catalog.current || compareVersions(version, catalog.current) >= 0) {
          fail(409, '只能回退到比当前版本更早的已发布版本')
        }
        await validateRelease(release)
        catalog.installLinks = Object.fromEntries(Object.entries(catalog.installLinks || {})
          .filter(([, link]) => compareVersions(link.version, version) <= 0))
        catalog.current = version
        await writeCatalog(catalog)
        return view(catalog, release)
      })
    },

    // Migrate the already published release without changing its version or publication date.
    async mirrorCurrent(version) {
      if (!cloud) fail(503, '尚未配置七牛桌宠发布密钥')
      return mutate(async (catalog) => {
        if (catalog.current !== version) fail(409, '当前已发布版本已变化，请重新核对')
        const release = find(catalog, version)
        await cloud.mirror(publishedInstaller(catalog, version))
        release.qiniuSha512 = release.files.installer.sha512
        await writeCatalog(catalog)
        return { version, mirrored: true }
      })
    },

    async getFeedFile(file, { cloudDownload = false } = {}) {
      const catalog = await readCatalog()
      if (file === 'latest.yml') {
        const feed = catalog.releases[catalog.current]?.feed
        if (!feed) fail(404, '尚无已发布桌宠版本')
        return { feed }
      }
      const match = mac ? /^Pets-Setup-(\d+\.\d+\.\d+)-arm64\.dmg$/.exec(file)
        : /^Pets-Setup-(\d+\.\d+\.\d+)-x64\.exe(\.blockmap)?$/.exec(file)
      if (!match || !VERSION.test(match[1]) ||
          (mac && (!catalog.current || compareVersions(match[1], catalog.current) > 0))) fail(404, '文件不存在')
      const release = catalog.releases[match[1]]
      const kind = match[2] ? 'blockmap' : 'installer'
      if (!release?.publishedAt || !release.files[kind]) fail(404, '文件不存在')
      return cloudDownload && kind === 'installer' ? installerEntry(release)
        : { ...release.files[kind], path: artifactPath(release.version, kind) }
    },
  }
}

module.exports = { makePetReleaseService, FEED, INSTALL_LANDING, MAC_FEED, MAC_INSTALL_LANDING, INSTALL_LINK_TTL_MS, isPetReleaseUpload, isPetFeed, isPetInstallPost }
