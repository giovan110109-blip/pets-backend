const path = require('node:path')
const { readFile } = require('node:fs/promises')
const { createHash } = require('node:crypto')
const PetQuickReminderCatalog = require('../models/petQuickReminderCatalog')
const PetActiveRole = require('../models/petActiveRole')
const PetQuickReminderAction = require('../models/petQuickReminderAction')
const PetPublicAsset = require('../models/petPublicAsset')
const PetRoleReminderPreference = require('../models/petRoleReminderPreference')
const { HttpError } = require('../utils/response')

const BASE_PATH = '/api/pets/quick-reminders'
const SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/
const CATALOG_ID = 'official'
const CELL_WIDTH = 192
const CELL_HEIGHT = 208
const COLUMNS = 8
const RENDER_WIDTH = 152

// 仅从固定文件和已验证上传的数据库记录读取素材，不接受客户端指定的路径或 URL。
const ACTIONS = new Map([['jingjing-coffee-v1', {
  roleKey: 'jingjing', label: '婧婧 · 喝咖啡', cellWidth: 192, cellHeight: 208, columns: 8, safeRenderWidth: 152,
  motion: { row: 0, frames: [0, 1, 2, 3, 4, 5, 6, 7], delayMs: [220, 300, 220, 550, 270, 550, 360, 440], loop: false },
}]])
const DEFAULT_ITEMS = [{ id: 'coffee', label: '喝咖啡', text: '喝杯咖啡，歇一会儿吧 ☕', enabled: true, actionIds: ['jingjing-coffee-v1'] }]
const isSlug = (value) => typeof value === 'string' && SLUG.test(value)

async function getCatalog() {
  const current = await PetQuickReminderCatalog.findById(CATALOG_ID).lean()
  return { revision: current?.revision ?? 0, items: current?.items ?? DEFAULT_ITEMS }
}

async function listOfficialReminders(recipientId) {
  const [{ revision, items }, active, options] = await Promise.all([
    getCatalog(), recipientId ? PetActiveRole.findById(recipientId).lean() : null, listActionOptions(),
  ])
  const config = active ? await PetRoleReminderPreference.findById(prefKey(recipientId, active.roleKey)).lean() : null
  const hidden = new Set((config?.items || []).filter((item) => item.hidden).map(({ id }) => id))
  const allowed = new Set(options.filter((action) => action.roleKey === active?.roleKey).map((action) => action.id))
  return {
    revision,
    items: items.flatMap(({ id, label, text, enabled, actionIds }, order) =>
      enabled && !hidden.has('official-reminder-' + id) && (!actionIds.length || actionIds.some((id) => allowed.has(id))) ? [{ id, label, text, order }] : []),
  }
}

const ROLE_MOTIONS = new Map([
  ['motion-water', ['water', '喝水', '喝水啦']],
  ['motion-stretch', ['stretch', '伸展', '起来动一动啦']],
  ['motion-look-away', ['look-away', '休息眼睛', '休息一下眼睛']],
  ['motion-lunch', ['lunch', '吃饭', '去吃饭啦']],
  ['motion-end-of-day', ['end-of-day', '下班', '准备下班啦']],
])
const BUILTIN_ROLES = new Set(['chibi-glasses', 'jingjing', 'xingjiuqi'])
const PUBLIC_ROLE = /^public-[a-f0-9]{32}$/
const PUBLIC_ACTION = /^public-action-([a-f0-9]{24})$/
const OFFICIAL_REMINDER = /^official-reminder-([a-z0-9][a-z0-9-]{0,45})$/
const MAX_EXTENSIONS = 24
const MAX_SETTINGS = ROLE_MOTIONS.size + 2 * MAX_EXTENSIONS
const isRoleReminder = (id) => typeof id === 'string' &&
  (ROLE_MOTIONS.has(id) || PUBLIC_ACTION.test(id) || OFFICIAL_REMINDER.test(id))
const isRecord = (value) => value && typeof value === 'object' && !Array.isArray(value)
const prefKey = (userId, roleKey) => String(userId) + ':' + roleKey

