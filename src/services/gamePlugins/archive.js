'use strict'

const fs = require('node:fs/promises')
const { constants } = require('node:fs')
const { createHash, randomUUID } = require('node:crypto')
const path = require('node:path')
const { LIMIT, readEntry, parsePackage } = require('./package')

const DIRECTORY = '.pet-game-plugins'
const SHA = /^[a-f0-9]{64}$/
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const maxOpenArchives = 8

// Only the reserved directory in the existing Homepage uploads mount is writable.
// Never use a name supplied by the request, manifest, or URL for disk access.
function makeArchiveStore(directory) {
  if (typeof directory !== 'string' || !path.isAbsolute(directory) ||
      path.basename(path.resolve(directory)) !== DIRECTORY)
    throw new Error('PETS_GAME_PLUGIN_ARCHIVE_DIR must point to the reserved Homepage uploads directory')
  const root = path.resolve(directory)
  let openArchives = 0

  async function check(writable = false) {
    if (!(await fs.lstat(root)).isDirectory()) throw new Error('Game archive directory is not a real directory')
    await fs.access(root, constants.R_OK | constants.X_OK | (writable ? constants.W_OK : 0))
  }

  function locate(digest) {
    if (typeof digest !== 'string' || !SHA.test(digest)) throw new Error('Invalid game archive digest')
    return path.join(root, digest + '.zip')
  }

  async function verified(digest, size) {
    const target = locate(digest)
    if (!Number.isSafeInteger(size) || size < 1 || size > LIMIT) throw new Error('Invalid game archive size')
    // O_NONBLOCK avoids ever hanging on an unexpected non-regular entry; O_NOFOLLOW
    // prevents a file symlink from redirecting reads to another upload.
    const handle = await fs.open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const stat = await handle.stat()
      if (!stat.isFile() || stat.size !== size) throw new Error('Invalid game archive file')
      const bytes = Buffer.allocUnsafe(size)
      for (let at = 0; at < size;) {
        const { bytesRead } = await handle.read(bytes, at, size - at, at)
        if (!bytesRead) throw new Error('Incomplete game archive')
        at += bytesRead
      }
      if ((await handle.stat()).size !== size || hash(bytes) !== digest) throw new Error('Game archive content does not match its digest')
      return bytes
    } finally { await handle.close() }
  }

  async function put(digest, bytes) {
    const target = locate(digest)
    if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > LIMIT || hash(bytes) !== digest)
      throw new Error('Invalid validated game archive')
    await check(true)
    const tmp = path.join(root, '.' + randomUUID() + '.pending')
    const handle = await fs.open(tmp, 'wx', 0o640)
    try {
      try { await handle.writeFile(bytes); await handle.sync() }
      finally { await handle.close() }
      try { await fs.link(tmp, target) }
      catch (error) {
        if (error.code !== 'EEXIST') throw error
        await verified(digest, bytes.length)
      }
    } finally { await fs.unlink(tmp) }
  }

  async function readArchive(digest, size, project) {
    if (openArchives >= maxOpenArchives) throw new Error('Game archive reader is busy')
    openArchives++
    try {
      await check()
      return await project(await verified(digest, size))
    } finally { openArchives-- }
  }

  return { check, put,
    read:(digest,size,name,bytes)=>readArchive(digest,size,data=>readEntry(data,name,bytes)),
    bundle:(digest,size)=>readArchive(digest,size,data=>parsePackage(data,{forBundle:true})) }
}

module.exports = { makeArchiveStore }
