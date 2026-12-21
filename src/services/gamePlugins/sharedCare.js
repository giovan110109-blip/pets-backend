'use strict'
const {HttpError}=require('../../utils/response')
const everyDay=86400000
const validConfig=c=>c&&typeof c==='object'&&Object.keys(c).length===3&&['tree','flower','pet'].includes(c.species)&&
  Number.isInteger(c.growthTarget)&&c.growthTarget>=2&&c.growthTarget<=200&&Number.isInteger(c.cooldownSeconds)&&c.cooldownSeconds>=5&&c.cooldownSeconds<=86400
module.exports={
  id:'shared-care@1',modes:['shared-care'],persistentPair:true,invitationLifetime:null,
  validate:validConfig,
  open(config){return {createdAt:null,lastCareAt:[null,null],membersCareCounts:[0,0]}},
  start({state,now}){return {state:{...state,createdAt:now},status:'active',turnSeat:null,deadlineAt:null,result:null}},
  project({state,config,seat,now}){
    const careCount=state.membersCareCounts.reduce((x,y)=>x+y,0)
    const ageDays=state.createdAt===null?0:Math.max(0,Math.floor((now-state.createdAt)/everyDay))
    const growth=Math.min(config.growthTarget,careCount+Math.min(ageDays,careCount))
    return {species:config.species,growth,growthTarget:config.growthTarget,stage:growth>=config.growthTarget?'mature':growth?'growing':'seedling',
      careCount,membersCareCounts:state.membersCareCounts.slice(),nextCareAt:state.lastCareAt[seat]===null?null:new Date(state.lastCareAt[seat]+config.cooldownSeconds*1000).toISOString()}
  },
  action({state,config,type,payload,seat,now}){
    if(!(type==='care'||type==='water'&&config.species!=='pet')||Object.keys(payload).length)throw new HttpError('护理操作无效',400)
    if(state.lastCareAt[seat]!==null&&now<state.lastCareAt[seat]+config.cooldownSeconds*1000)throw new HttpError('护理还在冷却中',409)
    const next={...state,lastCareAt:state.lastCareAt.slice(),membersCareCounts:state.membersCareCounts.slice()}
    next.lastCareAt[seat]=now;next.membersCareCounts[seat]++
    return {state:next,status:'active',turnSeat:null,deadlineAt:null,result:null}
  },
  expire(){throw new Error('Shared care does not expire')},
  previewReady({state}){return state.membersCareCounts.every(n=>n>0)}
}
