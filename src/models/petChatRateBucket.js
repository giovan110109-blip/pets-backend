const mongoose = require('mongoose')

const entry = new mongoose.Schema({
  key: { type: String, required: true },
  at: { type: Date, required: true },
}, { _id: false })

const schema = new mongoose.Schema({
  _id: String,
  entries: { type: [entry], default: [] },
  retryAfterSeconds: Number,
  expiresAt: { type: Date, expires: 0 },
}, { versionKey: false })

module.exports = mongoose.model('PetChatRateBucket', schema)
