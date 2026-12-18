const sharp = require('sharp')
const Messages = require('../models/petChatMessage')
const User = require('../models/user')
const friends = require('./petFriendService')
const { assertProductAccess } = require('./petAccountService')
const rateLimit = require('./petChatRateLimit')
const push = require('./petChatPushService')
const { HttpError } = require('../utils/response')
const { validateVisitArt } = require('./petVisitArt')

const BUILTIN_ROLES = new Set(['xingjiuqi', 'jingjing', 'chibi-glasses'])
const CUSTOM_ROLE = 'local-custom'
const FRAME_PREFIX = 'data:image/png;base64,'
const FRAME_BYTES = 192 * 208 * 4
const POSES = new Set(['idle', 'cheer', 'loveYou', 'shy'])
const VISIT_WINDOW = 120_000
const INVITATION_WINDOW = 24 * 60 * 60 * 1_000
const PAGE_SIZE = 30
const OBJECT_ID = /^[a-f0-9]{24}$/i
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i
const OUTCOME = { accept: 'accepted', reject: 'rejected', cancel: 'cancelled' }
const slotFor = (pair, userId) => String(pair.memberIds[0]) === String(userId) ? 'admin' : 'pet'

async function peerAllowed(peer) {
  try {
    await assertProductAccess(peer)
    return true
  } catch (error) {
    if (error instanceof HttpError && error.status === 403) return false
    throw error
  }
}

async function getScope(user, thread) {
  if (typeof thread !== 'string' || !thread) throw new HttpError('请指定好友会话', 400)
  const pair = await friends.getConversation(user._id, thread)
  if (!pair) throw new HttpError('会话不存在或当前账号没有权限', 404)
  const peerId = friends.otherMember(pair, user._id)
  const allowed = friends.canSend(pair) && await peerAllowed(await User.findById(peerId).select('status roleIds').lean())
  return { thread, peerId, allowed, revision: pair.revision, sender: slotFor(pair, user._id) }
}

async function photoFrame(roleId, pose, photoVersion, frame) {
  if (!POSES.has(pose) || (photoVersion !== undefined && photoVersion !== 2) ||
      !(BUILTIN_ROLES.has(roleId) || photoVersion === 2 && roleId === CUSTOM_ROLE)) {
    throw new HttpError('合照角色或表情无效', 400)
  }
  if (BUILTIN_ROLES.has(roleId) && frame === undefined) return undefined
  try {
    if (roleId !== CUSTOM_ROLE || typeof frame !== 'string' ||
        frame.length > FRAME_PREFIX.length + 240_000 || !frame.startsWith(FRAME_PREFIX)) throw new Error()
    const encoded = frame.slice(FRAME_PREFIX.length)
    const bytes = Buffer.from(encoded, 'base64')
    if (bytes.toString('base64') !== encoded) throw new Error()
    // 只接收采样好的透明单帧；固定尺寸解码后重编码，不保留原始文件和元数据。
    const image = sharp(bytes, { limitInputPixels: 192 * 208, failOn: 'warning' })
    const meta = await image.metadata()
    if (meta.format !== 'png' || meta.width !== 192 || meta.height !== 208 || !meta.hasAlpha ||
        (meta.pages || 1) !== 1) throw new Error()
    const rgba = await image.toColourspace('srgb').ensureAlpha().raw().toBuffer()
    if (rgba.length !== FRAME_BYTES || !rgba.some((value, index) => index % 4 === 3 && value > 0)) throw new Error()
    const clean = await sharp(rgba, { raw: { width: 192, height: 208, channels: 4 } }).webp({ lossless: true }).toBuffer()
    return clean.toString('base64')
  } catch {
    throw new HttpError('角色单帧无效，请重新预览并确认', 400)
  }
}

