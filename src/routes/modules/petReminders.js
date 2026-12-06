const Router = require('@koa/router')
const PetReminderConfig = require('../../models/petReminderConfig')
const { getSessionUser } = require('../../services/petAccountService')
const { Response } = require('../../utils/response')

const LEGACY_CONFIG_ID = 'global'
const ORIGINAL_MOTIONS = ['wave', 'water', 'stretch', 'look-away', 'lunch', 'end-of-day']
const INTERACTIVE_MOTIONS = [...ORIGINAL_MOTIONS, 'missYou', 'loveYou', 'hug', 'cheer', 'shy', 'think', 'jump', 'lookAround']

const router = new Router()
router.get('/api/pets/reminders', async (ctx) => {
  ctx.set('Cache-Control', 'private, no-store')
  ctx.vary('Authorization')
  const user = await getSessionUser(ctx.get('Authorization'))
  // 只供尚未升级的桌宠读取已经存在的规则；后台编辑和发布入口已退役。
  const current = await PetReminderConfig.findById(String(user._id)).lean() ??
    await PetReminderConfig.findById(LEGACY_CONFIG_ID).lean()
  const config = current ? { revision: current.revision, rules: current.rules } : { revision: 0, rules: [] }
  if (ctx.query.motionVersion !== '3') {
    const supportedMotions = ctx.query.motionVersion === '2' ? INTERACTIVE_MOTIONS : ORIGINAL_MOTIONS
    config.rules = config.rules.map((rule) => supportedMotions.includes(rule.motion) ? rule : { ...rule, motion: 'wave' })
  }
  ctx.body = Response.success(config)
})

module.exports = router
