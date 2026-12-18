const mongoose = require('mongoose')

const schema = new mongoose.Schema({
  _id: { type: String, required: true },
  gameId: { type: String, required: true },
  peerIds: { type: [String], default: undefined },
  groupId: String,
  drawerId: { type: String, required: true },
  termId: { type: String, required: true },
  strokes: { type: [mongoose.Schema.Types.Mixed], required: true },
  eligibleIds: { type: [String], required: true },
  scores: { type: [mongoose.Schema.Types.Mixed], default: [] },
  guesses: { type: [mongoose.Schema.Types.Mixed], default: [] },
  correctBy: { type: [String], default: [] },
  version: { type: Number, required: true },
  status: { type: String, enum: ['active', 'revealed', 'cancelled'], required: true },
  updatedAt: { type: Date, required: true },
}, { versionKey: false })

schema.index({ eligibleIds: 1, status: 1, updatedAt: -1 })
module.exports = mongoose.model('PetDrawGame', schema)
