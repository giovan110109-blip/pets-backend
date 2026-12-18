const test = require('node:test')
const assert = require('node:assert/strict')
const Messages = require('../src/models/petChatMessage')
const Friendship = require('../src/models/petFriendship')
const push = require('../src/services/petChatPushService')
const {sendGameReminder} = require('../src/services/petGameReminder')

test('results have the same message id across retries and point to the original conversation', async t => {
  const a='a'.repeat(24), b='b'.repeat(24), gameId='d'.repeat(24)
  const pair={active:true,memberIds:[a,b],conversationId:'pet-friends:'+a+':'+b,blockedBy:[]}
  const db = new Map()
  t.mock.method(Friendship,'findById',()=>({lean:async()=>pair}))
  t.mock.method(Messages,'findOneAndUpdate',({clientId},update)=>({lean:async()=>{
    if (!db.has(clientId)) db.set(clientId,{_id:'e'.repeat(24),...update.$setOnInsert})
    return db.get(clientId)
  }}))
  t.mock.method(push,'publish',async()=>{})
  const finish = () => sendGameReminder({_id:a,nickname:'小夏'},{peerId:b},'gomokuResult',gameId,10,'白棋获胜','peer')
  const row = await finish()
  assert.equal(row.gameKind,'gomoku')
  assert.equal(row.gameResult,true)
  assert.equal(row.gameOutcome,'peer')
  assert.equal(row.sender,'pet')
  assert.equal(row.conversationId,pair.conversationId)
  assert.equal((await finish()).id,row.id)
  assert.equal(db.size,1)
  pair.active=false
  assert.equal(await finish(),undefined)
})