function view(row, scope, withFrames = false) {
  const social = row.social
  const basic = { id: String(row._id), conversationId: row.thread, type: social.type,
    mine: row.sender === scope.sender, senderName: row.senderName, createdAt: row.createdAt, roleId: social.roleId }
  if (social.type === 'visit') return { ...basic, canReplay: scope.allowed,
    ...(scope.allowed && social.hasVisitArt && { hasVisitArt: true }),
    ...(withFrames && scope.allowed && social.visitArt && { visitArt: 'data:image/webp;base64,' + social.visitArt }),
    ...(withFrames && scope.allowed && social.roleFrame && { roleFrame: 'data:image/webp;base64,' + social.roleFrame }) }
  // 过期根据服务器时间推导，不必为每条邀请再安排定时任务。
  const status = social.status !== 'pending' ? social.status
    : social.expiresAt <= new Date() ? 'expired' : scope.allowed && social.friendshipRevision === scope.revision ? 'pending' : 'unavailable'
  return { ...basic, pose: social.pose, status, layoutVersion: social.layoutVersion, expiresAt: social.expiresAt,
    favorite: status === 'accepted' && Boolean(social.favoriteSlots?.includes(scope.sender)),
    canExport: status === 'accepted' && scope.allowed,
    ...(social.finishedAt && { finishedAt: social.finishedAt }),
    ...(withFrames && status === 'accepted' && scope.allowed && {
      ...(social.roleFrame && { roleFrame: 'data:image/webp;base64,' + social.roleFrame }),
      ...(social.partnerFrame && { partnerFrame: 'data:image/webp;base64,' + social.partnerFrame }),
    }),
    ...(social.partnerRoleId && { partnerRoleId: social.partnerRoleId, partnerPose: social.partnerPose }) }
}

async function history(user, { conversationId, before }) {
  if (before !== undefined && (typeof before !== 'string' || !OBJECT_ID.test(before))) throw new HttpError('消息位置无效', 400)
  const scope = await getScope(user, conversationId)
  const rows = await Messages.find({ thread: scope.thread, 'social.type': { $exists: true },
    ...(before && { _id: { $lt: before } }) }).select('-social.roleFrame -social.partnerFrame').sort({ _id: -1 }).limit(PAGE_SIZE + 1).lean()
  return { items: rows.slice(0, PAGE_SIZE).reverse().map((row) => view(row, scope)), more: rows.length > PAGE_SIZE, canInteract: scope.allowed }
}

async function record(user, { conversationId, id }) {
  if (typeof id !== 'string' || !OBJECT_ID.test(id)) throw new HttpError('互动标识无效', 400)
  const scope = await getScope(user, conversationId)
  const row = await Messages.findOne({ _id: id, thread: scope.thread, 'social.type': { $exists: true } })
    .select(scope.allowed ? '+social.visitArt' : '-social.roleFrame -social.partnerFrame').lean()
  if (!row) throw new HttpError('互动不存在', 404)
  return view(row, scope, true)
}

// Return photos only; filters are applied on the server before pagination, not to the current chat page.
async function album(user, { conversationId, before, filter = 'all' }) {
  if (!['all','pending','accepted','favorite'].includes(filter) || before !== undefined && !OBJECT_ID.test(String(before))) throw new HttpError('相册筛选无效', 400)
  const scope = await getScope(user, conversationId)
  const base = { thread:scope.thread, 'social.type':'photo' }
  const match = { ...base, ...(before && {_id:{$lt:before}}) }
  if (filter === 'pending') Object.assign(match, {'social.status':'pending','social.expiresAt':{$gt:new Date()},'social.friendshipRevision':scope.revision})
  if (filter === 'accepted' || filter === 'favorite') match['social.status'] = 'accepted'
  if (filter === 'favorite') match['social.favoriteSlots'] = scope.sender
  if (!scope.allowed && filter === 'pending') return {items:[],more:false,canInteract:false}
  const rows = await Messages.find(match).select('-social.roleFrame -social.partnerFrame').sort({_id:-1}).limit(17).lean()
  return {items:rows.slice(0,16).map(row=>view(row,scope)),more:rows.length>16,canInteract:scope.allowed}
}
async function albumCount(user, {conversationId}) {
  const scope=await getScope(user,conversationId)
  return {count:await Messages.countDocuments({thread:scope.thread,'social.type':'photo','social.status':'accepted'})}
}
async function favorite(user,id,{conversationId,enabled}) {
  if (typeof enabled!=='boolean' || !OBJECT_ID.test(String(id))) throw new HttpError('收藏参数无效',400)
  const scope=await getScope(user,conversationId)
  if(!scope.allowed) throw new HttpError('当前好友关系不可操作',403)
  const update=enabled?{$addToSet:{'social.favoriteSlots':scope.sender}}:{$pull:{'social.favoriteSlots':scope.sender}}
  const row=await Messages.findOneAndUpdate({_id:id,thread:scope.thread,'social.type':'photo','social.status':'accepted'},update,{new:true}).select('-social.roleFrame -social.partnerFrame').lean()
  if(!row) throw new HttpError('只能收藏双方确认的合照',409)
  return view(row,scope)
}

