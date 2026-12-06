const koaBody = require('koa-body')
const { mkdtemp, readFile, rm, stat } = require('node:fs/promises')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { HttpError, Response } = require('../utils/response')
const { getSessionUser } = require('../services/petAccountService')
const assets = require('../services/petPublicAssetService')

const active = new Set()
const limits = new Map()
async function uploadPublicAsset(ctx) {
  ctx.set('Cache-Control', 'no-store')
  const user = await getSessionUser(ctx.get('Authorization'))
  if (!ctx.is('multipart/form-data')) throw new HttpError('请选择素材文件上传', 415)
  const length = Number(ctx.get('Content-Length'))
  if (!Number.isSafeInteger(length) || length <= 0) throw new HttpError('素材上传缺少文件大小', 411)
  if (length > assets.MAX_PACKAGE + 128 * 1024) throw new HttpError('素材包不能超过 16 MiB', 413)
  const owner = String(user._id)
  const now = Date.now()
  for (const [id, slot] of limits) if (slot.expiry <= now) limits.delete(id)
  const slot = limits.get(owner) || { count: 0, expiry: now + 3_600_000 }
  if (active.has(owner) || active.size >= 2 || slot.count >= 12 || (!limits.has(owner) && limits.size >= 2000)) {
    throw new HttpError('上传过于频繁，请稍后重试', 429)
  }
  slot.count++
  limits.set(owner, slot)
  active.add(owner)
  let temp
  try {
    temp = await mkdtemp(join(tmpdir(), 'pet-community-'))
    let fileCount = 0
    const parse = koaBody({
      multipart: true, json: false, urlencoded: false, text: false,
      formidable: { uploadDir: temp, maxFiles: 18, maxFileSize: assets.MAX_PACKAGE, maxTotalFileSize: assets.MAX_PACKAGE,
        maxFields: 1, maxFieldsSize: 64 * 1024, allowEmptyFiles: false,
        onFileBegin() {
          // Formidable 1 counts maxFileSize across the body and has no maxFiles.
          if (++fileCount > 18 && typeof this._error === 'function') this._error(new Error('file count limit exceeded'))
        } },
    })
    try { await parse(ctx, async () => {}) }
    catch (error) {
      const big = error?.status === 413 || error?.httpCode === 413 || /size|too large/i.test(error?.message || '')
      throw new HttpError(big ? '素材包或单张图集超过限制' : '素材上传不完整', big ? 413 : 400)
    }
    const body = ctx.request.body || {}
    let metadata
    try { metadata = JSON.parse(Array.isArray(body.metadata) ? body.metadata[0] : body.metadata) }
    catch { throw new HttpError('缺少有效素材配置', 400) }
    const files = ctx.request.files || {}
    const single = files.file
    if (!single || Object.keys(files).length !== 1 || fileCount > 18) throw new HttpError('未找到上传文件字段 file', 400)
    const parts = new Map()
    for (const entry of Array.isArray(single) ? single : [single]) {
      const name = entry.originalFilename || entry.name
      if (typeof name !== 'string' || !/^[a-z0-9-]{1,80}\.webp$/.test(name) || parts.has(name)) {
        throw new HttpError('图集文件名无效或重复', 400)
      }
      const path = entry.filepath || entry.path
      const info = await stat(path)
      if (!info.isFile() || info.size > assets.MAX_FILE) throw new HttpError('单张图集不能超过 8 MiB', 413)
      parts.set(name, await readFile(path))
    }
    ctx.body = Response.created(await assets.publish(metadata, parts, owner))
    ctx.status = 201
  } catch (error) {
    if (error instanceof HttpError) throw error
    throw new HttpError('素材保存失败，请稍后重试', 500)
  } finally {
    active.delete(owner)
    if (temp) await rm(temp, { recursive: true, force: true }).catch(() => {})
  }
}

module.exports = { uploadPublicAsset }