async function roleInfo(roleKey) {
  if (BUILTIN_ROLES.has(roleKey)) return {
    frameWidth: CELL_WIDTH, frameHeight: CELL_HEIGHT,
    motions: Object.fromEntries([...ROLE_MOTIONS.values()].map(([motion]) => [motion, true])),
  }
  if (!PUBLIC_ROLE.test(roleKey || '')) return null
  const row = await PetPublicAsset.findOne({ kind: 'role', roleId: roleKey, deleting: false })
    .select('manifest.motions frameWidth frameHeight').lean()
  if (!row) return null
  return { frameWidth: row.frameWidth, frameHeight: row.frameHeight, motions: row.manifest?.motions || {} }
}

async function roleLegacyOptions(roleKey) {
  if (!BUILTIN_ROLES.has(roleKey)) return []
  const [{ items }, options] = await Promise.all([getCatalog(), listActionOptions()])
  const allowed = new Set(options.filter((action) => action.roleKey === roleKey).map((action) => action.id))
  const seen = new Set()
  return items.flatMap((item) => {
    const id = 'official-reminder-' + item.id
    if (!item.enabled || !OFFICIAL_REMINDER.test(id) || seen.has(id)) return []
    const actionId = item.actionIds.find((id) => allowed.has(id))
    if (!actionId) return []
    seen.add(id)
    return [{ id, label: item.label, text: item.text, actionId }]
  }).slice(0, MAX_EXTENSIONS)
}

async function defaultOptions(roleKey, role) {
  const standard = [...ROLE_MOTIONS].flatMap(([id, [motion, label, text]]) =>
    Object.hasOwn(role.motions, motion) ? [{ id, label, text, motion }] : [])
  return [...standard, ...await roleLegacyOptions(roleKey)]
}

async function compatibleAssets(roleKey, role, actionIds) {
  if (!actionIds.length || !Number.isInteger(role.frameWidth) || !Number.isInteger(role.frameHeight)) return []
  return PetPublicAsset.find({
    _id: { $in: actionIds }, kind: 'action', hidden: { $ne: true }, roleId: roleKey, deleting: false,
    frameWidth: role.frameWidth, frameHeight: role.frameHeight,
  }).select('name').lean()
}

async function listRoleOptions(recipientId) {
  const active = recipientId ? await PetActiveRole.findById(recipientId).lean() : null
  const roleKey = active?.roleKey
  const role = await roleInfo(roleKey)
  if (!role) return { roleKey: null, items: [] }
  const [defaults, config] = await Promise.all([
    defaultOptions(roleKey, role), PetRoleReminderPreference.findById(prefKey(recipientId, roleKey)).lean(),
  ])
  const saved = new Map((config?.items || []).map((item, index) => [item.id, { ...item, rank: index }]))
  const enabledActions = [...saved.values()].flatMap((item) => {
    const assetId = PUBLIC_ACTION.exec(item.id)?.[1]
    return !item.hidden && assetId ? [assetId] : []
  })
  const extensions = (await compatibleAssets(roleKey, role, enabledActions)).map((row) => ({
    id: 'public-action-' + row._id, label: row.name, text: row.name, assetId: String(row._id),
  }))
  const items = [...defaults, ...extensions].filter((item) => !saved.get(item.id)?.hidden)
    .map((item, index) => ({
      ...item, label: saved.get(item.id)?.label || item.label, order: saved.get(item.id)?.rank ?? saved.size + index,
    }))
    .sort((a, b) => a.order - b.order)
    .map((item, order) => ({ ...item, order }))
  return { roleKey, items }
}

async function listRoleReminders(recipientId) {
  const { roleKey, items } = await listRoleOptions(recipientId)
  const publicItem = ({ id, label, text, order }) => ({ id, label, text, order })
  return { roleKey, motions: items.filter((item) => !item.assetId).map(publicItem),
    extensions: items.filter((item) => item.assetId).map(publicItem) }
}

