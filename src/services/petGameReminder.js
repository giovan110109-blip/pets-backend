const {createHash} = require('node:crypto')
const Messages = require('../models/petChatMessage')
const Friendship = require('../models/petFriendship')
const friends = require('./petFriendService')
const groups = require('./petGroupService')
const push = require('./petChatPushService')

const COPY = {
  gomokuStart: '邀请你下一局五子棋，到「互动」查看。',
  gomokuTurn: '五子棋轮到你了，到「互动」继续。',
  draw: '发了一张你画我猜，到「互动」猜一下。',
}
function idFor(kind, gameId, version) {
  const hash = createHash('sha256').update(JSON.stringify(['desk-pet-game-reminder',kind,gameId,version])).digest('hex')
  return hash.slice(0,8)+'-'+hash.slice(8,12)+'-4'+hash.slice(13,16)+'-8'+hash.slice(17,20)+'-'+hash.slice(20,32)
}
async function sendGameReminder(actor, target, kind, gameId, version) {
  const text = COPY[kind]
  if (!text || !actor?._id || typeof gameId !== 'string' || !Number.isSafeInteger(version)) return
  const clientId = idFor(kind, gameId, version)
  try {
    if (target.groupId) {
      const group = await groups.groupFor(actor._id, target.groupId)
      return await groups.sendGameReminder(actor,group,{clientId,text,kind:'reminder'})
    }
    const ids = [String(actor._id),String(target.peerId)].sort()
    const pair = await Friendship.findById(ids.join(':')).lean()
    if (!pair || !friends.canSend(pair) || String(friends.otherMember(pair, actor._id)) !== String(target.peerId)) return
    const identity = {thread:pair.conversationId,sender:String(pair.memberIds[0])===String(actor._id)?'admin':'pet',clientId}
    let row
    try {
      row = await Messages.findOneAndUpdate(identity,{$setOnInsert:{...identity,kind:'reminder',gameNotice:true,text,
        senderName:actor.nickname||actor.username||'桌宠好友',createdAt:new Date()}},{upsert:true,new:true}).lean()
    } catch(error) {
      if(error.code!==11000) throw error
      row=await Messages.findOne(identity).lean()
    }
    if(row?.kind==='reminder'&&row.text===text) await push.publish(pair.memberIds,'direct',row._id)
  } catch(error) {
    // The game has already committed. Do not turn a reminder failure into a
    // failed move or encourage a client to submit the same move again.
    console.warn('[pets-game] reminder delivery failed',error.status || error.code || error.name)
  }
}
module.exports = {sendGameReminder}
