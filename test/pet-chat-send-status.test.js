const {test}=require('node:test'), assert=require('node:assert/strict')
const direct=require('../src/models/petChatMessage'), groupModel=require('../src/models/petGroupMessage')
const sendStatus=require('../src/routes/modules/petChat')._sendStatus
const a='a'.repeat(24),b='b'.repeat(24),g='c'.repeat(24),m='d'.repeat(24)
const uuid='d1bd92fc-ab39-487a-89dc-cc65f140263a'
test('read-only send reconciliation finds an old exact message, only for the current sender and conversation',async t=>{
  let query
  t.mock.method(direct,'findOne',q=>({lean:async()=>{query=q;return q.sender==='admin'?
    {_id:m,sender:'admin',kind:'text',text:'only once',clientId:uuid}:null}}))
  const thread='pet-friends:'+a+':'+b
  const scope={surface:'pet',thread,sender:'admin',relationship:{memberIds:[a,b]}}
  const ctx={state:{chat:scope},query:{clientId:uuid}}
  await sendStatus(ctx)
  assert.deepEqual(query,{thread,sender:'admin',clientId:uuid})
  assert.equal(ctx.body.data.message.id,m)
  assert.equal(ctx.body.data.message.clientId,uuid)
  await sendStatus({state:{chat:{...scope,sender:'pet'}},query:{clientId:uuid}})
  assert.deepEqual(query,{thread,sender:'pet',clientId:uuid})
  await assert.rejects(sendStatus({query:{clientId:'no'}}),{status:400})
})
test('group retry lookup respects membership join boundary and returns null when delivery is not found',async t=>{
  let query
  t.mock.method(groupModel,'findOne',q=>({lean:async()=>{query=q;return null}}))
  const ctx={state:{petUser:{_id:a},group:{_id:g,members:[{userId:a,joinedAfter:17}]}},query:{clientId:uuid}}
  await sendStatus(ctx)
  assert.deepEqual(query,{groupId:g,seq:{$gt:17},senderId:a,clientId:uuid})
  assert.deepEqual(ctx.body.data,{message:null})
  await assert.rejects(sendStatus({state:{...ctx.state,petUser:{_id:b}},query:ctx.query}),{status:404})
})
