const { createHash, randomUUID } = require('node:crypto')
const { mkdir, open, rm } = require('node:fs/promises')
const { assetCacheVersion } = require("./petAssetCacheVersion")
const { join } = require('node:path')
const sharp = require('sharp')
const Assets = require('../models/petPublicAsset')
const User = require('../models/user')
const upload = require('../config/uploadConfig')
const { HttpError } = require('../utils/response')

const MIB = 1024 * 1024
const MAX_FILE = 8 * MIB
const MAX_PACKAGE = 16 * MIB
const MAX_PIXELS = 4096 ** 2
const IDENT = /^[a-f0-9]{24}$/
const ROLE = /^(?:chibi-glasses|jingjing|xingjiuqi|unbound|public-[a-f0-9]{32})$/
const SHEET = /^[a-z0-9-]{1,80}\.webp$/
const STORED = /^pet-community-[a-f0-9]{24}-\d{1,2}\.webp$/
const ACTIONS = ['idle','runRight','runLeft','wave','jump','think','lookAround','typing','lunch','end-of-day','water','stretch','look-away','missYou','loveYou','hug','cheer','shy']
const REQUIRED = ACTIONS.slice(0, 3)
const bounded = (n, min, max) => Number.isSafeInteger(n) && n >= min && n <= max
const record = (v) => v && typeof v === 'object' && !Array.isArray(v)
const hash = (v) => createHash('sha256').update(v).digest('hex')
const bad = (message) => new HttpError(message, 400)
const nameOf = (v, max) => {
  if (typeof v !== 'string' || !v.trim() || v.trim().length > max || /[\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(v)) throw bad('素材名称无效')
  return v.trim()
}

function normalizeRole(raw) {
  if (!record(raw) || !record(raw.motions) || raw.effects === true ||
      !bounded(raw.cellWidth, 1, 512) || !bounded(raw.cellHeight, 1, 512)) throw bad('角色配置无效')
  const motions = {}
  if (REQUIRED.some((key) => !Object.hasOwn(raw.motions, key))) throw bad('缺少待机或左右移动动作')
  for (const key of Object.keys(raw.motions).sort()) {
    const m = raw.motions[key]
    if (!ACTIONS.includes(key) || !record(m) || m.effectFrames !== undefined ||
        typeof m.sheet !== 'string' || !SHEET.test(m.sheet) ||
        !bounded(m.row, 0, 31) || !Array.isArray(m.frames) || !m.frames.length || m.frames.length > 32 ||
        !m.frames.every((f) => bounded(f, 0, 31)) ||
        !(bounded(m.delayMs, 20, 5000) || (Array.isArray(m.delayMs) &&
          m.delayMs.length === m.frames.length && m.delayMs.every((v) => bounded(v, 20, 5000))))) throw bad('动作配置无效：' + key)
    motions[key] = { sheet: m.sheet, row: m.row, frames: m.frames, delayMs: m.delayMs, loop: REQUIRED.includes(key) || m.loop === true }
  }
  return { displayName: nameOf(raw.displayName, 30), cellWidth: raw.cellWidth, cellHeight: raw.cellHeight, effects: false, motions }
}

async function inspect(bytes, alpha) {
  if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > MAX_FILE) throw new HttpError('单张图集不能超过 8 MiB', 413)
  try {
    const input = sharp(bytes, { limitInputPixels: MAX_PIXELS, failOn: 'warning' })
    const meta = await input.metadata()
    if (meta.format !== 'webp' || (meta.pages ?? 1) !== 1 || !bounded(meta.width, 1, 8192) ||
        !bounded(meta.height, 1, 8192) || meta.width * meta.height > MAX_PIXELS ||
        (alpha && !meta.hasAlpha)) throw Error()
    // Preserve the validated original animation pixels, with embedded metadata removed.
    const clean = await input.webp({ lossless: true, effort: 2 }).toBuffer()
    const cleanMeta = await sharp(clean).metadata()
    if (clean.length > MAX_FILE || (alpha && !cleanMeta.hasAlpha)) throw Error()
    return { width: meta.width, height: meta.height, bytes: clean }
  } catch { throw new HttpError(alpha ? '动作必须是有效的静态透明 WebP' : '角色图集必须是有效的静态 WebP', 422) }
}