async function resolveRoleReminder(recipientId, expectedRole, id, text) {
  const { roleKey, items } = await listRoleOptions(recipientId)
  if (roleKey !== expectedRole) return null
  const item = items.find((entry) => entry.id === id)
  if (!item) return null
  const action = item.actionId ? { roleKey, id: item.actionId, manifestPath: BASE_PATH + '/actions/' + item.actionId + '/manifest' }
    : { id, roleKey, ...(item.motion ? { motion: item.motion } : { assetId: item.assetId }) }
  return { text, action }
}

async function setActiveRole(userId, roleKey, source) {
  if (!isSlug(roleKey) || (source !== undefined && !['selection', 'bootstrap'].includes(source))) {
    throw new HttpError('角色标识无效', 400)
  }
  if (source !== undefined && roleKey !== 'local-custom' && !await roleInfo(roleKey)) throw new HttpError('角色不可用', 404)
  const selection = source === 'selection'
  try {
    const active = await PetActiveRole.findOneAndUpdate({ _id: userId },
      selection ? { $set: { roleKey } } : { $setOnInsert: { roleKey } }, { upsert: true, new: true, timestamps: selection }).lean()
    return { roleKey: active.roleKey }
  } catch (error) {
    if (error.code !== 11000) throw error
    // 两台设备首次启动可以竞争初始化，但明确切换角色不能被启动上报覆盖。
    const active = selection
      ? await PetActiveRole.findByIdAndUpdate(userId, { $set: { roleKey } }, { new: true }).lean()
      : await PetActiveRole.findById(userId).lean()
    if (!active) throw error
    return { roleKey: active.roleKey }
  }
}

async function getRolePreferences(userId, roleKey, input) {
  const role = await roleInfo(roleKey)
  if (!role) throw new HttpError('角色不可用或不支持好友提醒', 404)
  const _id = prefKey(userId, roleKey)
  const [defaults, saved] = await Promise.all([
    defaultOptions(roleKey, role), PetRoleReminderPreference.findById(_id).lean(),
  ])
  const publicDefaults = defaults.map(({ id, label, text }, order) => ({ id, label, text, order }))
  const response = (config) => ({ roleKey, items: config?.items || [], revision: config?.revision ?? 0, defaults: publicDefaults })
  if (input === undefined) return response(saved)
  const conflict = () => new HttpError('角色提醒设置已在另一台设备更新，请刷新后重试', 409)
  if (!isRecord(input) || Object.keys(input).some((key) => key !== 'revision' && key !== 'items') ||
      !Number.isSafeInteger(input.revision) || input.revision < 0 ||
      !Array.isArray(input.items) || input.items.length > MAX_SETTINGS) throw new HttpError('角色提醒设置无效', 400)
  if (input.revision !== (saved?.revision ?? 0)) throw conflict()
  const alreadySaved = new Set((saved?.items || []).map(({ id }) => id))
  const defaultIds = new Set(defaults.map(({ id }) => id))
  const entered = new Set()
  const items = input.items.map((item) => {
    if (!isRecord(item) || Object.keys(item).some((key) => !['id', 'label', 'hidden'].includes(key)) ||
        !isRoleReminder(item.id) || entered.has(item.id) ||
        (item.hidden !== undefined && typeof item.hidden !== 'boolean') ||
        (item.label !== undefined && (typeof item.label !== 'string' || !item.label.trim() ||
          [...item.label.trim()].length > 24 || /[\u0000-\u001f\u007f]/.test(item.label)))) {
      throw new HttpError('角色提醒选项无效', 400)
    }
    if (!PUBLIC_ACTION.test(item.id) && !defaultIds.has(item.id) && !alreadySaved.has(item.id)) {
      throw new HttpError('该角色没有对应的提醒动作', 400)
    }
    entered.add(item.id)
    return { id: item.id, ...(item.label === undefined ? {} : { label: item.label.trim() }),
      ...(item.hidden === undefined ? {} : { hidden: item.hidden }) }
  })
  const extensions = items.filter(({ id }) => PUBLIC_ACTION.test(id))
  if (extensions.length > MAX_EXTENSIONS) throw new HttpError('每个角色最多设置 24 个额外提醒', 400)
  const previouslyOpen = new Set((saved?.items || []).filter((item) => !item.hidden).map(({ id }) => id))
  const newAssets = extensions.flatMap(({ id, hidden }) =>
    (hidden ? alreadySaved.has(id) : previouslyOpen.has(id)) ? [] : [PUBLIC_ACTION.exec(id)[1]])
  if ((await compatibleAssets(roleKey, role, newAssets)).length !== newAssets.length) {
    throw new HttpError('额外提醒未上架或未绑定到该角色', 400)
  }
  try {
    const config = await PetRoleReminderPreference.findOneAndUpdate({ _id, revision: input.revision },
      { $set: { items, revision: input.revision + 1 } }, { new: true, upsert: !saved, runValidators: true }).lean()
    if (!config) throw conflict()
    return response(config)
  } catch (error) {
    if (error.code === 11000) throw conflict()
    throw error
  }
}

