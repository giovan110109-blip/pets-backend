const mongoose = require('mongoose')

const schema = new mongoose.Schema({
  thread: { type: String, required: true },
  sender: { type: String, enum: ['admin', 'pet'], required: true },
  clientId: { type: String, required: true },
  gameId: String,
  gameResult: Boolean,
  gameOutcome: String,
  gameGuess: String,
  gameTerm: String,
  gameBoard: { type: new mongoose.Schema({ moves: [Number], line: [Number] }, { _id: false }), default: undefined },
  gameKind: { type: String, enum: ['gomoku', 'draw'] },
  kind: { type: String, enum: ['text', 'heart', 'reminder', 'knock', 'football'], required: true },
  footballRequestId: String,
  footballReplyTo: mongoose.Schema.Types.ObjectId,
  text: String,
  preset: String,
  gameNotice: Boolean,
  reminderId: String,
  reminderAction: {
    type: new mongoose.Schema({ id: String, roleKey: String, manifestPath: String, motion: String, assetId: String }, { _id: false }),
    default: undefined,
  },
  social: {
    type: new mongoose.Schema({
      type: String,
      roleId: String,
      layoutVersion: Number,
      friendshipRevision: Number,
      favoriteSlots: { type: [String], enum: ['pet','admin'], default: undefined },
      pose: String,
      status: String,
      expiresAt: Date,
      finishedAt: Date,
      partnerRoleId: String,
      partnerPose: String,
      roleFrame: String,
      partnerFrame: String,
      visitArt: { type: String, select: false },
      hasVisitArt: Boolean,
    }, { _id: false }),
    default: undefined,
  },
  senderName: String,
  createdAt: { type: Date, required: true },
  recalledAt: Date,
  replyTo: mongoose.Schema.Types.ObjectId,
  confirmedAt: Date,
  receivedAt: { type: Date, default: null },
  readAt: { type: Date, default: null },
}, { versionKey: false })

schema.index({ thread: 1, sender: 1, clientId: 1 }, { unique: true })
schema.index({ thread: 1, _id: -1 })
schema.index({ thread: 1, sender: 1, receivedAt: 1, _id: 1 })
schema.index({ thread: 1, sender: 1, readAt: 1, _id: 1 })
schema.index({ thread: 1, sender: 1, kind: 1, createdAt: -1, _id: -1 })

schema.index({ thread: 1, confirmedAt: -1, _id: -1 }, { partialFilterExpression: { confirmedAt: { $exists: true } } })

schema.index({ thread: 1, _id: -1 }, { name: 'pet_social_history', partialFilterExpression: { 'social.type': { $exists: true } } })
schema.index({ thread: 1, sender: 1, 'social.type': 1, createdAt: -1, _id: -1 }, { partialFilterExpression: { 'social.type': 'visit' } })

module.exports = mongoose.model('PetChatMessage', schema)