async function recent(user) {
  const pairs = (await friends.listPairs(user._id)).filter(friends.canSend)
  if (!pairs.length) return { items: [] }
  const byThread = new Map(pairs.map((pair) => [pair.conversationId, slotFor(pair, user._id)]))
  const rows = await Messages.find({
    'social.type': 'visit', createdAt: { $gt: new Date(Date.now() - VISIT_WINDOW) },
    $or: [...byThread].map(([thread, sender]) => ({ thread, sender: sender === 'admin' ? 'pet' : 'admin' })),
  }).select('-social.roleFrame -social.partnerFrame').sort({ createdAt: -1, _id: -1 }).limit(PAGE_SIZE).lean()
  // 没有新串门时不用逐个校验好友的产品权限；只有命中的会话需要查，并重新确认未被移除或拉黑。
  const scopes = new Map(await Promise.all([...new Set(rows.map((row) => row.thread))].map(async (thread) => [thread,
    await getScope(user, thread).catch((error) => {
      if (error instanceof HttpError && error.status === 404) return null
      throw error
    }),
  ])))
  return { items: rows.reverse().filter((row) => scopes.get(row.thread)?.allowed).map((row) => view(row, scopes.get(row.thread))) }
}

async function create(user, type, { conversationId, clientId, roleId, pose, photoVersion, visitVersion, frame, visitArt }) {
  if (typeof clientId !== 'string' || !UUID.test(clientId)) throw new HttpError('客户端消息编号无效', 400)
  const scope = await getScope(user, conversationId)
  if (!scope.allowed) throw new HttpError('当前好友关系不可互动', 403)
  const match = { thread: scope.thread, sender: scope.sender, clientId: clientId.toLowerCase() }
  const modernVisit = visitVersion === 2 || visitVersion === 3
  if (type === 'visit' && (visitVersion !== undefined && !modernVisit ||
      frame !== undefined && (!modernVisit || roleId !== CUSTOM_ROLE) ||
      (visitVersion === 3) !== (visitArt !== undefined) ||
      !(BUILTIN_ROLES.has(roleId) || modernVisit && roleId === CUSTOM_ROLE || roleId === undefined && !modernVisit))) {
    throw new HttpError('串门角色无效，请重新选择', 400)
  }
  const originalRole = type === 'photo' || modernVisit ? roleId : BUILTIN_ROLES.has(roleId) ? roleId : 'xingjiuqi'
  const version = photoVersion ?? 1
  let row = await Messages.findOne(match).lean()
  if (!row) {
    const roleFrame = type === 'photo' ? await photoFrame(roleId, pose, photoVersion, frame)
      : originalRole === CUSTOM_ROLE ? await photoFrame(roleId, 'idle', 2, frame) : undefined
    const thumbnailAnimation = type === 'visit' && visitVersion === 3 ? await validateVisitArt(visitArt) : undefined
    await rateLimit.reserve({ senderId: String(user._id), recipientId: String(scope.peerId), conversationId, clientId: match.clientId, kind: type })
    const current = await getScope(user, conversationId)
    if (!current.allowed) throw new HttpError('当前好友关系不可互动', 403)
    const now = new Date()
    // 和普通聊天共用同一条消息，历史、去重、离线补拉和老版本兼容不会分成两套。
    try {
      row = await Messages.create({ ...match, kind: 'text', createdAt: now,
        text: type === 'visit' ? '送来一朵花 🌸' : '邀请你给桌宠拍张合照，请用新版查看',
        senderName: user.nickname || '桌宠好友',
        social: { type, roleId: originalRole, ...(roleFrame && { roleFrame }),
          ...(thumbnailAnimation && { visitArt: thumbnailAnimation, hasVisitArt: true }), ...(type === 'photo' && {
          pose, status: 'pending', layoutVersion: version, friendshipRevision: current.revision, expiresAt: new Date(now.getTime() + INVITATION_WINDOW),
        }) },
      })
      const recipients = [user._id, scope.peerId]
      await push.publish(recipients, 'direct', row._id)
      await push.publish(recipients, 'social', row._id)
    } catch (error) {
      if (error.code !== 11000) throw error
      row = await Messages.findOne(match).lean()
      if (!row) throw error
    }
  }
  if (row.social?.type !== type || row.social.roleId !== originalRole || (type === 'photo' && (row.social.pose !== pose || row.social.layoutVersion !== version))) {
    throw new HttpError('客户端消息编号已使用', 409)
  }
  return view(row, await getScope(user, conversationId))
}

