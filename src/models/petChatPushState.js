const mongoose = require('mongoose')

const event = new mongoose.Schema({
  seq: Number, kind: String, ref: String,
}, { _id: false })
const state = new mongoose.Schema({
  _id: String,
  revision: Number,
  events: [event],
}, { versionKey: false })

module.exports = mongoose.model('PetChatPushState', state)
