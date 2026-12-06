const Router = require('@koa/router')
const fs = require('node:fs')
const { randomBytes } = require('node:crypto')
const { readFile, stat } = require('node:fs/promises')
const { basename, join } = require('node:path')
const { requireAdminPermission, requireAnyAdminPermission } = require('../../middleware/requirePermission')
const { getSessionUser } = require('../../services/petAccountService')
const { HttpError, Response } = require('../../utils/response')
const { FEED, INSTALL_LANDING, MAC_FEED, MAC_INSTALL_LANDING, makePetReleaseService } = require('../../services/petReleaseService')
const { INSTALL_ASSETS, renderPetInstallPage } = require('../../views/petInstall')

const ADMIN = '/api/admin/pet-releases'

function makePetReleaseRouter(service = makePetReleaseService(), authorizeSession = getSessionUser, macService = makePetReleaseService(undefined, undefined, 'macos')) {
  const router = new Router()
  const adminChannel = (ctx) => {
    const platform = ctx.query.platform
    if (platform === undefined || platform === 'windows') return service
    if (platform === 'macos') return macService
    throw new HttpError('不支持的桌宠发布平台', 400)
  }
  const guard = (action) => requireAdminPermission('admin.pet-releases.' + action)
  const handle = (fn) => async (ctx) => {
    try {
      await fn(ctx)
    } catch (err) {
      if (err instanceof HttpError) throw err
      ctx.app.emit('error', err, ctx)
      throw new HttpError('桌宠发布存储暂不可用，请联系管理员', 500)
    }
  }


  router.post(ADMIN + '/install-links', guard('publish'), handle(async (ctx) => {
    ctx.set('Cache-Control', 'private, no-store')
    ctx.body = Response.created(await adminChannel(ctx).createInstallLink())
    ctx.status = 201
  }))

  router.get(ADMIN, guard('read'), handle(async (ctx) => {
    ctx.body = Response.success(await adminChannel(ctx).list())
  }))

  router.post(ADMIN, guard('upload'), handle(async (ctx) => {
    const { version, notes } = ctx.request.body || {}
    ctx.body = Response.created(await adminChannel(ctx).create(version, notes))
    ctx.status = 201
  }))

  router.put(ADMIN + '/:version/files/:kind', guard('upload'), handle(async (ctx) => {
    if (!ctx.is('application/octet-stream')) throw new HttpError('请使用二进制上传', 415)
    let name
    try {
      name = decodeURIComponent(ctx.get('X-File-Name'))
    } catch {
      throw new HttpError('上传文件名编码错误', 400)
    }
    if (ctx.get('Content-Encoding') && ctx.get('Content-Encoding') !== 'identity') {
      throw new HttpError('不接受压缩请求体', 415)
    }
    ctx.body = Response.success(await adminChannel(ctx).upload({
      version: ctx.params.version,
      kind: ctx.params.kind,
      name,
      length: Number(ctx.get('Content-Length')),
      request: ctx.req,
    }))
  }))

  router.delete(ADMIN + '/:version/files/:kind', guard('upload'), handle(async (ctx) => {
    ctx.body = Response.success(await adminChannel(ctx).remove(ctx.params.version, ctx.params.kind))
  }))

  router.post(ADMIN + '/:version/validate', requireAnyAdminPermission(['admin.pet-releases.upload', 'admin.pet-releases.publish']), handle(async (ctx) => {
    ctx.body = Response.success(await adminChannel(ctx).validate(ctx.params.version))
  }))

  router.post(ADMIN + '/:version/publish', guard('publish'), handle(async (ctx) => {
    const user = ctx.state.user
    ctx.body = Response.success(await adminChannel(ctx).publish(ctx.params.version, user.username || String(user._id)))
  }))

  router.post(ADMIN + '/:version/rollback', guard('publish'), handle(async (ctx) => {
    if (ctx.query.platform !== 'macos') throw new HttpError('仅支持回退 macOS 发布渠道', 400)
    ctx.body = Response.success(await adminChannel(ctx).rollback(ctx.params.version))
  }))

  async function serveFeed(ctx) {
    // 文件名只来自已发布版本；草稿和存储目录永不暴露给客户端。
    const cloudDownload = ctx.method === 'HEAD' && ctx.get('X-Pets-Download') === 'qiniu'
    const entry = await (ctx.path.startsWith(MAC_FEED) ? macService : service).getFeedFile(ctx.params.file || '', { cloudDownload })
    if (entry.cloudUrl) {
      ctx.set('X-Pets-Download-Url', entry.cloudUrl)
      ctx.status = 200
      return
    }
    if (entry.feed) {
      ctx.type = 'text/yaml; charset=utf-8'
      ctx.body = entry.feed
      return
    }
    const file = await stat(entry.path)
    if (!file.isFile() || file.size !== entry.size) throw new HttpError('发布文件暂不可用', 503)
    ctx.compress = false
    ctx.type = 'application/octet-stream'
    ctx.set('Accept-Ranges', 'bytes')
    ctx.set('ETag', '"' + entry.sha512 + '"')
    ctx.status = 200
    if (ctx.fresh) {
      ctx.status = 304
      return
    }
    const range = ctx.method !== 'HEAD' && (!ctx.get('If-Range') || ctx.get('If-Range') === ctx.response.get('ETag'))
      ? /^bytes=(\d*)-(\d*)$/.exec(ctx.get('Range')) : null
    if (range && (range[1] || range[2])) {
      const start = range[1] ? Number(range[1]) : Math.max(0, entry.size - Number(range[2]))
      const end = range[1] && range[2] ? Math.min(entry.size - 1, Number(range[2])) : entry.size - 1
      if (!Number.isSafeInteger(start) || start >= entry.size || end < start) {
        ctx.status = 416
        ctx.set('Content-Range', 'bytes */' + entry.size)
        return
      }
      ctx.status = 206
      ctx.set('Content-Range', 'bytes ' + start + '-' + end + '/' + entry.size)
      ctx.length = end - start + 1
      ctx.body = fs.createReadStream(entry.path, { start, end })
      return
    }
    ctx.length = entry.size
    if (ctx.method !== 'HEAD') ctx.body = fs.createReadStream(entry.path)
  }

  const feedResponse = async (ctx) => {
    ctx.set('Cache-Control', 'private, no-store')
    ctx.vary('Authorization')
    try {
      if (!ctx.state.petFeedAccount) await authorizeSession(ctx.get('Authorization'))
      await serveFeed(ctx)
    } catch (err) {
      if (!(err instanceof HttpError)) ctx.app.emit('error', err, ctx)
      const status = err instanceof HttpError ? err.status : 500
      if (status === 401) ctx.set('WWW-Authenticate', 'Bearer realm="pets-updates"')
      ctx.status = status
      ctx.body = Response.error(err instanceof HttpError ? err.message : '桌宠更新暂不可用', status)
    }
  }
  // Put the capability in the fragment, not the request URL or access logs.
  // An explicit click submits it as a bounded form body and streams the EXE natively.
  const installHeaders = (ctx) => {
    ctx.set('Cache-Control', 'private, no-store')
    ctx.set('Referrer-Policy', 'no-referrer')
    ctx.set('X-Content-Type-Options', 'nosniff')
    ctx.set('X-Robots-Tag', 'noindex, nofollow')
  }
  const showInstallPage = (ctx, status = 200) => {
    installHeaders(ctx)
    const nonce = randomBytes(18).toString('base64')
    ctx.set('Content-Security-Policy', "default-src 'none'; script-src 'nonce-" + nonce +
      "'; style-src 'nonce-" + nonce + "'; img-src 'self'; form-action 'self' https://pets-updates.giovan.cn; frame-ancestors 'none'; base-uri 'none'")
    ctx.status = status
    ctx.type = 'text/html; charset=utf-8'
    ctx.body = renderPetInstallPage(nonce, status, ctx.path === MAC_INSTALL_LANDING)
  }

  router.get([INSTALL_LANDING, MAC_INSTALL_LANDING], (ctx) => showInstallPage(ctx))
  router.get(['favicon.png', 'logo-dark.png', 'logo-light.png', 'xingjiuqi-cheer.png']
    .map((name) => INSTALL_ASSETS + '/' + name), async (ctx) => {
    ctx.body = await readFile(join(__dirname, '../../assets/pet-install', basename(ctx.path).toLowerCase()))
    ctx.type = 'image/png'
    ctx.set('Cache-Control', 'public, max-age=86400')
  })
  router.post([INSTALL_LANDING, MAC_INSTALL_LANDING], handle(async (ctx) => {
    installHeaders(ctx)
    ctx.vary('Accept')
    try {
      if (!ctx.is('application/x-www-form-urlencoded')) throw new HttpError('不支持的下载请求格式', 415)
      const entry = await (ctx.path === MAC_INSTALL_LANDING ? macService : service).redeemInstallLink(ctx.request.body?.token)
      if (entry.cloudUrl) {
        ctx.set('Location', entry.cloudUrl)
        ctx.status = 303
        return
      }
      const file = await stat(entry.path)
      if (!file.isFile() || file.size !== entry.size) throw new HttpError('发布文件暂不可用', 503)
      ctx.compress = false
      ctx.attachment(entry.name)
      ctx.type = 'application/octet-stream'
      ctx.length = entry.size
      ctx.body = fs.createReadStream(entry.path)
    } catch (err) {
      // 浏览器看到带品牌的错误页，程序调用仍走原有错误响应。
      if (ctx.accepts('json', 'html') !== 'html') throw err
      if (!(err instanceof HttpError)) ctx.app.emit('error', err, ctx)
      showInstallPage(ctx, err instanceof HttpError ? err.status : 500)
    }
  }))
  for (const feed of [FEED, MAC_FEED]) {
    router.get([feed, feed + '/:file', new RegExp('^' + feed + '/(?!install$).*$')], async (ctx) => {
      if (ctx.path !== INSTALL_LANDING && ctx.path !== MAC_INSTALL_LANDING) await feedResponse(ctx)
    })
  }

  return router
}

module.exports = makePetReleaseRouter()
module.exports.makePetReleaseRouter = makePetReleaseRouter