async function respond(user, id, { conversationId, action, roleId, pose, photoVersion, frame }) {
  if (typeof id !== 'string' || !OBJECT_ID.test(id) || typeof action !== 'string' || !Object.hasOwn(OUTCOME, action)) throw new HttpError('合照回应无效', 400)
  const scope = await getScope(user, conversationId)
  const match = { _id: id, thread: scope.thread, 'social.type': 'photo' }
  const row = await Messages.findOne(match).lean()
  if (!row) throw new HttpError('合照邀请不存在', 404)
  if ((row.sender === scope.sender) !== (action === 'cancel')) throw new HttpError('当前账号不能执行此操作', 403)
  const status = OUTCOME[action]
  if (row.social.status === status) return view(row, scope)
  if (!scope.allowed) throw new HttpError('当前好友关系不可互动', 403)
  if (row.social.friendshipRevision !== scope.revision) return view(row, scope)
  if (status === 'accepted' && row.social.layoutVersion === 2 && photoVersion !== 2) {
    throw new HttpError('请更新桌宠后，用你正在使用的角色拍照', 409)
  }
  if (row.social.status !== 'pending' || row.social.expiresAt <= new Date()) return view(row, scope)
  const partnerFrame = action === 'accept' ? await photoFrame(roleId, pose, photoVersion, frame) : undefined
  // 首次有效回应才会写入；两台电脑同时同意也不会覆盖已经选定的角色和表情。
  const updated = await Messages.findOneAndUpdate({ ...match, 'social.status': 'pending', 'social.friendshipRevision': scope.revision,
    $expr: { $gt: ['$social.expiresAt', '$$NOW'] } }, {
    $set: { 'social.status': status, ...(action === 'accept' && { 'social.partnerRoleId': roleId, 'social.partnerPose': pose,
      ...(photoVersion === 2 && { 'social.layoutVersion': 2 }), ...(partnerFrame && { 'social.partnerFrame': partnerFrame }) }) },
    ...(action !== 'accept' && { $unset: { 'social.roleFrame': 1 } }),
    $currentDate: { 'social.finishedAt': true },
  }, { new: true }).lean()
  if (updated) {
    await push.publish([user._id, scope.peerId], 'social', updated._id)
    return view(updated, scope)
  }
  return view(await Messages.findOne(match).lean(), scope)
}

module.exports = { album, albumCount, favorite, create, history, recent, record, respond }
