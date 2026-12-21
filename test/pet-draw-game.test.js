const test = require('node:test')
const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { once } = require('node:events')
const mongoose = require('mongoose')
const Koa = require('koa')
const parseBody = require('koa-body')
const draw = require('../src/routes/modules/petDrawGame')
const Games = require('../src/models/petDrawGame')
const Group = require('../src/models/petChatGroup')
const Friendship = require('../src/models/petFriendship')
const { configureAuthority, runInAuthorityScope } = require('../src/services/petAccountService')

const good = [{ color:'#AbC',width:4,erase:false,points:[[0,0],[0.12345,1]] }]

test('draw stroke and answer boundaries reject malformed, blank and over-budget data',()=>{
  const { normalizeStrokes, normalizedAnswer } = draw._test
  assert.deepEqual(normalizeStrokes(good),[{color:'#aabbcc',width:4,erase:false,points:[[0,0],[0.1235,1]]}])
  for (const value of [null, {}, [], [{...good[0],erase:true}], [{...good[0],color:'url(foo)'}],
    [{...good[0],width:33}], [{...good[0],points:[[-0.01,1]]}], [{...good[0],points:[[NaN,1]]}],
    [{...good[0],points:Array(401).fill([0,0])}], Array(101).fill(good[0]),
    Array(10).fill({...good[0],points:Array(400).fill([0,0])})]) {
    assert.throws(()=>normalizeStrokes(value),{status:400})
  }
  assert.equal(normalizedAnswer('  猫 砂盆！'), '猫砂盆')
})

test('round views do not leak any hidden answer, other guesses or prior rounds',()=>{
  const game={gameId:'g',version:3,drawerId:'a',status:'active',termId:'litter-box',
    eligibleIds:['b','c'],correctBy:['b'],guesses:[{userId:'b',answer:'猫厕所',correct:true}],
    strokes:good,updatedAt:new Date()}
  const view = (userId, row=game) => draw._test.toView(row,{userId,members:['a','b','c','d']})
  assert.equal(view('a').term,'猫砂盆')
  assert.equal(view('a').isDrawer,true)
  assert.equal(view('a').guesses,undefined)
  assert.equal(view('b').myResult,'correct')
  assert.equal(view('b').myCanGuess,false)
  assert.equal(view('b').term,undefined)
  assert.equal(view('c').guesses,undefined)
  assert.equal(view('c').myResult,undefined)
  assert.equal(view('c').myCanGuess,true)
  assert.equal(view('d'),null)
  assert.deepEqual(view('c',{...game,status:'revealed'}).guesses,game.guesses)
})

