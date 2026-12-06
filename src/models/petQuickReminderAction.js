const mongoose = require('mongoose')

const schema = new mongoose.Schema({
  _id: String,
  roleKey: { type: String, required: true },
  label: { type: String, required: true },
  frameCount: { type: Number, required: true },
  delayMs: { type: Number, required: true },
  sha256: { type: String, required: true },
  sheet: { type: Buffer, required: true, select: false },
}, { timestamps: true, versionKey: false })

module.exports = mongoose.model('PetQuickReminderAction', schema)
