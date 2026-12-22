'use strict'
const {HttpError}=require('../../utils/response')

const record=v=>v!==null&&typeof v==='object'&&!Array.isArray(v)
const fields=(v,...names)=>record(v)&&Object.keys(v).length===names.length&&names.every(k=>Object.hasOwn(v,k))
const integer=(v,min,max)=>Number.isInteger(v)&&v>=min&&v<=max
const named=v=>record(v)&&integer(Object.keys(v).length,1,32)&&Object.keys(v).every(k=>
  /^[a-z][a-zA-Z0-9_]{0,31}$/.test(k)&&k!=='constructor'&&k!=='prototype')

function validate(config){
  if(!fields(config,'resources','actions'))return false
  const {resources,actions}=config
  return named(resources)&&named(actions)&&Object.values(resources).every(r=>
    fields(r,'scope','initial','max')&&['shared','personal'].includes(r.scope)&&
    integer(r.max,1,1000000)&&integer(r.initial,0,r.max)
  )&&Object.values(actions).every(a=>
    fields(a,'changes','cooldownSeconds')&&integer(a.cooldownSeconds,0,86400)&&named(a.changes)&&
    Object.entries(a.changes).every(([k,d])=>Object.hasOwn(resources,k)&&d!==0&&integer(d,-resources[k].max,resources[k].max))
  )
}

function open({resources}){
  const shared={},personal={}
  for(const [name,r] of Object.entries(resources)){
    const target=r.scope==='shared'?shared:personal
    target[name]=r.initial
  }
  return {shared,personal:[{...personal},{...personal}],readyAt:[{},{}]}
}

function action({state,config,seat,type,payload,now}){
  if(!Object.hasOwn(config.actions,type)||Object.keys(payload).length)throw new HttpError('无效的资源操作',400)
  const {changes,cooldownSeconds}=config.actions[type]
  if((state.readyAt[seat][type]??0)>now)throw new HttpError('操作还在冷却中',409)
  const next=structuredClone(state)
  for(const [name,delta] of Object.entries(changes)){
    const r=config.resources[name]
    const target=r.scope==='shared'?next.shared:next.personal[seat]
    const value=target[name]+delta
    if(value<0||value>r.max)throw new HttpError('资源不足或超过容量',409)
    target[name]=value
  }
  next.readyAt[seat][type]=now+cooldownSeconds*1000
  return {state:next}
}

module.exports={
  id:'resources@1',modes:['cooperative'],persistentPair:true,invitationLifetime:null,
  validate,open,action,
  start:({state})=>({state,status:'active',turnSeat:null,deadlineAt:null,result:null}),
  project:({state,seat})=>({shared:state.shared,personal:state.personal[seat],readyAt:state.readyAt[seat]}),
  expire(){throw new Error('Resource worlds do not expire')},
  previewReady:({state})=>state.readyAt.every(row=>Object.keys(row).length>0)
}
