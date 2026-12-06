const mongoose = require('mongoose')

const member = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  joinedAfter: { type: Number, required: true },
}, { _id: false })

const invitation = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  inviterId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  status: { type: String, enum: ['pending', 'accepted', 'rejected', 'cancelled'], required: true },
  createdAt: { type: Date, required: true },
  expiresAt: { type: Date, required: true },
  respondedAt: Date,
})

const schema = new mongoose.Schema({
  name: { type: String, required: true, trim: true, validate: (name) => [...name].length <= 40 },
  ownerId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  members: { type: [member], default: [] },
  invitations: { type: [invitation], default: [] },
  lastSeq: { type: Number, default: 0 },
  membershipRevision: { type: Number, default: 0 },
}, { timestamps: true, versionKey: false })

schema.index({ 'members.userId': 1 })
schema.index({ 'invitations.userId': 1 })
schema.index({ 'invitations._id': 1 })

module.exports = mongoose.model('PetChatGroup', schema)
