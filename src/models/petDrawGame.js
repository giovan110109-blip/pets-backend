const mongoose = require('mongoose')

const schema = new mongoose.Schema({
  _id: { type: String, required: true },
  gameId: { type: String, required: true },
  peerIds: { type: [String], default: undefined },
  groupId: String,
  directScope: String,
  sendHash: String,
  drawerId: { type: String, required: true },
  contestId: String,
  contestHistory: { type: [mongoose.Schema.Types.Mixed], default: undefined },
  competition: mongoose.Schema.Types.Mixed,
  nextTurn: mongoose.Schema.Types.Mixed,
  endReason: String,
  customTerm: String,
  hint: String,
  termId: { type: String, required: true },
  strokes: { type: [mongoose.Schema.Types.Mixed], required: true },
  eligibleIds: { type: [String], required: true },
  pendingResults: { type: [mongoose.Schema.Types.Mixed], default: undefined },
  archiveMigrated:Boolean,
  archivedGame:String,
  settledAt:Date,
  history: { type: [mongoose.Schema.Types.Mixed], default: undefined },
  scores: { type: [mongoose.Schema.Types.Mixed], default: [] },
  guesses: { type: [mongoose.Schema.Types.Mixed], default: [] },
  correctBy: { type: [String], default: [] },
  version: { type: Number, required: true },
  status: { type: String, enum: ['active', 'revealed', 'cancelled'], required: true },
  updatedAt: { type: Date, required: true },
}, { versionKey: false })

schema.index({directScope:-1,gameId:-1},{partialFilterExpression:{directScope:{$type:'string'}}})
schema.index({ eligibleIds: 1, status: 1, updatedAt: -1 })
schema.index({ 'pendingResults.audience':1 },{ sparse:true })
module.exports = mongoose.model('PetDrawGame', schema)
