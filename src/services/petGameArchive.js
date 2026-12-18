// One immutable record per ended round. Bounded current-game documents remain
// compatibility caches, never the retention policy. Never archive private guesses.
const {HttpError}=require('../utils/response')
const {connection}=require('mongoose')
const kinds=new Set(['gomoku','draw'])
const fail=()=>{throw new HttpError('战绩筛选参数无效',400)}
const epoch=value=>{if(typeof value!=='string'||!/^\d{1,13}$/.test(value))fail();return Number(value)}
function pageArgs(q={}) {
  const accepted=['kind','peerId','groupId','from','to','cursor']
  if(Object.keys(q).some(k=>!accepted.includes(k)||typeof q[k]!=='string')||(q.peerId&&q.groupId))fail()
  if(q.kind!==undefined&&!kinds.has(q.kind))fail()
  let range=null,after=null
  if(q.from!==undefined||q.to!==undefined){
    const from=epoch(q.from),to=epoch(q.to);if(from>=to||to-from>26*3600_000)fail()
    range={$gte:new Date(from),$lt:new Date(to)}
  }
  if(q.cursor!==undefined){
    const m=/^(\d{1,13})~((?:draw|gomoku):[0-9a-f-]{24,36})$/.exec(q.cursor)
    if(!m)fail();after={at:new Date(epoch(m[1])),id:m[2]}
  }
  return {range,after}
}
function chess(g,key) {
  if(!g||!['won','draw'].includes(g.status))return null
  const {gameId,blackId,whiteId,status,winner,resignedBy,endReason,moves,winningLine,updatedAt}=g
  return {_id:'gomoku:'+gameId,scope:key,kind:'gomoku',gameId,at:new Date(g.settledAt||updatedAt),
    viewers:[blackId,whiteId],summary:{blackId,whiteId,status,winner,endReason:resignedBy?'resigned':endReason,steps:moves.length},
    replay:{moves,winningLine:winningLine||[]}}
}
function drawing(g,key,strokes) {
  if(!g?.id||!Array.isArray(g.eligibleIds))return null
  const {drawerId,eligibleIds,term,correctCount,eligibleCount,winnerId,winnerName,endedReason,standings,competition}=g
  return {_id:'draw:'+g.id,scope:key,kind:'draw',gameId:g.id,at:new Date(g.updatedAt),viewers:[...new Set([drawerId,...eligibleIds])],
    summary:{drawerId,term,status:'revealed',correctCount,eligibleCount,winnerId,winnerName,endReason:endedReason,
    ...(standings?{standings}:{}),...(competition?{contestRound:competition.round,contestLimit:competition.limit}:{})},
    ...(strokes?.length?{replay:{strokes}}:{})}
}
function publicView(r,scope,detail=false) {
  if(!scope||!r.viewers.includes(scope.userId))return null
  const {blackId,whiteId,drawerId,standings,...safe}=r.summary
  const peerId=scope.peerId||(!scope.groupId&&scope.members.find(x=>x!==scope.userId))
  return {id:r.gameId,kind:r.kind,updatedAt:r.at,...safe,...(scope.groupId?{groupId:'pet-group:'+scope.groupId}:{peerId}),
    ...(r.kind==='gomoku'?{you:blackId===scope.userId?'black':'white'}:{isDrawer:drawerId===scope.userId}),
    ...(standings?{standings:standings.filter(x=>scope.members.includes(x.userId))}:{}),
    ...(detail&&r.replay?r.replay:{})}
}
function makeArchive(resolve) {
  let index
  async function col() {
    const c=resolve()
    if(!index)index=c.createIndex({viewers:1,at:-1,_id:-1}).catch(e=>{index=null;throw e})
    await index;return c
  }
  async function save(rows){
    const unique=new Map()
    for(const r of rows.filter(Boolean)){
      if(!Number.isFinite(+r.at))throw new Error('战绩时间无效，原记录未轮换')
      if(!unique.has(r._id)||r.replay)unique.set(r._id,r)
    }
    if(!unique.size)return
    const c=await col()
    // $setOnInsert prevents a repeated rollover/backfill from duplicating a result.
    // A summary-only legacy copy must never displace a later available full replay.
    const ops=[...unique.values()].map(r=>{const {replay,...base}=r
      return {updateOne:{filter:{_id:r._id,scope:r.scope},update:{$setOnInsert:base,...(replay?{$set:{replay}}:{})},upsert:true}}})
    try{await c.bulkWrite(ops,{ordered:false})}
    catch(e){if(e.code!==11000||e.writeErrors?.some(x=>x.code!==11000))throw e;await c.bulkWrite(ops,{ordered:false})}
  }
  async function page(uid,scopes,q,size=30){
    const {range,after}=pageArgs(q)
    if(!scopes.size)return {history:[],nextCursor:null}
    const filter={viewers:uid,scope:{$in:[...scopes.keys()]},...(q.kind?{kind:q.kind}:{}),...(range?{at:range}:{})}
    if(after)filter.$or=[{at:{$lt:after.at}},{at:after.at,_id:{$lt:after.id}}]
    const rows=await (await col()).find(filter,{projection:{replay:0}}).sort({at:-1,_id:-1}).limit(size+1).toArray()
    const chunk=rows.slice(0,size), last=chunk.at(-1)
    return {history:chunk.map(r=>publicView(r,scopes.get(r.scope))).filter(Boolean),nextCursor:rows.length>size?Number(last.at)+'~'+last._id:null}
  }
  async function detail(kind,id,scope){
    const r=await (await col()).findOne({_id:kind+':'+id,scope:scope.key,viewers:scope.userId})
    return r&&publicView(r,scope,true)
  }
  return {save,page,detail}
}
const archive=makeArchive(()=>connection.db.collection('pet_round_archive'))
module.exports={...archive,makeArchive,chess,drawing,pageArgs,publicView}
