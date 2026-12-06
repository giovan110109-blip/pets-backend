const mongoose = require('mongoose')

const schema = new mongoose.Schema({
  _id: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  code: { type: String, required: true, unique: true },
}, { versionKey: false })

module.exports = mongoose.model('PetFriendCode', schema)
