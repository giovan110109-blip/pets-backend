const mongoose = require('mongoose')

// Read-only projection of the existing user collection. No password, session or account writes.
const schema = new mongoose.Schema({
  username: String, nickname: String, avatar: String, status: String,
  roleIds: [mongoose.Schema.Types.ObjectId],
}, { collection: 'users', autoCreate: false, autoIndex: false })
module.exports = mongoose.model('User', schema)
