const mongoose = require('mongoose')

const item = new mongoose.Schema({
  id: { type: String, required: true },
  label: { type: String, required: true },
  text: { type: String, required: true },
  enabled: { type: Boolean, required: true },
  actionIds: { type: [String], default: [] },
}, { _id: false })

const schema = new mongoose.Schema({
  _id: String,
  revision: { type: Number, required: true },
  items: { type: [item], default: [] },
}, { timestamps: true, versionKey: false })

module.exports = mongoose.model('PetQuickReminderCatalog', schema)