test('three distinct attempts finish private rounds and preserve private histories', async t => {
  const { update, toView, TERMS } = draw._test
  assert.ok(TERMS.length >= 500)
  assert.equal(new Set(TERMS.map(term=>term.id)).size,TERMS.length)
  assert.equal(new Set(TERMS.map(term=>term.label)).size,TERMS.length)
  const owner='a'.repeat(24), guest='b'.repeat(24), another='c'.repeat(24), id='d'.repeat(24)
  const members=[owner,guest,another]
  const group = userId => ({key:'group',groupId:'group',userId,members})
  const direct = userId => ({key:'direct',userId,members:[owner,guest]})
  const fresh = (eligibleIds=[guest]) => ({
    gameId:id,drawerId:owner,status:'active',version:1,termId:'litter-box',
    eligibleIds,correctBy:[],guesses:[],strokes:good,updatedAt:new Date(),
  })
  let row=fresh()
  const query = value => ({lean:async()=>structuredClone(value)})
  const realFind=Games.findById, realUpdate=Games.findOneAndUpdate
  const push=require('../src/services/petChatPushService')
  const realPublish=push.publish
  Games.findById=()=>query(row)
  Games.findOneAndUpdate=(filter, change)=>{
    if(filter.version !== row.version || row.status !== 'active')return query(null)
    row={...row,...change.$set,...(change.$push?.pendingResults && {pendingResults:[...(row.pendingResults||[]),change.$push.pendingResults]}),version:row.version+1}
    return query(row)
  }
  push.publish=async()=>{}
  t.after(()=>{Games.findById=realFind; Games.findOneAndUpdate=realUpdate; push.publish=realPublish})
  const results=[]
  const guess = (scope,answer)=>update(scope,{gameId:id,answer},false,async (game,text)=>results.push(text))
  let view=await guess(direct(guest),'浴缸')
  assert.equal(view.myAttemptsLeft,2)
  assert.deepEqual(view.myGuesses,[{answer:'浴缸',correct:false}])
  assert.equal(view.term,undefined)
  assert.equal(toView(row,direct(owner)).myGuesses,undefined)
  view=await guess(direct(guest),' 浴缸！ ')
  assert.equal(view.myAttemptsLeft,2)
  assert.equal(view.myGuesses.length,1)
  assert.deepEqual(results,['猜错了，还可以猜 2 次。'])
  assert.equal(toView(row,direct(owner)).progress,'对方猜错了，还剩 2 次机会')
  await guess(direct(guest),'沙发')
  view=await guess(direct(guest),'桌子')
  assert.equal(view.status,'revealed')
  assert.equal(view.term,'猫砂盆')
  assert.equal(view.myCanGuess,false)
  assert.deepEqual(view.guesses.map(g=>g.answer),['浴缸','沙发','桌子'])
  assert.equal((await guess(direct(guest),'猫砂盆')).guesses.length,3)
  assert.deepEqual(row.pendingResults.map(e=>e.card.guess),[
    {gameGuess:'浴缸'},{gameGuess:'沙发'},{gameGuess:'桌子',gameTerm:'猫砂盆'}
  ])
  assert.equal(results.length,3)
  assert.equal(row.pendingResults.length,3); assert.equal(row.pendingResults.at(-1).card.outcome,'peer')
  assert.equal(new Set(row.pendingResults.map(e=>e.key)).size,3)
  assert.match(results.at(-1),/三次机会已用完.*猫砂盆/)
  row=fresh()
  await guess(direct(guest),'猫厕所')
  assert.deepEqual(row.pendingResults[0].card.guess,{gameGuess:'猫厕所',gameTerm:'猫砂盆'})
  assert.equal(results.at(-1),'猜对了！答案是「猫砂盆」。')
  row=fresh()
  await guess(direct(guest),'浴缸')
  view=await update(direct(guest),{gameId:id},true)
  assert.equal(view.status,'revealed')
  assert.equal(view.guesses.length,1)
  row=fresh([guest,another])
  results.length=0
  await assert.rejects(update(group(guest),{gameId:id},true),{status:403})
  for(const word of ['浴缸','沙发','桌子']) view=await guess(group(guest),word)
  assert.equal(view.status,'active')
  assert.equal(view.myCanGuess,false)
  assert.equal(view.myAttemptsLeft,0)
  assert.equal(toView(row,group(another)).myAttemptsLeft,3)
  assert.deepEqual(toView(row,group(another)).myGuesses,[])
  assert.equal(toView(row,group(another)).term,undefined)
  assert.deepEqual(results,[])
  view=await guess(group(another),'猫厕所')
  assert.deepEqual(results,['答案是「猫砂盆」，1/2 人猜对了。\n群友 +3'])
  assert.equal(view.status,'revealed')
  assert.deepEqual(view.guesses.map(g=>g.correct),[false,false,false,true])
  // The guesses and scores are committed before messaging. Retrying the stored
  // intent must not run the guess handler, even after the delivery ACK was lost.
  const {deliver,replay}=require('../src/services/petResultOutbox')
  const e=row.pendingResults[0], seen=new Set()
  assert.equal(e.card.guess,undefined)
  const before=structuredClone({version:row.version,guesses:row.guesses,correctBy:row.correctBy,results:toView(row,group(guest)).standings})
  const collection={
    find:()=>({limit:()=>({toArray:async()=>[{_id:'group',pendingResults:structuredClone(row.pendingResults)}]})}),
    updateOne:async(_query,change)=>{row.pendingResults=row.pendingResults.filter(e=>e.key!==change.$pull.pendingResults.key)}
  }
  await deliver(collection,'group',e,async()=>{throw Error('offline')})
  assert.equal(row.pendingResults.length,1)
  const send=async(_actor,_target,kind,gameId,version)=>{seen.add(kind+':'+gameId+':'+version);return {id:'only-one-card'}}
  await Promise.all([replay(collection,{},guest,send),replay(collection,{},owner,send)])
  assert.equal(seen.size,1);assert.equal(row.pendingResults.length,0)
  assert.deepEqual({version:row.version,guesses:row.guesses,correctBy:row.correctBy,results:toView(row,group(guest)).standings},before)
})