async function resolveOfficialReminder({ reminderId, recipientId }) {
  if (!isSlug(reminderId)) return null
  const { items } = await getCatalog()
  const item = items.find((item) => item.id === reminderId && item.enabled)
  if (!item) return null
  const [active, options] = await Promise.all([PetActiveRole.findById(recipientId).lean(), listActionOptions()])
  const config = active ? await PetRoleReminderPreference.findById(prefKey(recipientId, active.roleKey)).lean() : null
  if (config?.items.some(({ id, hidden }) => hidden && id === 'official-reminder-' + reminderId)) return null
  const allowed = new Set(options.filter((action) => action.roleKey === active?.roleKey).map((action) => action.id))
  const id = item.actionIds.find((id) => allowed.has(id))
  // 旧客户端也不能在收件人换角色或动作下架后发出旧选项；纯文字官方项不受角色限制。
  if (item.actionIds.length && !id) return null
  // 角色上报可能来自另一台设备；接收端还要按当前本地角色校验，不匹配时只展示文本。
  return {
    text: item.text,
    action: id ? { id, roleKey: active.roleKey, manifestPath: `${BASE_PATH}/actions/${id}/manifest` } : null,
  }
}

async function listActionOptions() {
  const uploaded = await PetQuickReminderAction.find({}).select('roleKey label').sort('createdAt').lean()
  return [
    ...Array.from(ACTIONS, ([id, { roleKey, label }]) => ({ id, roleKey, label })),
    ...uploaded.map(({ _id, roleKey, label }) => ({ id: _id, roleKey, label })),
  ]
}

async function getOfficialAction(userId, id) {
  if (!isSlug(id)) throw new HttpError('官方动作不存在或当前不可用', 404)
  const [active, catalog] = await Promise.all([PetActiveRole.findById(userId).lean(), getCatalog()])
  if (!active || !catalog.items.some((item) => item.enabled && item.actionIds.includes(id))) {
    throw new HttpError('官方动作不存在或当前不可用', 404)
  }
  const stock = ACTIONS.get(id)
  const uploaded = stock ? null : await PetQuickReminderAction.findById(id).select('+sheet')
  const action = stock || uploaded
  if (!action || active.roleKey !== action.roleKey) throw new HttpError('官方动作不存在或当前不可用', 404)
  const sheet = uploaded ? Buffer.from(uploaded.sheet) : await readFile(path.join(__dirname, '../assets/pet-quick-reminders', id + '.webp')).catch((error) => {
    if (error.code !== 'ENOENT') throw error
    throw new HttpError('官方动作素材不可用', 404)
  })
  const manifest = {
    id, roleKey: action.roleKey, sheetPath: `${BASE_PATH}/actions/${id}/sheet.webp`,
    cellWidth: CELL_WIDTH, cellHeight: CELL_HEIGHT, columns: COLUMNS, safeRenderWidth: RENDER_WIDTH,
    sha256: uploaded?.sha256 || createHash('sha256').update(sheet).digest('hex'),
    motion: stock?.motion || { row: 0, frames: Array.from({ length: uploaded.frameCount }, (_, i) => i), delayMs: uploaded.delayMs, loop: false },
  }
  return { manifest, sheet }
}

module.exports = { BASE_PATH, listOfficialReminders, listRoleReminders, isRoleReminder, setActiveRole, getRolePreferences, resolveOfficialReminder, resolveRoleReminder, getOfficialAction }
