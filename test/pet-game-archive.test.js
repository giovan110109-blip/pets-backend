const test=require('node:test'), assert=require('node:assert/strict')
const {makeArchive,chess,drawing,pageArgs}=require('../src/services/petGameArchive')
const {makeStore}=require('../src/services/petGomokuService')
const A='a'.repeat(24),B='b'.repeat(24),C='c'.repeat(24),key='friend:'+A+':'+B,group='group:'+C
const g={key:group,groupId:C,members:[A,B,C],userId:A}
const scopes=new Map([[key,{key,userId:A,peerId:B,members:[A,B]}],[group,g]])
const hex=n=>n.toString(16).padStart(24,'0')
const uuid=n=>'00ff0000-0000-4000-8000-'+n.toString(16).padStart(12,'0')
const drawings=i=>({id:hex(i),updatedAt:new Date(5000),drawerId:B,eligibleIds:[A],term:'合照',guesses:[{answer:'私密'}],standings:[{userId:'left',points:2},{userId:B,points:1}]})
const board=i=>({gameId:uuid(i),updatedAt:new Date(6000+i),settledAt:new Date(4800+i*10),status:'won',blackId:A,whiteId:B,winner:'black',moves:[{x:i%15,y:3,player:'black'}]})
function fake(){
 const db=new Map(),chains=[]
 const c={
 createIndex:async()=>{},
 bulkWrite:async ops=>{for(const {updateOne:{filter,update}} of ops){const v=db.get(filter._id)||structuredClone(update.$setOnInsert)
   Object.assign(v,structuredClone(update.$set||{}));db.set(v._id,v)}},
 findOne:async q=>{const r=db.get(q._id);return r?.scope===q.scope&&r.viewers.includes(q.viewers)?r:null},
 find(q,{projection}){chains.push(q);let a=[...db.values()].filter(r=>r.viewers.includes(q.viewers)&&q.scope.$in.includes(r.scope)&&(!q.kind||q.kind===r.kind)&&(!q.at||r.at>=q.at.$gte&&r.at<q.at.$lt)&&(!q.$or||r.at<q.$or[0].at.$lt||+r.at===+q.$or[1].at&&r._id<q.$or[1]._id.$lt))
   return {sort(){a.sort((l,r)=>r.at-l.at||(r._id>l._id?1:-1));return this},limit(n){a=a.slice(0,n);return this},async toArray(){return a.map(({replay,...r})=>r)}}}
 }
 return {db,store:makeArchive(()=>c),chains}
}
test('archive holds > old 30/40-cap, stable pages across same timestamps, authorized scopes and date filters',async()=>{
 const {store,db}=fake(),all=[]
 for(let i=0;i<65;i++)all.push(chess(board(i),key),drawing(drawings(i),group))
 await store.save(all);await store.save(all)
 assert.equal(db.size,130)
 let page,items=[],q={}
 do{page=await store.page(A,scopes,q);items.push(...page.history);q={cursor:page.nextCursor}}while(page.nextCursor)
 assert.equal(items.length,130);assert.equal(new Set(items.map(x=>x.kind+x.id)).size,130)
 assert.ok(items.every((x,i)=>!i||+x.updatedAt<=+items[i-1].updatedAt))
 assert.ok(items.filter(x=>x.kind==='gomoku').every(x=>x.you==='black'&&!x.moves))
 const one=await store.page(A,scopes,{kind:'draw',from:'5000',to:'5001'})
 assert.ok(one.history.every(x=>x.kind==='draw'&&x.groupId==='pet-group:'+C))
 assert.equal((await store.page(A,scopes,{kind:'draw',from:'4000',to:'5000'})).history.length,0)
 assert.equal((await store.page(A,new Map(),{})).history.length,0)
 assert.equal((await store.page(C,new Map([[group,{...g,userId:C}]]),{})).history.length,0)
 assert.throws(()=>pageArgs({cursor:'bad'}));assert.throws(()=>pageArgs({owner:B}));assert.throws(()=>pageArgs({from:'4',to:'3'}))
})
test('legacy summaries never manufacture art or leak private guesses; replays survive subsequent backfill',async()=>{
 const {store,db}=fake();const sample=drawings(3),old=drawing(sample,group)
 await store.save([old]);assert.equal((await store.detail('draw',sample.id,g)).strokes,undefined)
 const strokes=[{color:'#abc',points:[[0,0],[1,1]]}]
 await store.save([drawing(sample,group,strokes)]);await store.save([old])
 const detail=await store.detail('draw',sample.id,g)
 assert.deepEqual(detail.strokes,strokes);assert.deepEqual(detail.standings,[{userId:B,points:1}]);assert.ok(!JSON.stringify([...db.values()]).includes('私密'))
 assert.equal(await store.detail('draw',sample.id,{...g,key:'wrong'}),null)
 assert.equal(await store.detail('draw',sample.id,{...g,userId:C}),null)
 assert.equal(chess({...board(0),status:'active'},key),null)
})
test('legacy draw migration is retryable and never archives unrevealed artwork',async t=>{
 const {migrateDraw}=require('../src/routes/modules/petDrawGame')._test, Games=require('../src/models/petDrawGame')
 const archive=require('../src/services/petGameArchive'),previous=archive.save,f=Games.collection.find,u=Games.collection.updateOne
 const hist=drawings(1),g0={_id:group,gameId:hex(7),version:3,updatedAt:new Date(5000),status:'active',drawerId:B,
   history:[hist],eligibleIds:[A],scores:[],correctBy:[],guesses:[],strokes:[{points:[[0,0]]}],termId:'litter-box'}
 const calls=[],marks=[]
 Games.collection.find=()=>({async *[Symbol.asyncIterator](){yield structuredClone(g0)}})
 Games.collection.updateOne=async (guard,patch)=>{marks.push({guard,patch})}
 t.after(()=>{archive.save=previous;Games.collection.find=f;Games.collection.updateOne=u})
 archive.save=async()=>{throw Error('write unavailable')}
 await assert.rejects(migrateDraw(new Map([[group,g]])),/write unavailable/);assert.equal(marks.length,0)
 archive.save=async rows=>{calls.push(rows)}
 await migrateDraw(new Map([[group,g]]))
 assert.equal(calls[0].length,1);assert.equal(calls[0][0].gameId,hist.id);assert.equal(calls[0][0].replay,undefined)
 assert.equal(marks[0].patch.$set.archivedGame,undefined)
 g0.status='revealed';g0.archiveMigrated=true
 await migrateDraw(new Map([[group,g]]));assert.deepEqual(calls[1][0].replay,{strokes:g0.strokes})
 assert.equal(marks[1].guard.version,g0.version);assert.equal(marks[1].patch.$set.archivedGame,g0.gameId)
})
test('archive failure cannot replace an ended board; retry starts exactly one rematch',async()=>{
 let row={...board(2),_id:A+':'+B,version:3,offer:{by:A,id:'yes',type:'rematch',expiresAt:new Date(Date.now()+1e6)}}
 let calls=0,writes=0
 const store=makeStore(()=>({findOne:async()=>structuredClone(row),replaceOne:async(_,v)=>{writes++;row=v;return {matchedCount:1}}}),{
   archiveRounds:async()=>{if(++calls===1)throw Error('storage offline')},id:()=>uuid(9)})
 const offer={type:'rematch',decision:'accept',version:3,gameId:row.gameId,offerId:'yes'}
 await assert.rejects(store.negotiate(B,A,offer),/storage offline/);assert.equal(writes,0)
 await store.negotiate(B,A,offer);assert.equal(writes,1);assert.equal(row.gameId,uuid(9));assert.equal(row.settledAt,null)
})
