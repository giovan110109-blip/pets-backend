const mongoose = require('mongoose')

const schema = new mongoose.Schema({
  _id: String,
  // 顺序保留旧会话 admin/pet 两个发送槽位，与桌宠角色无关。
  memberIds: {
    type: [{ type: mongoose.Schema.Types.ObjectId, ref: 'User' }],
    validate: (ids) => ids.length === 2 && String(ids[0]) !== String(ids[1]),
    required: true,
  },
  threadKey: { type: String, required: true, unique: true },
  active: { type: Boolean, default: true },
}, { timestamps: true, versionKey: false })

schema.index({ memberIds: 1, active: 1 })

module.exports = mongoose.model('PetRelationship', schema)
