const { createHash } = require('node:crypto')

function assetCacheVersion(asset) {
  const files = asset.files
  if (!Array.isArray(files) || !files.length || files.length > 18 ||
      files.some(file => typeof file?.name !== 'string' || !/^[a-f0-9]{64}$/.test(file.sha256) ||
        !Number.isSafeInteger(file.bytes) || file.bytes < 1)) return
  const content = files.map(({ name, bytes, sha256 }) => [name, bytes, sha256]).sort(([a], [b]) => a.localeCompare(b))
  return createHash('sha256').update(JSON.stringify([
    asset.kind, asset.roleId, asset.name, asset.frameWidth, asset.frameHeight,
    asset.frameCount, asset.frameMs, asset.manifest, content,
  ])).digest('hex')
}

module.exports = { assetCacheVersion }
