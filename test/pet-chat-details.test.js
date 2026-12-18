const {test}=require('node:test'),assert=require('node:assert/strict')
const details=require('../src/services/petChatDetails'),groups=require('../src/services/petGroupService')
const Direct=require('../src/models/petChatMessage'),GroupMessage=require('../src/models/petGroupMessage')
const push=require('../src/services/petChatPushService')
const {searchMessages,recallMessage}=require('../src/routes/modules/petChat')._messageDetails
const me='a'.repeat(24),you='b'.repeat(24),group='c'.repeat(24),id='d'.repeat(24),clientId='01ab27f6-565e-4ba4-b653-c53360822e83'
const dir={surface:'pet',thread:'pet-friends:'+me+':'+you,sender:'admin',relationship:{active:true,memberIds:[me,you],blockedBy:[]}}
test('search literal query is restricted to one conversation and a bounded candidate page without resurfacing recalled messages',async t=>{
  let filter,limit
  t.mock.method(Direct,'find',q=>{filter=q;return {sort:()=>({limit:n=>{limit=n;return {select:()=>({lean:async()=>[
    {_id:id,sender:'admin',kind:'text',text:'字面 [abc]'},
    {_id:'e'.repeat(24),sender:'pet',kind:'text',text:'[abc]',recalledAt:new Date()},
    {_id:'f'.repeat(24),sender:'pet',kind:'text',text:'abcbc'},
  ]})}}})}})
  const ctx={query:{q:' [abc] '},state:{chat:dir}}
  await searchMessages(ctx)
  assert.deepEqual(filter,{thread:dir.thread});assert.equal(limit,500)
  assert.deepEqual(ctx.body.data.messages.map(r=>r.id),[id])
  await assert.rejects(searchMessages({...ctx,query:{q:'x'.repeat(41)}}),{status:400})
})
test('own chat recall is an atomic two-minute text-only operation with a tombstone and one change notice', async t=>{
  let filter,patch,calls=0,prior
  t.mock.method(push,'publish',async(accounts,kind,ref)=>{calls++;assert.equal(kind,'recallDirect');assert.equal(ref,id)})
  t.mock.method(Direct,'findOneAndUpdate',(q,p)=>{
    filter=q;patch=p;return {lean:async()=>{if(prior)return null;prior={_id:id,sender:'admin',kind:'text',text:'sensitive old text',...p.$set};return prior}}
  })
  t.mock.method(Direct,'findOne',()=>({lean:async()=>prior}))
  const ctx={request:{body:{id}},state:{chat:dir}}
  await recallMessage(ctx)
  assert.equal(filter.thread,dir.thread);assert.equal(filter.sender,'admin');assert.equal(filter.kind,'text')
  assert.equal(+filter.createdAt.$lte-+filter.createdAt.$gte,120000)
  assert.equal(patch.$set.text,'消息已撤回');assert.equal(patch.$unset.replyTo,1)
  assert.equal(ctx.body.data.text,'消息已撤回')
  await recallMessage(ctx);assert.equal(calls,1)
  await assert.rejects(recallMessage({...ctx,state:{chat:{...dir,relationship:{active:false,blockedBy:[]}}}}),{status:403})
  assert.equal(details.mapDetails({recalledAt:new Date(),text:'old',replyTo:id}).replyTo,undefined)
})
test('group quote lookup cannot read a message from before the user joined or another group',async t=>{
  t.mock.method(GroupMessage,'findOne',()=>({lean:async()=>null}))
  let filter
  t.mock.method(GroupMessage,'exists',async q=>{filter=q;return null})
  const scope={_id:group,members:[{userId:me,joinedAfter:19},{userId:you,joinedAfter:0}]}
  await assert.rejects(groups.send({_id:me},scope,{clientId,kind:'text',text:'reply',replyTo:id}),{status:404})
  assert.deepEqual(filter,{groupId:group,seq:{$gt:19},_id:id,kind:{$ne:'reminder'},recalledAt:null})
})

test('an old anchor can be opened directly without scanning pages; only current group visibility is queried',async t=>{
  const scope={_id:group,members:[{userId:me,joinedAfter:73}]}
  const prev={_id:'e'.repeat(24),groupId:group,senderId:me,seq:74}
  const current={_id:id,groupId:group,senderId:me,seq:76}
  let target
  const queries=[]
  t.mock.method(GroupMessage,'findOne',q=>({lean:async()=>{target=q;return current}}))
  t.mock.method(GroupMessage,'find',q=>({sort:()=>({limit:n=>({lean:async()=>{queries.push([q,n]);return q.seq.$lt?[prev]:[]}})})}))
  const rows=await groups.around(me,scope,id)
  assert.deepEqual(target,{groupId:group,seq:{$gt:73},_id:id})
  assert.deepEqual(queries[0],[{groupId:group,seq:{$gt:73,$lt:76}},9])
  assert.deepEqual(queries[1],[{groupId:group,seq:{$gt:76}},10])
  assert.deepEqual(rows.map(r=>r.id),[prev._id,id])
})
