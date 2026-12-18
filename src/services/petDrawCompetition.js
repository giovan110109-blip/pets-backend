const { randomBytes } = require('node:crypto')
const { HttpError } = require('../utils/response')

const MAX_ROUNDS = 12
const denied = () => new HttpError('只有群主能管理这场比赛',403)
const conflict = text => new HttpError(text,409)
const memberIds = (rows,scope) => rows.filter(id=>scope.members.includes(id))
const owner = scope => scope.members.includes(scope.groupOwner) ? scope.groupOwner : scope.members[0]
const isOrganizer = scope => owner(scope)===scope.userId
const inRound = (game) => Boolean(game?.competition?.current === game?.gameId && game?.gameId)
function ranked(roster, scores) {
  const rows = roster.map(userId=>({userId,points:0,...scores.find(s=>s.userId===userId)})).sort((a,b)=>b.points-a.points||a.userId.localeCompare(b.userId))
  return rows.map((r,i)=>({...r,rank:rows.findIndex(x=>x.points===r.points)+1,tied:rows.some((x,j)=>j!==i&&x.points===r.points)}))
}
function credits(game) {
  const awards=[]
  for(const guess of game.guesses || []){
    if(guess.correct && game.eligibleIds.includes(guess.userId) && !awards.some(g=>g.userId===guess.userId)){
      awards.push({userId:guess.userId,nickname:guess.nickname,earned:Math.max(1,3-awards.length)})
    }
  }
  return awards
}
// Projecting one finished round does not write. Only a CAS start/end folds it into
// the cumulative record; reopening/retrying never changes scores.
function completed(game,status) {
  const c=game.competition
  const scores=(c.scores||[]).map(s=>({...s}))
  if(!inRound(game)||status!=='revealed')return {rounds:c.rounds,scores,awards:[]}
  const awards=credits(game)
  for(const a of awards){
    const existing=scores.find(x=>x.userId===a.userId)
    if(existing){existing.points+=a.earned;existing.nickname=a.nickname||existing.nickname}
    else scores.push({userId:a.userId,nickname:a.nickname,points:a.earned})
  }
  return {rounds:c.rounds+1,scores,awards}
}
function nextIndex(roster,start,allowed,excluded=-1) {
  for(let i=0;i<roster.length;i++){
    const k=(start+i)%roster.length
    if(k!==excluded && allowed.includes(roster[k]))return k
  }
  return -1
}
function view(game,scope,status) {
  const c=game?.competition
  if(!c||!scope.groupId)return null
  const active=inRound(game)&&status==='active'
  const valid=memberIds(c.roster,scope)
  const ready=memberIds(c.ready,scope)
  const snapshot=completed(game,status)
  const automatic=c.phase==='running'&&snapshot.rounds>=c.limit
  const phase=automatic?'finished':c.phase
  const next=phase==='running'&&!active&&valid.length>=2 ? nextIndex(c.roster,c.cursor,valid) : -1
  const drawer=active?game.drawerId:c.roster[next]
  const standings=ranked(c.roster,snapshot.scores).map(r=>({...r,nickname:r.nickname||c.names?.[r.userId]}))
  return {id:c.id,phase,limit:c.limit,round:active?Math.min(c.limit,c.rounds+1):snapshot.rounds,completed:snapshot.rounds,
    isOrganizer:owner(scope)===scope.userId,readyCount:ready.length,ready:ready.includes(scope.userId),playerCount:valid.length,
    drawer,isMyTurn:next>=0&&drawer===scope.userId,waitingForDrawer:!active&&next>=0,inRound:inRound(game),
    maySkip:phase==='running'&&(active?(!scope.members.includes(game.drawerId)||!memberIds(game.eligibleIds,scope).length):next>=0&&valid.length>1),
    standings,awards:snapshot.awards,champions:phase==='finished'&&standings[0]?.points>0?standings.filter(r=>r.rank===1):[],
    insufficient:phase==='running'&&valid.length<2}
}
function change(game,scope,status,command,limit) {
  if(!scope.groupId||!scope.members.includes(scope.userId))throw denied()
  const c=game?.competition
  const v=view(game,scope,status)
  if(command==='configure'){
    if(owner(scope)!==scope.userId)throw denied()
    if(!Number.isInteger(limit)||limit<2||limit>MAX_ROUNDS)throw new HttpError('比赛轮数必须为 2–12',400)
    if(status==='active'||v&&['ready','running'].includes(v.phase))throw conflict('请先完成现有对局或比赛')
    return {competition:{id:randomBytes(12).toString('hex'),phase:'ready',limit,ready:[],roster:[],cursor:0,rounds:0,current:null,scores:[]}}
  }
  if(!c||!v||!['ready','running'].includes(v.phase))throw conflict('当前没有待进行的比赛')
  if(command==='ready'||command==='unready'){
    if(c.phase!=='ready')throw conflict('比赛已开场，准备名单已锁定')
    const ready=memberIds(c.ready,scope).filter(id=>id!==scope.userId)
    if(command==='ready')ready.push(scope.userId)
    const names=Object.fromEntries(Object.entries(c.names||{}).filter(([id])=>ready.includes(id)))
    if(command==='ready'&&typeof scope.nickname==='string')names[scope.userId]=[...scope.nickname].slice(0,32).join('')
    // Repeated clicks do not reorder the rotate list: actual order comes from group membership.
    return {competition:{...c,ready:scope.members.filter(id=>ready.includes(id)),names}}
  }
  if(owner(scope)!==scope.userId)throw denied()
  if(command==='start'){
    if(c.phase!=='ready')throw conflict('比赛已开始')
    const roster=scope.members.filter(id=>c.ready.includes(id))
    if(roster.length<2)throw conflict('至少两位成员准备后才能开始')
    return {competition:{...c,phase:'running',roster,cursor:0}}
  }
  if(command==='end'){
    const snapshot=completed(game,status)
    return {competition:{...c,phase:'finished',rounds:snapshot.rounds,scores:snapshot.scores,current:null},
      ...(inRound(game)&&status==='active'?{status:'cancelled'}:{})}
  }
  if(command==='skip'){
    if(!v.maySkip)throw conflict('当前不能跳过')
    const eligible=memberIds(c.roster,scope)
    const current=inRound(game)&&status==='active'?c.roster.indexOf(game.drawerId):nextIndex(c.roster,c.cursor,eligible)
    const next=nextIndex(c.roster,(current+1+c.roster.length)%c.roster.length,eligible,current)
    if(next<0)throw conflict('剩余成员不足，无法继续，请结束比赛')
    return {competition:{...c,cursor:next,...(inRound(game)&&status==='active'?{current:null}:{})},
      ...(inRound(game)&&status==='active'?{status:'cancelled'}:{})}
  }
  throw new HttpError('比赛操作无效',400)
}
function round(game,scope,status,allowed,newId) {
  const c=game?.competition
  const v=view(game,scope,status)
  if(!c||!v||v.phase==='finished')return null
  if(v.phase!=='running'||status==='active')throw conflict('比赛还不能开始下一轮')
  const roster=memberIds(c.roster,scope)
  const index=nextIndex(c.roster,c.cursor,roster)
  if(index<0||c.roster[index]!==scope.userId)throw conflict('还没轮到你画')
  const eligible=allowed.filter(id=>roster.includes(id)&&id!==scope.userId)
  if(!eligible.length)throw conflict('没有可参与的已准备成员，请让群主调整或结束比赛')
  const snapshot=completed(game,status)
  return {eligible,competition:{...c,current:newId,cursor:(index+1)%c.roster.length,rounds:snapshot.rounds,scores:snapshot.scores}}
}

function archives(game,scope,status) {
  const old=game?.contestHistory||[]
  const current=view(game,scope,status)
  if(current?.phase!=='finished'||old.some(x=>x.id===current.id))return old
  const safe={id:current.id,limit:current.limit,round:current.round,completed:current.completed,standings:current.standings,champions:current.champions}
  return [safe,...old].slice(0,10)
}

module.exports={change,view,round,inRound,credits,isOrganizer,archives}
