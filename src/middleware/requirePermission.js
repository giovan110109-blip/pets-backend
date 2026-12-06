const { Response, HttpStatus } = require('../utils/response')

const SUPER_ADMIN_CODE = 'admin-plus'

const hasSuperAdminRole = (user) =>
  Array.isArray(user?.roles) && user.roles.some((role) => role?.code === SUPER_ADMIN_CODE)

const normalizeCodes = (value) =>
  Array.from(
    new Set(
      (Array.isArray(value) ? value : [value]).filter(
        (code) => typeof code === 'string' && code.trim(),
      ).map((code) => code.trim()),
    ),
  )

const reject = (ctx, status, message, details) => {
  ctx.status = status
  ctx.body = Response.error(message, status, details)
}

const createAdminPermissionRequirement = (permissionCodes, requireAll) => {
  const required = normalizeCodes(permissionCodes)

  return async (ctx, next) => {
    const user = ctx.state.user
    if (!user?._id) {
      reject(ctx, HttpStatus.UNAUTHORIZED, '未登录或登录已过期')
      return
    }

    if (hasSuperAdminRole(user)) {
      await next()
      return
    }

    const granted = new Set(normalizeCodes(user.permissionCodes))
    const allowed = requireAll
      ? required.every((code) => granted.has(code))
      : required.some((code) => granted.has(code))
    if (!allowed) {
      const missingPermissionCodes = required.filter((code) => !granted.has(code))
      reject(ctx, HttpStatus.FORBIDDEN, '当前账号没有执行该操作的按钮权限', {
        missingPermissionCodes,
      })
      return
    }

    await next()
  }
}

const requireAdminPermission = (permissionCodes) =>
  createAdminPermissionRequirement(permissionCodes, true)

const requireAnyAdminPermission = (permissionCodes) =>
  createAdminPermissionRequirement(permissionCodes, false)

module.exports = { requireAdminPermission, requireAnyAdminPermission }
