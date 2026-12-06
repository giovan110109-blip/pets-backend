const mongoose = require('mongoose')

const schema = new mongoose.Schema({
  _id: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  roleKey: { type: String, required: true },
}, { timestamps: true, versionKey: false })

module.exports = mongoose.model('PetActiveRole', schema)