function makePublicAssetService(deps = {}) {
  const model = deps.Assets || Assets
  const dir = deps.dir || upload.storage.filesDir
  const publicPath = deps.publicPath || ((filename) => upload.publicPaths.files + '/' + filename)
  let tail = Promise.resolve()
  const serialize = (fn) => {
    const done = tail.then(fn)
    tail = done.catch(() => {})
    return done
  }
  async function lockRole(roleId, work) {
    // Multiple Koa workers may share the same MongoDB and file volume.
    const locks = model.db.collection('pet_public_asset_locks')
    const owner = randomUUID()
    const now = new Date()
    try {
      await locks.updateOne({ _id: roleId, expiresAt: { $lte: now } },
        { $set: { owner, expiresAt: new Date(now.getTime() + 15 * 60_000) } }, { upsert: true })
    } catch (error) {
      if (error?.code === 11000) throw new HttpError('该角色的素材正在处理，请稍后重试', 409)
      throw error
    }
    try { return await work() }
    finally { await locks.deleteOne({ _id: roleId, owner }).catch(() => {}) }
  }
  const publicRow = (a, detail = false) => ({
    id: String(a._id), kind: a.kind, name: a.name, roleId: a.roleId, createdAt: a.createdAt,
    frameWidth: a.frameWidth, frameHeight: a.frameHeight, frameCount: a.frameCount, frameMs: a.frameMs,
    version: assetCacheVersion(a),
    ...(a.kind === 'role' && a.manifest?.motions ? { motionCount: Object.keys(a.manifest.motions).length } : {}),
    ...(detail ? { manifest: a.manifest, files: a.files.map(({ name, filename, bytes, sha256 }) =>
      ({ name, path: publicPath(filename), bytes, sha256 })) } : {}),
  })

  async function list({ kind, before, admin = false }) {
    if (!['role', 'action'].includes(kind) || (before !== undefined && (typeof before !== 'string' || !IDENT.test(before)))) throw bad('列表参数无效')
    const limit = 24
    const rows = await model.find({ kind, ...(admin ? {} : { deleting: false, hidden: { $ne: true } }), ...(before ? { _id: { $lt: before } } : {}) })
      .sort({ _id: -1 }).limit(limit + 1).select(admin
        ? 'kind name roleId createdAt frameWidth frameHeight frameCount frameMs manifest.motions +importedBy +source'
        : '-importedBy -source').lean()
    const displayed = rows.slice(0, limit)
    const importerIds = admin ? displayed.map((row) => row.importedBy).filter(Boolean) : []
    // 后台读取用户当前的昵称，历史素材可直接通过已记录的导入人 ID 映射。
    const importers = importerIds.length ? await User.find({ _id: { $in: importerIds } }).select('nickname').lean() : []
    const nicknames = new Map(importers.map((user) => [String(user._id), user.nickname?.trim()]))
    return {
      items: displayed.map((row) => {
        const item = publicRow(row)
        if (!admin) return item
        const importedBy = row.importedBy ? String(row.importedBy) : null
        return { ...item, importedBy, importedByNickname: nicknames.get(importedBy) || null,
          ...(row.kind === 'action' && row.source === 'ai-studio' ? { source: row.source } : {}) }
      }),
      ...(rows.length > limit ? { next: String(displayed.at(-1)._id) } : {}),
    }
  }

  async function detail(id) {
    if (!IDENT.test(id)) throw bad('素材 ID 无效')
    const item = await model.findOne({ _id: id, deleting: false, hidden: { $ne: true } }).lean()
    if (!item) throw new HttpError('素材不存在或已下架', 404)
    return publicRow(item, true)
  }

  const previews = new Map()
  let thumbnailWork = 0
  async function thumbnail(id, kind) {
    if (!IDENT.test(id)) throw bad('素材 ID 无效')
    const item = await model.findOne({ _id: id, deleting: false, hidden: { $ne: true }, ...(kind ? { kind } : {}) }).select('kind frameWidth frameHeight files manifest.motions.idle').lean()
    if (!item) throw new HttpError('素材不存在或已下架', 404)
    if (previews.has(id)) return previews.get(id)
    const idle = item.manifest?.motions?.idle
    const file = item.files?.find((entry) => entry.name === (item.kind === 'role' ? idle?.sheet : 'sheet.webp'))
    const row = item.kind === 'role' ? idle?.row : 0
    const frame = item.kind === 'role' ? idle?.frames?.[0] : 0
    if (!file || !STORED.test(file.filename) || !file.filename.startsWith('pet-community-' + id + '-') ||
        !bounded(item.frameWidth, 1, 512) || !bounded(item.frameHeight, 1, 512) || !bounded(row, 0, 31) ||
        !bounded(frame, 0, 31)) throw new HttpError('素材缩略图不可用', 404)
    // 只生成被查看的一帧，小图缓存在当前进程；不创建额外上传文件或数据库记录。
    if (thumbnailWork >= 32) throw new HttpError('素材缩略图繁忙，请稍后刷新', 503)
    thumbnailWork++
    while (previews.size >= 64) previews.delete(previews.keys().next().value)
    const output = Promise.resolve().then(() => sharp(join(dir, file.filename), { limitInputPixels: MAX_PIXELS, failOn: 'warning' })
      .extract({ left: frame * item.frameWidth, top: row * item.frameHeight, width: item.frameWidth, height: item.frameHeight })
      .resize(72, 72, { fit: 'inside' }).webp({ quality: 82 }).toBuffer()).catch((error) => {
        if (previews.get(id) === output) previews.delete(id)
        throw error
      }).finally(() => { thumbnailWork-- })
    previews.set(id, output)
    return output
  }

  async function publish(raw, parts, importedBy) {
    if (!record(raw) || !['role','action'].includes(raw.kind)) throw bad('素材类型无效')
    if (!parts.size || parts.size > 18 || [...parts.values()].reduce((n, b) => n + b.length, 0) > MAX_PACKAGE) throw new HttpError('素材包不能超过 16 MiB', 413)
    const kind = raw.kind
    if (raw.source !== undefined && (kind !== 'action' || raw.source !== 'ai-studio')) throw bad('素材来源无效')
    let meta
    const assets = []
    if (kind === 'role') {
      const manifest = normalizeRole(raw.manifest)
      const names = [...new Set(Object.values(manifest.motions).map((motion) => motion.sheet))].sort()
      if (names.length !== parts.size || names.some((name) => !parts.has(name))) throw bad('素材包只能包含角色配置所引用的图集')
      let pixels = 0
      for (const name of names) {
        const asset = await inspect(parts.get(name), false)
        pixels += asset.width * asset.height
        if (pixels > MAX_PIXELS * 2) throw bad('角色图集占用过大')
        for (const m of Object.values(manifest.motions).filter((motion) => motion.sheet === name)) {
          if (asset.width % manifest.cellWidth || asset.height % manifest.cellHeight ||
              (m.row + 1) * manifest.cellHeight > asset.height ||
              m.frames.some((f) => (f + 1) * manifest.cellWidth > asset.width)) throw bad('动作帧超出图集范围')
        }
        assets.push({ name, data: asset.bytes })
      }
      meta = { name: manifest.displayName, frameWidth: manifest.cellWidth, frameHeight: manifest.cellHeight, manifest }
    } else {
      const { roleId, frameWidth, frameHeight, frameMs } = raw
      if (typeof roleId !== 'string' || !ROLE.test(roleId) || !bounded(frameWidth, 1, 512) ||
          !bounded(frameHeight, 1, 512) || !bounded(frameMs, 40, 1000) ||
          parts.size !== 1 || !parts.has('sheet.webp')) throw bad('动作配置无效')
      const asset = await inspect(parts.get('sheet.webp'), true)
      const frameCount = asset.width / frameWidth
      if (asset.height !== frameHeight || !bounded(frameCount, 1, 60) || asset.width * asset.height > 12 * MIB) throw bad('动作须按单行横排且匹配帧尺寸')
      assets.push({ name: 'sheet.webp', data: asset.bytes })
      meta = { name: nameOf(raw.name, 24), roleId, frameWidth, frameHeight, frameCount, frameMs }
    }
    if (assets.reduce((n, a) => n + a.data.length, 0) > MAX_PACKAGE) throw new HttpError('处理后的素材包不能超过 16 MiB', 413)
    const digest = hash(JSON.stringify([kind, meta, assets.map(({ name, data }) => [name, hash(data)])]))
    if (kind === 'role') {
      meta.roleId = 'public-' + digest.slice(0, 32)
      meta.manifest = { id: meta.roleId, ...meta.manifest }
    }

    return serialize(() => lockRole(meta.roleId, async () => {
      const findParent = () => model.findOne({ kind: 'role', roleId: meta.roleId, deleting: false }).lean()
      const linked = kind === 'action' && meta.roleId.startsWith('public-')
      const parent = linked ? await findParent() : undefined
      if (linked && (!parent || parent.frameWidth !== meta.frameWidth || parent.frameHeight !== meta.frameHeight)) {
        throw bad('动作关联的公开角色不存在，或尺寸不匹配')
      }
      const existing = await model.findOne({ digest }).lean()
      if (existing?.deleting) throw new HttpError('此前的素材正在清理，请稍后再试', 409)
      if (existing?.hidden) throw new HttpError('该动作已隐藏，请由原作者重新公开', 409)
      if (existing) return publicRow(existing, true)
      // 来源是首次公开时提交的标记，不参与去重，也不能由后续上传者覆盖。
      const item = new model({ kind, digest, ...meta, importedBy, source: raw.source })
      item.files = assets.map(({ name, data }, i) => ({
        name, filename: 'pet-community-' + item._id + '-' + i + '.webp', bytes: data.length, sha256: hash(data),
      }))
      const written = []
      let saving = false
      try {
        await mkdir(dir, { recursive: true })
        for (let i = 0; i < assets.length; i++) {
          const path = join(dir, item.files[i].filename)
          const fd = await open(path, 'wx', 0o640)
          written.push(path)
          try { await fd.writeFile(assets[i].data) } finally { await fd.close() }
        }
        saving = true
        await item.save()
      } catch (error) {
        // A lost database response is not evidence that MongoDB did not commit.
        const persisted = saving ? await model.findById(item._id).lean() : null
        if (persisted && !persisted.deleting) return publicRow(persisted, true)
        if (!persisted) await Promise.allSettled(written.map((path) => rm(path, { force: true })))
        if (error?.code === 11000) {
          const race = await model.findOne({ digest, deleting: false, hidden: { $ne: true } }).lean()
          if (race) return publicRow(race, true)
        }
        throw error
      }
      if (linked && !await findParent()) {
        await model.updateOne({ _id: item._id }, { $set: { deleting: true } })
        await purge(item)
        throw new HttpError('关联角色已下架', 409)
      }
      return publicRow(item, true)
    }))
  }

  async function rename(id, value) {
    if (typeof id !== 'string' || !IDENT.test(id)) throw bad('素材 ID 无效')
    const target = await model.findOne({ _id: id, deleting: false }).select('kind roleId').lean()
    if (!target) throw new HttpError('素材不存在或已下架', 404)
    const name = nameOf(value, target.kind === 'role' ? 30 : 24)
    return serialize(() => lockRole(target.roleId, async () => {
      // 名称是显示元数据，不重算原始导入指纹，也不改变角色标识、文件或动作关联。
      const set = { name, ...(target.kind === 'role' ? { 'manifest.displayName': name } : {}) }
      const item = await model.findOneAndUpdate({ _id: id, deleting: false }, { $set: set }, { new: true }).lean()
      if (!item) throw new HttpError('素材不存在或已下架', 404)
      return publicRow(item)
    }))
  }

  async function purge(item) {
    for (const { filename } of item.files) {
      if (typeof filename !== 'string' || !STORED.test(filename) || !filename.startsWith('pet-community-' + item._id + '-')) {
        throw new HttpError('素材记录中的文件名异常，未触碰其他文件', 500)
      }
    }
    for (const { filename } of item.files) await rm(join(dir, filename), { force: true })
    await model.deleteOne({ _id: item._id, deleting: true })
    previews.delete(String(item._id))
  }

  async function remove(id) {
    if (!IDENT.test(id)) throw bad('素材 ID 无效')
    const target = await model.findById(id).select('roleId').lean()
    if (!target) throw new HttpError('素材不存在或已删除', 404)
    return serialize(() => lockRole(target.roleId, async () => {
      const item = await model.findOneAndUpdate({ _id: id }, { $set: { deleting: true } }, { new: true }).lean()
      if (!item) throw new HttpError('素材不存在或已删除', 404)
      let removed = 0
      if (item.kind === 'role') {
        const filter = { kind: 'action', roleId: item.roleId }
        await model.updateMany(filter, { $set: { deleting: true } })
        for await (const action of model.find(filter).lean().cursor()) { await purge(action); removed++ }
      }
      await purge(item)
      return { removed: removed + 1 }
    }))
  }

  async function ownedActions(owner, roleId, ids) {
    if (typeof owner !== 'string' || !IDENT.test(owner) || typeof roleId !== 'string' || !ROLE.test(roleId) ||
        !Array.isArray(ids) || ids.length > 150 || ids.some(id => !IDENT.test(id))) throw bad('查询参数无效')
    const scope = { kind: 'action', roleId, deleting: false, _id: { $in: ids } }
    const [mine, visible] = await Promise.all([
      model.find({ ...scope, importedBy: owner }).select('_id hidden').lean(),
      model.find({ ...scope, hidden: { $ne: true } }).select('_id').lean(),
    ])
    return { items: mine.map(row => ({ id: String(row._id), hidden: row.hidden === true })),
      publicIds: visible.map(row => String(row._id)) }
  }

  async function setActionVisibility(owner, id, hidden) {
    if (typeof owner !== 'string' || !IDENT.test(owner) || typeof id !== 'string' || !IDENT.test(id) ||
        typeof hidden !== 'boolean') throw bad('可见状态无效')
    const filter = { _id: id, importedBy: owner, kind: 'action', deleting: false }
    const target = await model.findOne(filter).select('roleId').lean()
    if (!target) throw new HttpError('动作不存在或不属于当前账号', 404)
    return serialize(() => lockRole(target.roleId, async () => {
      if (!hidden && target.roleId.startsWith('public-') &&
          !await model.exists({ kind: 'role', roleId: target.roleId, deleting: false, hidden: { $ne: true } })) {
        throw new HttpError('关联角色不可用，无法重新公开', 409)
      }
      const row = await model.findOneAndUpdate(filter, { $set: { hidden } }, { new: true }).select('_id hidden').lean()
      if (!row) throw new HttpError('动作不存在或不属于当前账号', 404)
      return { id: String(row._id), hidden: row.hidden === true }
    }))
  }

  return { list, detail, thumbnail, publish, rename, remove, ownedActions, setActionVisibility }
}

module.exports = { ...makePublicAssetService(), makePublicAssetService, MAX_FILE, MAX_PACKAGE, STORED }
