const mongoose = require('mongoose')

const schema = new mongoose.Schema({
  kind: { type: String, enum: ['role', 'action'], required: true },
  digest: { type: String, required: true, unique: true },
  name: { type: String, required: true },
  roleId: { type: String, required: true },
  importedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', immutable: true, select: false },
  source: { type: String, enum: ['ai-studio'], immutable: true, select: false },
  manifest: mongoose.Schema.Types.Mixed,
  frameWidth: Number,
  frameHeight: Number,
  frameCount: Number,
  frameMs: Number,
  files: [{ _id: false, name: String, filename: String, bytes: Number, sha256: String }],
  hidden: { type: Boolean, default: false },
  deleting: { type: Boolean, default: false },
}, { timestamps: true })
schema.index({ kind: 1, deleting: 1, _id: -1 })
schema.index({ roleId: 1, kind: 1 })

module.exports = mongoose.model('PetPublicAsset', schema)
