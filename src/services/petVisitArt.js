const sharp = require('sharp')
const { HttpError } = require('../utils/response')
const PREFIX = 'data:image/webp;base64,'
const MAX_VISIT_ART_BYTES = 360_000
const MAX_ENCODED = Math.ceil(MAX_VISIT_ART_BYTES / 3) * 4
const OLD_RECEIVER_MAX_ENCODED = 240_000
const CELL_W = 192, CELL_H = 208, COLS = 4, ROWS = 3
const width = CELL_W * COLS, height = CELL_H * ROWS
const pixels = width * height

async function validateVisitArt(value) {
  try {
    if (typeof value !== 'string' || !value.startsWith(PREFIX) || value.length > PREFIX.length + MAX_ENCODED) throw new Error()
    const encoded = value.slice(PREFIX.length)
    const bytes = Buffer.from(encoded, 'base64')
    if (bytes.length > MAX_VISIT_ART_BYTES || bytes.toString('base64') !== encoded) throw new Error()
    const image = sharp(bytes, { limitInputPixels: pixels, failOn: 'warning' })
    const meta = await image.metadata()
    if (meta.format !== 'webp' || meta.width !== width || meta.height !== height || !meta.hasAlpha || (meta.pages || 1) !== 1) throw new Error()
    const raw = await image.toColourspace('srgb').ensureAlpha().raw().toBuffer()
    if (raw.length !== pixels * 4) throw new Error()
    for (let row = 0; row < ROWS; row++) for (let col = 0; col < COLS; col++) {
      let transparent = false, visible = false
      for (let y = 0; y < CELL_H && !(visible && transparent); y++) {
        let i = (((row * CELL_H + y) * width) + col * CELL_W) * 4 + 3
        for (let x = 0; x < CELL_W && !(visible && transparent); x++, i += 4) {
          transparent ||= raw[i] === 0
          visible ||= raw[i] > 24
        }
      }
      if (!visible || !transparent) throw new Error()
    }
    // No metadata or uploaded bitstream is served back; store a clean bounded copy.
    let fallback
    for (const quality of [86, 68, 48]) {
      const clean = await sharp(raw, { raw: { width, height, channels: 4 } })
        .webp({ quality, alphaQuality: 100 }).toBuffer()
      const switched = clean.toString('base64')
      // Prefer the existing playback limit so older receivers get animation too.
      if (switched.length <= OLD_RECEIVER_MAX_ENCODED) return switched
      if (!fallback && switched.length <= MAX_ENCODED) fallback = switched
    }
    if (fallback) return fallback
    throw new Error()
  } catch {
    throw new HttpError('串门动作素材无效，请重新发送', 400)
  }
}

module.exports = { validateVisitArt, MAX_VISIT_ART_BYTES }
