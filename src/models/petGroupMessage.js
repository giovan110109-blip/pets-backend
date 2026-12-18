const mongoose = require('mongoose')

const schema = new mongoose.Schema({
  groupId: { type: mongoose.Schema.Types.ObjectId, required: true },
  senderId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  senderName: { type: String, required: true },
  clientId: { type: String, required: true },
  seq: { type: Number, required: true },
  text: { type: String, required: true, maxlength: 500 },
  gameId: String,
  gameResult: Boolean,
  gameOutcome: String,
  gameLeader: String,
  gameKind: { type: String, enum: ['gomoku', 'draw'] },
  kind: { type: String, enum: ['reminder'], default: undefined },
  mentionAll: { type: Boolean, default: undefined },
  mentionIds: { type: [mongoose.Schema.Types.ObjectId], default: undefined },
  createdAt: { type: Date, required: true },
  recalledAt: Date,
  replyTo: mongoose.Schema.Types.ObjectId,
  receivedBy: [{ type: mongoose.Schema.Types.ObjectId, ref: 'User' }],
  readBy: [{ type: mongoose.Schema.Types.ObjectId, ref: 'User' }],
}, { versionKey: false })

schema.index({ groupId: 1, senderId: 1, clientId: 1 }, { unique: true })
schema.index({ groupId: 1, seq: -1 }, { unique: true })

module.exports = mongoose.model('PetGroupMessage', schema)