test('real Mongo plus HTTP: private and group rounds, duplicate start races, notices, reveals and access revocation',
  { skip:!process.env.PET_TEST_MONGO_PORT }, async t => {
  const port=process.env.PET_TEST_MONGO_PORT, password=process.env.PET_TEST_MONGO_PASSWORD
  assert.match(port,/^\d{1,5}$/); assert.match(password,/^[a-f0-9]{24,64}$/)
  const dbName='pets_draw_test_'+randomUUID().replaceAll('-','')
  await mongoose.connect('mongodb://fixtureAdmin:'+password+'@127.0.0.1:'+port+'/'+dbName+'?authSource=admin',{serverSelectionTimeoutMS:3500})
  t.after(async()=>{await mongoose.connection.dropDatabase();await mongoose.disconnect()})
  const [a,b,c,d] = ['a','b','c','d'].map(x=>x.repeat(24))
  const token = id => 'Bearer pets_'+id[0].repeat(64)
  const accounts = new Map([a,b,c,d].map(id=>[token(id),id]))
  const denied = new Set()
  configureAuthority({PETS_AUTHORITY_ORIGIN:'http://127.0.0.1:19001',PETS_AUTHORITY_PRODUCT_TOKEN:'fixture-product-test-token'},
    async (url,opts)=>{
      const id=accounts.get(opts.headers.Authorization)
      if (url.pathname==='/api/pets/auth/session') return Response.json(
        {success:!!id,data:{account:{id}}},{status:id?200:401})
      const m=/^\/api\/admin\/users\/([a-f0-9]{24})\/products\/desktop-pets\/access$/.exec(url.pathname)
      assert.ok(m)
      return Response.json({success:true,data:{accessEnabled:!denied.has(m[1]),productStatus:'active'}})
    })
  await mongoose.connection.collection('users').insertMany([a,b,c,d].map(id=>({_id:new mongoose.Types.ObjectId(id),status:'active'})))
  const pair=[a,b].join(':')
  await Friendship.create({_id:pair,memberIds:[a,b],conversationId:'pet-friends:'+pair,active:true,everAccepted:true,blockedBy:[],revision:0})
  const group = await Group.create({name:'三人画局',members:[a,b,c].map(userId=>({userId,joinedAfter:0}))})
  const groupId = 'pet-group:'+group.id
  const app = new Koa()
  app.use(async(ctx,next)=>{try{await next()}catch(e){if(!e.status)throw e;ctx.status=e.status;ctx.body={message:e.message}}})
  app.use(runInAuthorityScope)
  app.use(parseBody({json:true}))
  app.use(draw.routes()).use(draw.allowedMethods())
  app.use(require('../src/routes/modules/petChat').routes())
  const server = app.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(()=>new Promise(resolve=>server.close(resolve)))
  async function call(path,user,body,status=200) {
    const headers = user ? {Authorization:token(user)} : {}
    if (body) headers['Content-Type']='application/json'
    const res=await fetch('http://127.0.0.1:'+server.address().port+'/api/pets/games/draw'+path,
      {method:body?'POST':'GET',headers,body:body?JSON.stringify(body):undefined})
    const payload=await res.json()
    if (status !== null) assert.equal(res.status,status,JSON.stringify(payload))
    return status===null?{status:res.status,data:payload.data}:payload.data
  }
  const launch = {termId:'litter-box',strokes:good}
  await call('/terms',null,null,401)
  assert.ok((await call('/terms',a)).terms.find(t=>t.id==='litter-box'))
  await call('/start',a,{peerId:b,groupId,...launch},400)
  await call('/start',a,{peerId:d,...launch},404)
  denied.add(b); await call('/start',a,{peerId:b,...launch},404); denied.delete(b)
  assert.equal((await call('?peerId='+b,a)).game,null)
  const both = await Promise.all([call('/start',a,{peerId:b,...launch},null),call('/start',a,{peerId:b,...launch},null)])
  assert.deepEqual(both.map(r=>r.status),[200,200])
  const direct = both[0].data.game,second=both[1].data.game
  assert.notEqual(direct.id,second.id)
  const reverse=(await call('/start',b,{peerId:a,...launch,termId:'cat'})).game
  assert.ok(reverse.isDrawer)
  const inbox=await call('?peerId='+a,b)
  assert.equal(inbox.directMulti,true)
  assert.deepEqual(new Set(inbox.games.map(g=>g.id)),new Set([direct.id,second.id,reverse.id]))
  assert.ok(inbox.games.every(g=>!('term' in g)&&!('strokes' in g)))
  assert.equal((await call('?peerId='+a+'&gameId='+second.id,b)).game.id,second.id)
  await call('?peerId='+a+'&gameId='+('f'.repeat(24)),b,null,404)
  await call('/guess',a,{peerId:b,gameId:direct.id,answer:'猫砂盆'},403)
  await call('/guess',c,{peerId:a,gameId:direct.id,answer:'猫砂盆'},404)
  await Games.updateOne({gameId:second.id},{$set:{updatedAt:new Date(Date.now()-600_000)}})
  const late=(await call('?peerId='+a+'&gameId='+second.id,b)).game
  assert.equal(late.status,'active');assert.equal(late.invite,undefined)
  const notices=(await draw.listGameNotices(b)).filter(n=>n.peerId===a)
  assert.equal(notices.length,1)
  const reverseSolved=(await call('/guess',a,{peerId:b,gameId:reverse.id,answer:'猫'})).game
  assert.equal(reverseSolved.myResult,'correct')
  assert.equal((await call('?peerId='+a+'&gameId='+second.id,b)).game.myAttemptsLeft,3)
  assert.equal(direct.term,'猫砂盆')
  const dm=await require('../src/models/petChatMessage').findOne({thread:'pet-friends:'+pair,kind:'reminder'}).lean()
  assert.ok(dm?.gameNotice===true,'the normal private reminder is tagged internally')
  const chatUrl='http://127.0.0.1:'+server.address().port+'/api/pets/chat/messages'
  const conversationId='pet-friends:'+pair
  const regular=await fetch(chatUrl,{
    method:'POST',headers:{Authorization:token(a),'Content-Type':'application/json'},
    body:JSON.stringify({conversationId,kind:'text',clientId:randomUUID(),text:dm.text,gameNotice:true}),
  })
  assert.equal(regular.status,200)
  assert.equal((await regular.json()).data.gameNotice,undefined)
  const history=await fetch(chatUrl+'?conversationId='+encodeURIComponent(conversationId),{headers:{Authorization:token(b)}})
  assert.equal(history.status,200)
  const directView=(await history.json()).data.messages
  assert.ok(directView.find(row=>row.id===String(dm._id)&&row.kind==='reminder'&&row.gameNotice===true))
  assert.ok(directView.find(row=>row.kind==='text'&&row.text===dm.text&&!row.gameNotice))
  assert.equal((await call('?peerId='+a,b)).game.term,undefined)
  assert.equal((await draw.listGameNotices(b)).filter(n=>n.peerId===a).length,1)
  assert.equal((await call('?peerId='+a,b)).game.canReveal,true)
  const wrong=(await call('/guess',b,{peerId:a,gameId:direct.id,answer:'浴缸'})).game
  assert.equal(wrong.status,'active'); assert.equal(wrong.term,undefined); assert.equal(wrong.myResult,'wrong')
  assert.deepEqual((await call('?peerId='+a+'&gameId='+direct.id,b)).game.myGuesses,[{answer:'浴缸',correct:false}])
  assert.equal(wrong.myAttemptsLeft,2)
  const solved=(await call('/guess',b,{peerId:a,gameId:direct.id,answer:'猫厕所！'})).game
  assert.equal(solved.status,'revealed'); assert.equal(solved.term,'猫砂盆')
  assert.deepEqual(solved.guesses.map(g=>g.correct),[false,true])
  assert.deepEqual((await draw.listGameNotices(b)).filter(n=>n.peerId===a).map(n=>n.gameId),[second.id])
  const untouched=(await call('?peerId='+a+'&gameId='+second.id,b)).game
  assert.equal(untouched.myAttemptsLeft,3);assert.equal(untouched.myResult,undefined)
  await call('/guess',b,{peerId:a,gameId:second.id,answer:'猫砂盆'})
  assert.equal((await draw.listGameNotices(b)).filter(n=>n.peerId===a).length,0)
  assert.equal((await call('/history?peerId='+a+'&gameId='+direct.id,b)).game.id,direct.id)
  assert.ok((await call('/records?peerId='+a+'&kind=draw',b)).history.some(g=>g.id===direct.id))
  const newDraft={peerId:b,...launch,clientId:randomUUID()}
  const twins=await Promise.all([call('/start',a,newDraft),call('/start',a,newDraft)])
  const next=twins[0].game
  assert.equal(twins[1].game.id,next.id)
  await call('/start',a,{...newDraft,termId:'cat'},409)
  assert.ok(next.isDrawer,'same player may draw immediately after settlement without nextTurn')
  const over=(await call('/overview',b)).scopes.filter(s=>s.peerId===a)
  assert.equal(over.length,1)
  assert.equal(over[0].active.id,next.id)
  await Friendship.updateOne({_id:pair},{$set:{active:false,blockedBy:[b]}})
  await call('?peerId='+a,b,null,404)
  const round=(await call('/start',a,{groupId,...launch})).game
  assert.equal(round.eligibleCount,2)
  const groupService=require('../src/services/petGroupService')
  const groupForBob=await groupService.groupFor(b,String(group._id))
  const gameHistory=(await groupService.history(b,groupForBob)).messages
  assert.equal(gameHistory.length,1)
  assert.equal(gameHistory[0].kind,'reminder')
  assert.equal(gameHistory[0].gameNotice,true)
  assert.equal(gameHistory[0].gameId,round.id)
  assert.match(gameHistory[0].text,/你画我猜/)
  assert.ok(!gameHistory[0].text.includes('猫砂盆'))
  const groupPoll=await groupService.poll(c)
  assert.ok(groupPoll.messages.some(row=>row.id===gameHistory[0].id&&row.kind==='reminder'))
  await call('/start',a,{groupId,...launch},409)
  assert.equal((await groupService.history(b,groupForBob)).messages.length,1)
  await assert.rejects(groupService.send(b,groupForBob,{kind:'reminder',clientId:randomUUID(),text:'手写群提醒'}),{status:400})
  await call('?groupId='+groupId,d,null,404)
  assert.ok((await draw.listGameNotices(c)).some(n=>n.gameId===round.id&&n.groupId===groupId))
  await call('/reveal',b,{groupId,gameId:round.id},403)
  const active=(await call('/guess',b,{groupId,gameId:round.id,answer:'猫砂盆'})).game
  assert.equal(active.status,'active'); assert.equal(active.myResult,'correct'); assert.equal(active.term,undefined)
  assert.equal((await call('?groupId='+groupId,c)).game.guesses,undefined)
  assert.ok(!(await draw.listGameNotices(b)).some(n=>n.gameId===round.id))
  await Group.updateOne({_id:group._id},{$push:{members:{userId:d,joinedAfter:0}}})
  assert.equal((await call('?groupId='+groupId,d)).game,null)
  await call('/guess',d,{groupId,gameId:round.id,answer:'猫砂盆'},404)
  const final=(await call('/guess',c,{groupId,gameId:round.id,answer:'猫砂盆'})).game
  assert.equal(final.status,'revealed'); assert.equal(final.term,'猫砂盆')
  assert.deepEqual(final.guesses.map(g=>g.userId),[b,c])
  const newRound=(await call('/start',c,{groupId,...launch})).game
  await Group.updateOne({_id:group._id},{$pull:{members:{userId:b}}})
  assert.ok(!(await draw.listGameNotices(b)).some(n=>n.gameId===newRound.id))
  await call('?groupId='+groupId,b,null,404)
  await call('/reveal',b,{groupId,gameId:newRound.id},404)
  const reveal=(await call('/reveal',c,{groupId,gameId:newRound.id})).game
  assert.equal(reveal.status,'revealed'); assert.equal(reveal.term,'猫砂盆')
  const racing=(await call('/start',d,{groupId,...launch})).game
  await Promise.all([a,c].map(user=>call('/guess',user,{groupId,gameId:racing.id,answer:'猫砂盆'})))
  const finalRaced=(await call('?groupId='+groupId,d)).game
  assert.equal(finalRaced.status,'revealed')
  assert.equal(finalRaced.correctCount,2)
  assert.equal(finalRaced.guesses.length,2)
  assert.equal(await Games.countDocuments(),5)
  const wait=(await call('/start',a,{groupId,...launch})).game
  assert.equal(wait.invite.canCancel,true)
  assert.equal((await call('?groupId='+groupId,c)).game.invite.canCancel,false)
  await call('/cancel',c,{groupId,gameId:wait.id},403)
  const cancelled=(await call('/cancel',a,{groupId,gameId:wait.id})).game
  assert.equal(cancelled.status,'cancelled')
  assert.equal(cancelled.strokes.length,0)
  assert.equal((await call('/guess',c,{groupId,gameId:wait.id,answer:'猫砂盆'})).game.status,'cancelled')
  assert.equal((await call('/cancel',a,{groupId,gameId:wait.id})).game.status,'cancelled')
  const overdue=(await call('/start',a,{groupId,...launch})).game
  await Games.updateOne({gameId:overdue.id},{$set:{updatedAt:new Date(Date.now()-310_000)}})
  assert.equal((await call('?groupId='+groupId,c)).game.status,'expired')
  assert.ok(!(await draw.listGameNotices(c)).some(n=>n.gameId===overdue.id))
  assert.equal((await call('/guess',c,{groupId,gameId:overdue.id,answer:'猫砂盆'})).game.status,'expired')
  const restarted=(await call('/start',a,{groupId,...launch})).game
  assert.notEqual(restarted.id,overdue.id)
  const guess=(await call('/guess',c,{groupId,gameId:restarted.id,answer:'浴缸'})).game
  assert.equal(guess.invite,undefined)
  await call('/cancel',a,{groupId,gameId:restarted.id},409)

  // Upgrade without a destructive migration: a real old-format row and 32
  // new rows coexist, remain selectable, and don't leak across friend scopes.
  const cd=[c,d].sort(),cdKey='friend:'+cd.join(':'),legacyId='8'.repeat(24)
  await Friendship.create({_id:cd.join(':'),memberIds:cd,conversationId:'pet-friends:'+cd.join(':'),active:true,everAccepted:true,blockedBy:[],revision:0})
  await Games.create({_id:cdKey,gameId:legacyId,peerIds:cd,drawerId:d,termId:'cat',strokes:good,eligibleIds:[c],guesses:[],correctBy:[],
    version:4,status:'active',updatedAt:new Date()})
  const newIds=[]
  for(let i=0;i<32;i++)newIds.push((await call('/start',c,{peerId:d,...launch})).game.id)
  const first=await call('?peerId='+d,c),last=await call('?peerId='+d+'&cursor='+first.nextCursor,c)
  assert.equal(first.games.length,30);assert.equal(last.games.length,3);assert.equal(last.nextCursor,null)
  const all=[...first.games,...last.games].map(g=>g.id)
  assert.equal(new Set(all).size,33);assert.ok(all.includes(legacyId));assert.ok(newIds.every(id=>all.includes(id)))
  assert.equal(first.game.id,legacyId,'pre-upgrade client defaults to an answerable incoming drawing')
  assert.equal((await call('?peerId='+d+'&gameId='+legacyId,c)).game.term,undefined)
  assert.equal((await call('/guess',c,{peerId:d,gameId:legacyId,answer:'猫'})).game.myResult,'correct')
  await call('?peerId='+d+'&gameId='+direct.id,c,null,404)
  await call('/guess',c,{peerId:d,gameId:direct.id,answer:'猫'},404)
})

