const { assetCacheVersion } = require("./petAssetCacheVersion")
const { join } = require('node:path')
const { constants } = require('node:fs')
const { open } = require('node:fs/promises')
const { HttpError } = require('../utils/response')
const MAX_PIXELS = 4096 ** 2
const IDENT = /^[a-f0-9]{24}$/
const STORED = /^pet-community-[a-f0-9]{24}-\d{1,2}\.webp$/
const bounded = (n, min, max) => Number.isSafeInteger(n) && n >= min && n <= max
const bad = (message) => new HttpError(message, 400)

function makeAssetReader({ model, dir, publicPath, sharp }) {
  const publicRow = (a, detail = false) => ({
    id: String(a._id), kind: a.kind, name: a.name, roleId: a.roleId, createdAt: a.createdAt,
    frameWidth: a.frameWidth, frameHeight: a.frameHeight, frameCount: a.frameCount, frameMs: a.frameMs,
    version: assetCacheVersion(a),
    ...(a.kind === 'role' && a.manifest?.motions ? { motionCount: Object.keys(a.manifest.motions).length } : {}),
    ...(detail ? { manifest: a.manifest, files: a.files.map(({ name, filename, bytes, sha256 }) =>
      ({ name, path: publicPath(filename), bytes, sha256 })) } : {}),
  })

  async function list({ kind, before }) {
    if (!['role', 'action'].includes(kind) || (before !== undefined && (typeof before !== 'string' || !IDENT.test(before)))) throw bad('列表参数无效')
    const limit = 24
    const rows = await model.find({ kind, deleting: false, hidden: { $ne: true }, ...(before ? { _id: { $lt: before } } : {}) })
      .sort({ _id: -1 }).limit(limit + 1).select('-importedBy -source').lean()
    const displayed = rows.slice(0, limit)
    return {
      items: displayed.map((row) => publicRow(row)),
      ...(rows.length > limit ? { next: String(displayed.at(-1)._id) } : {}),
    }
  }

  async function detail(id) {
    if (!IDENT.test(id)) throw bad('素材 ID 无效')
    const item = await model.findOne({ _id: id, deleting: false, hidden: { $ne: true } }).lean()
    if (!item) throw new HttpError('素材不存在或已下架', 404)
    return publicRow(item, true)
  }

  // Keep the established public URL while serving only files referenced by
  // a currently published Pets record. Never expose the shared directory itself.
  async function file(filename) {
    const unavailable = () => new HttpError('桌宠素材不存在或已下架', 404)
    if (typeof filename !== 'string' || !STORED.test(filename)) throw unavailable()
    const id = filename.slice('pet-community-'.length, 'pet-community-'.length + 24)
    const item = await model.findOne({ _id:id, deleting:false, hidden: { $ne: true } }).select('files').lean()
    const entry = item?.files?.find(row => row.filename === filename)
    if (!entry || !bounded(entry.bytes, 1, 32 * 1024 * 1024)) throw unavailable()
    let handle
    try {
      handle = await open(join(dir, filename), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      const stat = await handle.stat()
      if (!stat.isFile() || stat.size !== entry.bytes) throw unavailable()
      const stream = handle.createReadStream()
      handle = undefined // createReadStream owns the descriptor from here.
      return { stream, bytes:stat.size }
    } catch (error) {
      if (error instanceof HttpError || ['ENOENT','ENOTDIR','ELOOP'].includes(error.code)) throw unavailable()
      throw error
    } finally { await handle?.close() }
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

  return { list, detail, thumbnail, file }
}
module.exports = { makeAssetReader }
