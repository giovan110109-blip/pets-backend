const mongoose = require('mongoose')
const PetRelationship = require('../models/petRelationship')
const { HttpError } = require('../utils/response')
const { AsyncLocalStorage } = require('node:async_hooks')

const PRODUCT_CODE = 'desktop-pets'
const ID = /^[a-f0-9]{24}$/i
const DESKTOP_TOKEN = /^Bearer pets_[a-f0-9]{64}$/i
const ADMIN_TOKEN = /^Bearer [A-Za-z0-9._~-]{16,1024}$/
const unknown = () => new HttpError('原后端权限服务暂不可用', 503)
const scope = new AsyncLocalStorage()
let settings = Object.freeze({})

function parseOrigin(raw, privatePort) {
  if (!raw) throw new Error('PETS_AUTHORITY_ORIGIN is required for business mode')
  const origin = new URL(raw)
  const internal = origin.hostname === 'pets-gateway-internal' && origin.port === privatePort
  if ((origin.protocol !== 'https:' && !(origin.protocol === 'http:' &&
      (internal || ['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname)))) ||
      origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash) throw new Error('Invalid pets authority origin')
  return origin
}

function configureAuthority(env, fetcher = fetch) {
  const origin = parseOrigin(env.PETS_AUTHORITY_ORIGIN, '19001')
  const productOrigin = env.PETS_PRODUCT_AUTHORITY_ORIGIN ? parseOrigin(env.PETS_PRODUCT_AUTHORITY_ORIGIN, '19002') : origin
  if (env.NODE_ENV === 'production' && productOrigin.origin === origin.origin) {
    throw new Error('Production requires a separate read-only product-authorization gateway')
  }
  const productBearer = env.PETS_AUTHORITY_PRODUCT_TOKEN ? 'Bearer ' + env.PETS_AUTHORITY_PRODUCT_TOKEN : null
  if (productBearer && !ADMIN_TOKEN.test(productBearer)) throw new Error('Invalid product authority credential format')
  settings = Object.freeze({ origin, productOrigin, productBearer, fetcher })
}

async function request(path, bearer, acceptable = [], origin = settings.origin, extraHeaders = {}) {
  if (!settings.origin || !bearer) throw unknown()
  try {
    const res = await settings.fetcher(new URL(path, origin), {
      headers: { Authorization: bearer, 'X-Request-Timestamp': String(Date.now()), Accept: 'application/json', ...extraHeaders },
      redirect: 'error', signal: AbortSignal.timeout(3500),
    })
    if (!res.ok) {
      if (acceptable.includes(res.status)) {
        if (res.status === 429) {
          const raw = res.headers.get('retry-after') ?? ''
          const seconds = /^\d{1,3}$/.test(raw) ? Number(raw) : 0
          throw new HttpError('账号校验请求过于频繁，请稍后重试', 429,
            { code: 'PET_SESSION_RATE_LIMIT', retryAfterSeconds: seconds >= 1 && seconds <= 300 ? seconds : 10 })
        }
        throw new HttpError(res.status === 401 ? '登录已失效，请重新登录' : '当前账号没有权限', res.status)
      }
      throw unknown()
    }
    const payload = await res.json()
    if (payload?.success !== true || !payload.data || typeof payload.data !== 'object') throw unknown()
    return payload.data
  } catch (error) {
    if (error instanceof HttpError) throw error
    throw unknown()
  }
}

async function getSessionUser(authorization) {
  if (!DESKTOP_TOKEN.test(authorization ?? '')) throw new HttpError('请登录桌宠账号', 401)
  const allowReadReuse = scope.getStore()?.readOnly && settings.origin?.protocol === 'http:'
  const { account } = await request('/api/pets/auth/session', authorization, [401, 403, 429], settings.origin,
    allowReadReuse ? { 'X-Pets-Session-Read': '1' } : undefined)
  if (!ID.test(account?.id ?? '')) throw unknown()
  return { _id: new mongoose.Types.ObjectId(account.id), username: account.username, nickname: account.nickname, avatar: account.avatar, status: 'active' }
}

async function getAdminUser(authorization) {
  if (!ADMIN_TOKEN.test(authorization ?? '') || DESKTOP_TOKEN.test(authorization)) throw new HttpError('未登录或登录已过期', 401)
  const result = await request('/api/admin/verify', authorization, [401, 403])
  const user = result.user
  if (result.valid !== true || !ID.test(user?._id ?? '')) throw unknown()
  if (user.petOnlyAccount === true) throw new HttpError('当前账号仅开通桌宠产品，无权访问此功能', 403)
  return { _id: new mongoose.Types.ObjectId(user._id), username: user.username, nickname: user.nickname,
    roles: user.roles, permissionCodes: user.permissionCodes }
}

const GAME_PLUGIN_MANAGE = 'admin.pet-game-plugins.manage'
const GAME_PLUGIN_ADMIN_USERNAME = 'xiajq'

async function getGamePluginAdmin(authorization) {
  // This management path is deliberately not in reusableSessionReads.
  // The original Pets session validates the account, credential version and product grant live.
  const account = await getSessionUser(authorization)
  let roles, permissionCodes
  try {
    const { db } = mongoose.connection
    const user = await db.collection('users').findOne({ _id: account._id, status: 'active', username: GAME_PLUGIN_ADMIN_USERNAME },
      { projection: { username: 1, roleIds: 1, petOnlyAccount: 1 } })
    if (user?.username !== GAME_PLUGIN_ADMIN_USERNAME || user.petOnlyAccount === true ||
      !Array.isArray(user.roleIds) || !user.roleIds.length)
      throw new HttpError('当前账号没有小游戏管理权限', 403)
    const assigned = await db.collection('roles').find({
      _id: { $in: user.roleIds }, status: 'active',
      $or: [{ code: 'admin-plus' }, { actionKeys: GAME_PLUGIN_MANAGE }],
    }, { projection: { code: 1, menuIds: 1 } }).toArray()
    roles = assigned.some(role => role.code === 'admin-plus') ? [{ code: 'admin-plus' }] : []
    permissionCodes = []
    if (!roles.length) {
      const menuIds = assigned.flatMap(role => Array.isArray(role.menuIds) ? role.menuIds : [])
      if (menuIds.length) {
        const menus = await db.collection('menus').find({ _id: { $in: menuIds } },
          { projection: { actions: 1 } }).toArray()
        // As in the original RBAC, granting an action key alone is not sufficient:
        // an assigned role must also have a menu that defines that action.
        if (menus.some(menu => Array.isArray(menu.actions) && menu.actions.some(action => {
          const key = action?.key || action?.code || action?.value
          return typeof key === 'string' && key.trim() === GAME_PLUGIN_MANAGE && action.status !== 'inactive'
        }))) permissionCodes = [GAME_PLUGIN_MANAGE]
      }
    }
  } catch (error) {
    if (error instanceof HttpError) throw error
    throw unknown()
  }
  return { _id: account._id, roles, permissionCodes }
}

async function checkPeer(user) {
  const id = String(user?._id ?? '')
  if (!ID.test(id) || user.status !== 'active') throw new HttpError('账号已禁用或不存在', 403)
  let grant
  try {
    grant = await request('/api/admin/users/' + id + '/products/' + PRODUCT_CODE + '/access', settings.productBearer, [404], settings.productOrigin)
  } catch (err) {
    if (err.status !== 404) throw err
  }
  if (grant?.accessEnabled === true) return
  // Compatibility only: the old backend grants an active super-admin implicit access
  // when its catalog says the product is active. No local grant/token tables are read.
  if (grant?.productStatus === 'active' && user.roleIds?.length &&
      await mongoose.connection.db.collection('roles').findOne({
        _id: { $in: user.roleIds }, code: 'admin-plus', status: 'active',
      }, { projection: { _id: 1 } })) return
  throw new HttpError(grant?.expired ? '桌宠使用授权已过期' : '当前账号未开通桌宠使用权限', 403)
}

function assertProductAccess(user) {
  const cache = scope.getStore()?.grants
  if (!cache || !user?._id || user.status !== 'active') return checkPeer(user)
  const id = String(user._id)
  if (!cache.has(id)) cache.set(id, checkPeer(user))
  return cache.get(id)
}

async function getPetRelationship(userId) {
  // Seeding belongs to the original session endpoint. This service only reads the existing relationship.
  return PetRelationship.findOne({ memberIds: userId, active: true }).sort({ createdAt: 1, _id: 1 }).lean()
}

// Account/profile mutations, WS auth and unrelated GETs continue to require a live check.
const reusableSessionReads = /^\/api\/pets\/(?:social(?:\/(?:capabilities|recent|record))?|chat\/(?:poll|messages)|friends(?:\/profile)?|games\/(?:gomoku|draw(?:\/terms)?))\/?$/
const runInAuthorityScope = (ctx, next) => scope.run({
  grants: new Map(), readOnly: (ctx.method === 'GET' || ctx.method === 'HEAD') && reusableSessionReads.test(ctx.path),
}, next)
module.exports = { PRODUCT_CODE, configureAuthority, getSessionUser, getAdminUser, getGamePluginAdmin, GAME_PLUGIN_MANAGE, assertProductAccess, getPetRelationship, runInAuthorityScope }
