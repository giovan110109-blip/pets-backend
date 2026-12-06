const mongoose = require('mongoose')

const schema = new mongoose.Schema({
  _id: String,
  memberIds: [{ type: mongoose.Schema.Types.ObjectId, ref: 'User' }],
  conversationId: { type: String, required: true, unique: true },
  active: { type: Boolean, required: true },
  everAccepted: { type: Boolean, required: true },
  blockedBy: [{ type: mongoose.Schema.Types.ObjectId, ref: 'User' }],
  requestId: mongoose.Schema.Types.ObjectId,
  requestedBy: mongoose.Schema.Types.ObjectId,
  requestStatus: { type: String, enum: ['pending', 'accepted', 'rejected', 'cancelled'] },
  revision: { type: Number, required: true },
}, { timestamps: true, versionKey: false })
schema.index({ memberIds: 1 })
schema.index({ requestId: 1 }, { unique: true, sparse: true })

module.exports = mongoose.model('PetFriendship', schema)
