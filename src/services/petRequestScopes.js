const desktopBearer = (ctx) => /^Bearer pets_[a-f0-9]{64}$/i.test(ctx.get('Authorization'))
const desktopProfile = (ctx) => ctx.method === 'PUT' && /^\/api\/admin\/profile\/?$/i.test(ctx.path) && desktopBearer(ctx)
const desktopAvatar = (ctx) => ctx.method === 'POST' && /^\/api\/upload\/?$/i.test(ctx.path) && ctx.get('x-pets-avatar') === '1'
const desktopRegister = (ctx) => ctx.method === 'POST' && /^\/api\/admin\/register\/?$/i.test(ctx.path) && ctx.get('x-pets-registration') === '1'

const desktopPublicAsset = (ctx) => ctx.method === 'POST' && /^\/api\/upload\/?$/i.test(ctx.path) && ctx.get('x-pets-public-asset') === '1'

module.exports = { desktopProfile, desktopAvatar, desktopRegister, desktopPublicAsset }
