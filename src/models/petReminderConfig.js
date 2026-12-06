const mongoose = require('mongoose')

const schema = new mongoose.Schema({
  _id: String,
  revision: { type: Number, required: true },
  rules: { type: [mongoose.Schema.Types.Mixed], required: true },
}, { timestamps: true, versionKey: false })

module.exports = mongoose.model('PetReminderConfig', schema)
