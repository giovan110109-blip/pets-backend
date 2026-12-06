const mongoose = require('mongoose')

const schema = new mongoose.Schema({
  _id: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  bio: { type: String, default: '', validate: (bio) => [...bio].length <= 120 },
}, { timestamps: true, versionKey: false })

module.exports = mongoose.model('PetPublicProfile', schema)