test('group standings stay hidden until reveal and exclude departed players', () => {
  const scope={userId:'a',groupId:'g',members:['a','b','c']}
  const game={drawerId:'a',eligibleIds:['b','c'],guesses:[{userId:'b',correct:true,nickname:'甲'}],
    correctBy:['b'],status:'active',scores:[{userId:'c',points:2},{userId:'d',points:9}]}
  assert.equal(draw._test.toView(game,scope).standings,undefined)
  game.status='revealed'
  assert.deepEqual(draw._test.toView(game,scope).standings.map(s=>[s.userId,s.points,s.earned]),[['b',3,3],['c',2,0]])
})

test('draw history exposes only joined results and never unrevealed custom answers',()=>{
  const {toView,drawHistory}=draw._test
  const round={gameId:'111111111111111111111111',version:5,drawerId:'a',eligibleIds:['b'],strokes:[],
    customTerm:'火山',hint:'山的一种',correctBy:[],guesses:[],status:'active',updatedAt:new Date(),history:[
      {id:'2',drawerId:'x',eligibleIds:['y'],term:'secret'},
      {id:'3',drawerId:'a',eligibleIds:['b'],term:'自行车',eligibleCount:1,correctCount:1}
    ]}
  const scope={userId:'b',members:['a','b','x','y'],groupId:'group'}
  assert.equal(toView(round,scope).term,undefined);assert.equal(toView(round,scope).hint,'山的一种')
  assert.deepEqual(drawHistory(round,scope).history.map(r=>r.id),['3'])
  assert.equal(drawHistory(round,scope,'2').game,null)
  assert.equal(drawHistory(round,scope,'3').game.term,'自行车')
  assert.equal(drawHistory({...round,status:'revealed'},scope,round.gameId).game.term,'火山')
})

test('draw next turn is only proposed by old guesser and only approved by other participant',()=>{
  const {nextTurnPatch}=draw._test
  const before={version:2,status:'revealed',drawerId:'a',eligibleIds:['b'],guesses:[]}
  const a={userId:'a',members:['a','b']},b={userId:'b',members:['a','b']}
  assert.throws(()=>nextTurnPatch(before,a,{version:2,decision:'request'}),{status:409})
  const ask=nextTurnPatch(before,b,{version:2,decision:'request'})
  const row={...before,version:3,nextTurn:ask}
  const answer={version:3,offerId:ask.id,decision:'accept'}
  assert.throws(()=>nextTurnPatch(row,b,answer),{status:403})
  assert.throws(()=>nextTurnPatch(row,a,answer,new Date(ask.expiresAt.valueOf()+1)),{status:409})
  assert.equal(nextTurnPatch(row,a,answer).state,'accepted')
})
