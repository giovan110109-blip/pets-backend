'use strict'

const { createHash, createHmac, randomBytes } = require('node:crypto')
const { createReadStream } = require('node:fs')
const { stat } = require('node:fs/promises')
const { Readable } = require('node:stream')

const BUCKET = 'giovan-pets-updates'
const DOWNLOAD_ORIGIN = 'https://pets-updates.giovan.cn'
const UPLOAD_ORIGIN = 'https://up-z1.qiniup.com'
const LINK_SECONDS = 15 * 60
const FILE = /^Pets-Setup-(?:0|[1-9]\d{0,5})\.(?:0|[1-9]\d{0,5})\.(?:0|[1-9]\d{0,5})-x64\.exe$/
const MAC_FILE = /^Pets-Setup-(?:0|[1-9]\d{0,5})\.(?:0|[1-9]\d{0,5})\.(?:0|[1-9]\d{0,5})-arm64\.dmg$/
const SHA512 = /^[A-Za-z0-9+/]{86}==$/
const base64url = (bytes) => bytes.toString('base64').replace(/\+/g, '-').replace(/\//g, '_')

function objectKey(file) {
  if ((!FILE.test(file.name) && !MAC_FILE.test(file.name)) || !SHA512.test(file.sha512) || !Number.isSafeInteger(file.size) ||
      file.size < 1 || file.size > 250 * 1024 ** 2) throw new Error('七牛发布文件信息无效')
  return (MAC_FILE.test(file.name) ? 'pets/macos/arm64/' : 'pets/windows/x64/') + Buffer.from(file.sha512, 'base64').toString('hex') + '/' + file.name
}

function makePetQiniuStorage({ env = process.env, fetcher = fetch, now = Date.now } = {}) {
  const access = env.PET_RELEASE_QINIU_ACCESS_KEY?.trim()
  const secret = env.PET_RELEASE_QINIU_SECRET_KEY?.trim()
  if (!access || !secret || !/^[A-Za-z0-9_-]{12,128}$/.test(access)) return null
  const sign = (value) => base64url(createHmac('sha1', secret).update(value).digest())
  function signedUrl(file, expiresAt = Infinity) {
    const seconds = Math.min(Math.floor(now() / 1000) + LINK_SECONDS, Math.floor(expiresAt / 1000))
    if (seconds <= Math.floor(now() / 1000)) return null
    const url = DOWNLOAD_ORIGIN + '/' + objectKey(file) + '?e=' + seconds
    return url + '&token=' + access + ':' + sign(url)
  }

  async function send(url, init, timeout) {
    try {
      return await fetcher(url, { ...init, cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(timeout) })
    } catch {
      // Errors from HTTP implementations must not echo a signed URL or access credentials.
      throw new Error('七牛存储连接失败')
    }
  }

  async function mirror(file) {
    const key = objectKey(file)
    const local = await stat(file.path)
    if (!local.isFile() || local.size !== file.size) throw new Error('待同步安装包大小不一致')
    const policy = base64url(Buffer.from(JSON.stringify({ scope: BUCKET + ':' + key,
      deadline: Math.floor(now() / 1000) + 600, insertOnly: 1, fsizeMin: file.size, fsizeLimit: file.size,
      returnBody: '{}' })))
    const token = access + ':' + sign(policy) + ':' + policy
    const boundary = 'pets-' + randomBytes(18).toString('hex')
    const prefix = Buffer.from('--' + boundary + '\r\nContent-Disposition: form-data; name="token"\r\n\r\n' + token +
      '\r\n--' + boundary + '\r\nContent-Disposition: form-data; name="key"\r\n\r\n' + key +
      '\r\n--' + boundary + '\r\nContent-Disposition: form-data; name="file"; filename="' + file.name +
      '"\r\nContent-Type: application/octet-stream\r\n\r\n')
    const suffix = Buffer.from('\r\n--' + boundary + '--\r\n')
    const body = Readable.from((async function * () {
      yield prefix
      yield * createReadStream(file.path)
      yield suffix
    })())
    const uploaded = await send(UPLOAD_ORIGIN, {
      method: 'POST', body, duplex: 'half', headers: {
        'Content-Type': 'multipart/form-data; boundary=' + boundary,
        'Content-Length': String(prefix.length + file.size + suffix.length),
      },
    }, 180_000)
    await uploaded.body?.cancel().catch(() => {})
    // 614 is allowed only if the existing immutable object's bytes are independently verified below.
    if (!uploaded.ok && uploaded.status !== 614) throw new Error('七牛上传失败（HTTP ' + uploaded.status + '）')
    const unsignedResponse = await send(DOWNLOAD_ORIGIN + '/' + key, {
      headers: { Range: 'bytes=0-0', 'Accept-Encoding': 'identity' },
    }, 10_000)
    await unsignedResponse.body?.cancel().catch(() => {})
    if (unsignedResponse.status !== 401 && unsignedResponse.status !== 403) throw new Error('七牛空间私有访问验证失败')
    const response = await send(signedUrl(file), { headers: { 'Accept-Encoding': 'identity' } }, 120_000)
    if (response.status !== 200 || !response.body) {
      await response.body?.cancel().catch(() => {})
      throw new Error('七牛安装包未通过下载验证（HTTP ' + response.status + '）')
    }
    const hash = createHash('sha512')
    let length = 0
    try {
      for await (const chunk of response.body) {
        length += chunk.length
        if (length > file.size) break
        hash.update(chunk)
      }
    } catch {
      throw new Error('七牛安装包校验下载中断')
    }
    if (length !== file.size || hash.digest('base64') !== file.sha512) throw new Error('七牛安装包完整性校验失败')
  }
  return { mirror, signedUrl }
}

module.exports = { makePetQiniuStorage }
