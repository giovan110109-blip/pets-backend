const mongoose = require('mongoose')

const item = new mongoose.Schema({
  id: { type: String, required: true },
  label: String,
  hidden: Boolean,
}, { _id: false })

// 主键由已认证的用户 ID 和目标角色 ID 组成，不接受另一个用户 ID 作为请求参数。
const schema = new mongoose.Schema({
  _id: String,
  revision: { type: Number, required: true },
  items: { type: [item], default: [] },
}, { timestamps: true, versionKey: false })

module.exports = mongoose.model('PetRoleReminderPreference', schema)
