require('dotenv').config()
const mongoose = require('mongoose')
const sharp = require('sharp')
const { isAbsolute } = require('node:path')
const { access } = require('node:fs/promises')
const { constants } = require('node:fs')
const { makeAssetReader } = require('./services/petPublicAssetReader')
const logger = require('./utils/logger')
const { createApp } = require('./app')
const { canaryBindHost } = require('./utils/canaryBind')

async function start(env = process.env) {
  const { PETS_MONGO_URI: uri, PETS_FILES_DIR: dir } = env
  const publicBase = (env.PETS_FILES_PUBLIC_PATH || '/uploads/files').replace(/\/+$/, '')
  const port = Number(env.PORT ?? '8999')
  const host = await canaryBindHost(env.PETS_CANARY_BIND_ALIAS, env.HOST || '127.0.0.1')
  const business = env.PETS_BUSINESS_ENABLED === '1'
  const releases = env.PETS_RELEASES_ENABLED === '1'
  const gamePlugins = business && env.PETS_GAME_PLUGINS_ENABLED === '1'
  const gamePluginAdmin = business && env.PETS_GAME_PLUGIN_ADMIN_ENABLED === '1'
  const gamePluginArchiveDir = env.PETS_GAME_PLUGIN_ARCHIVE_DIR
  const pluginArchive = gamePlugins || gamePluginAdmin ? require('./services/gamePlugins/archive').makeArchiveStore(gamePluginArchiveDir) : null
  if (releases && (!business || !env.PET_RELEASES_DIR || !isAbsolute(env.PET_RELEASES_DIR))) {
    throw new Error('release mode requires explicit shared release directory and business mode')
  }
  if (business) {
    if (!env.PETS_AUTHORITY_PRODUCT_TOKEN || !env.UPLOAD_FILES_DIR || env.UPLOAD_FILES_DIR !== dir) {
      throw new Error('business mode requires original authority and shared upload directory')
    }
    require('./services/petAccountService').configureAuthority(env)
  }
  if (!uri || !dir || !isAbsolute(dir) || !publicBase.startsWith('/') || publicBase.startsWith('//') ||
      !/^\/[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*$/.test(publicBase) || !Number.isInteger(port) || port < 0 || port > 65535) throw new Error('configuration error')
  const db = await mongoose.connect(uri, {
    autoIndex: false, autoCreate: false, bufferCommands: false, maxPoolSize: 10, serverSelectionTimeoutMS: 3500,
  })
  try {
    const checkReady = async () => {
      await access(dir, constants.R_OK | constants.X_OK)
      if (pluginArchive) await pluginArchive.check(true)
      await db.connection.db.command({ ping: 1 }, { timeoutMS: 2000 })
    }
    await checkReady()
    const reader = makeAssetReader({ model: require('./models/petPublicAsset'), dir, publicPath: (file) => publicBase + '/' + file, sharp })
    const server = await new Promise((resolve, reject) => {
      const instance = createApp({ reader, checkReady, business, releases, gamePlugins, gamePluginAdmin, gamePluginAssetOrigin:env.GIOVAN_GAME_PLUGIN_ASSET_ORIGIN, gamePluginArchiveDir, publicBase }).listen(port, host)
      instance.once('listening', () => resolve(instance)).once('error', reject)
    })
    const stopPush = business ? require('./services/petChatWebSocket').startPetChatWebSocket(server) : () => {}
    return { server, db, stopPush }
  } catch (error) { await db.disconnect(); throw error }
}
if (require.main === module) {
  start().then(({ server, db, stopPush }) => {
    logger.info('Pets catalog ready on port ' + server.address().port)
    let closing = false
    const stop = () => {
      if (closing) return
      closing = true
      stopPush()
      server.close(() => db.disconnect().catch(() => { process.exitCode = 1 }))
    }
    process.once('SIGTERM', stop)
    process.once('SIGINT', stop)
  }).catch(() => {
    logger.error('Pets catalog failed to start; check MongoDB, port and shared file directory configuration.')
    process.exitCode = 1
  })
}
module.exports = { start }
