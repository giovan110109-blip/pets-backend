'use strict'
const {HttpError}=require('../../utils/response')
const exact=(o,keys)=>o&&typeof o==='object'&&!Array.isArray(o)&&Object.keys(o).length===keys.length&&keys.every(k=>Object.hasOwn(o,k))
const int=(v,min,max)=>Number.isInteger(v)&&v>=min&&v<=max
const fail=(msg,s)=>{throw new HttpError(msg,s)}
// Only reviewed server-side adapters are registered; no code from a ZIP executes here.
function registry(adapters){
  const table=new Map()
  for(const adapter of adapters){
    if(!adapter||!Array.isArray(adapter.modes)||['validate','open','start','project','action','expire'].some(k=>typeof adapter[k]!=='function')||table.has(adapter.id))throw new Error('Invalid rule adapter')
    table.set(adapter.id,adapter)
  }
  return id=>table.get(id)||fail('不支持该规则模板',400)
}
const connectN={
  previewReady:({result})=>['line','draw'].includes(result?.reason),
  id:'connect-n@1',modes:['turn-based'],
  validate(c){return exact(c,['columns','rows','connect','turnSeconds'])&&int(c.columns,4,12)&&int(c.rows,4,12)&&int(c.connect,3,Math.min(c.columns,c.rows))&&int(c.turnSeconds,15,300)},
  open(c){return {board:Array.from({length:c.rows},()=>Array(c.columns).fill(null))}},
  start({state,config,now}){return {state,status:'active',turnSeat:0,deadlineAt:now+config.turnSeconds*1000,result:null}},
  project({state}){return {board:state.board}},
  expire({state,turnSeat}){return {state,status:'finished',turnSeat:null,deadlineAt:null,result:{winnerSeat:1-turnSeat,reason:'timeout'}}},
  action({config,state,turnSeat,seat,type,payload,now}){
    const finish=(winnerSeat,reason,updated=state)=>({state:updated,status:'finished',result:{winnerSeat,reason},turnSeat:null,deadlineAt:null})
    if(type==='resign'&&exact(payload,[]))return finish(1-seat,'resigned')
    if(type!=='drop'||!exact(payload,['column'])||!int(payload.column,0,config.columns-1))fail('该规则不支持此动作',400)
    if(turnSeat!==seat)fail('还没轮到你',409)
    const {rows,columns,connect,turnSeconds}=config,x=payload.column
    let y=rows-1;while(y>=0&&state.board[y][x]!==null)y--;if(y<0)fail('该列已满',409)
    const board=state.board.map(row=>row.slice());board[y][x]=seat
    const won=[[1,0],[0,1],[1,1],[1,-1]].some(([dx,dy])=>{
      let n=1;for(const sign of [-1,1]){let i=x+sign*dx,j=y+sign*dy
        while(i>=0&&i<columns&&j>=0&&j<rows&&board[j][i]===seat){n++;i+=sign*dx;j+=sign*dy}}
      return n>=connect
    })
    if(won)return finish(seat,'line',{board})
    if(board[0].every(v=>v!==null))return finish(null,'draw',{board})
    return {state:{board},status:'active',result:null,turnSeat:1-seat,deadlineAt:now+turnSeconds*1000}
  }
}
module.exports={registry,rule:registry([connectN,require('./sharedCare'),require('./resources')]),connectN}
