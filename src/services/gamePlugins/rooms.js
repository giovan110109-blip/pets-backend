'use strict'
const {createHash}=require('node:crypto')
const {HttpError}=require('../../utils/response')
const {rule}=require('./rules')
const fail=(msg,status)=>{throw new HttpError(msg,status)}
const uuid=s=>typeof s==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s)
const key=(user,request)=>createHash('sha256').update(user+':'+request.toLowerCase()).digest('hex').slice(0,40)
const args=(r,now)=>({state:r.state,config:r.rules.config,turnSeat:r.turnSeat,now})
// Bound fingerprint work, normalize key order, retain no submitted private payloads in public views.
function digest(type,payload){
  let budget=600
  const canonical=(v,depth=0)=>{
    if(depth>12||--budget<0)fail('动作数据过大',400)
    if(Array.isArray(v))return v.map(x=>canonical(x,depth+1))
    if(v&&typeof v==='object')return Object.fromEntries(Object.keys(v).sort().map(k=>[k,canonical(v[k],depth+1)]))
    return v
  }
  const encoded=JSON.stringify([type,canonical(payload)])
  if(Buffer.byteLength(encoded)>8192)fail('动作数据过大',400)
  return createHash('sha256').update(encoded).digest('hex')
}
function roomEngine(resolve=rule){
  function newRoom(id,game,players,now,preview=false){
    const a=resolve(game.rules.template),state=a.open(game.rules.config)
    const r={_id:id,gameId:game.id,gameVersion:game.version,entryUrl:game.entryUrl,name:game.name,rules:game.rules,mode:game.mode??a.modes[0],players,preview,
      status:'invited',revision:0,turnSeat:null,result:null,state,receipts:[],createdAt:now,updatedAt:now,deadlineAt:a.invitationLifetime===null?null:now+300000}
    return preview?{...r,...a.start(args(r,now))}:r
  }
  function view(r,actor,now){
    const actorSeat=r.players.indexOf(actor);if(actorSeat<0)fail('找不到对局',404)
    const seat=r.preview&&r.status==='active'?(r.turnSeat??(r.revision%2)):actorSeat
    return {id:r._id,gameId:r.gameId,gameVersion:r.gameVersion,entryUrl:r.entryUrl,name:r.name,rules:r.rules,mode:r.mode??resolve(r.rules.template).modes[0],
      peerId:r.players[1-actorSeat],selfSeat:seat,turnSeat:r.turnSeat,status:r.status,revision:r.revision,
      deadlineAt:r.deadlineAt==null?null:new Date(r.deadlineAt).toISOString(),serverNow:new Date(now).toISOString(),
      gameState:resolve(r.rules.template).project({...args(r,now),seat,status:r.status}),result:r.result,updatedAt:new Date(r.updatedAt).toISOString()}
  }
  const changed=(r,x,now)=>({...r,...x,updatedAt:now,revision:r.revision+1})
  function expire(r,now){
    if(r.deadlineAt==null||r.deadlineAt>now)return r
    if(r.status==='invited')return changed(r,{status:'cancelled',result:{winnerSeat:null,reason:'expired'},turnSeat:null,deadlineAt:null},now)
    if(r.status==='active')return changed(r,resolve(r.rules.template).expire(args(r,now)),now)
    return r
  }
  function accepted(r,seat,now){
    if(seat!==1)fail('仅受邀好友可接受',403)
    if(r.status==='active'||r.status==='finished')return r
    if(r.status!=='invited')fail('邀请已结束',409)
    return changed(r,resolve(r.rules.template).start(args(r,now)),now)
  }
  function move(r,seat,input,now){
    const {actionId,expectedRevision,type,payload}=input
    if(!uuid(actionId)||!Number.isSafeInteger(expectedRevision)||expectedRevision<0 || typeof type!=='string'||
       !/^[A-Za-z][A-Za-z0-9_.-]{0,47}$/.test(type)||!payload||Array.isArray(payload)||typeof payload!=='object')fail('动作格式错误',400)
    const id=actionId.toLowerCase(),hash=digest(type,payload),prior=r.receipts.find(v=>v.id===id&&v.seat===seat)
    if(prior){if(prior.hash!==hash||prior.rev!==expectedRevision)fail('同一动作编号不能变更内容',409);return r}
    if(r.revision!==expectedRevision||r.status!=='active')fail('对局状态已更新',409)
    if(r.preview&&r.receipts.length>=2048)fail('预览动作过多，请新开预览',409)
    const next=resolve(r.rules.template).action({...args(r,now),seat,type,payload,status:r.status})
    return changed(r,{...next,receipts:[...r.receipts,{id,seat,hash,rev:expectedRevision}]},now)
  }
  return {newRoom,view,accepted,move,expire}
}
module.exports={...roomEngine(),roomEngine,uuid,key}
