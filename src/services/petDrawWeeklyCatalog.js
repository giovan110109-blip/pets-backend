// Calendar-driven publication, no background process, network, database or game writes.
'use strict'
const { createHash } = require('node:crypto')
const normalize = value => value.normalize('NFKC').toLowerCase().replace(/[\p{White_Space}\p{Punctuation}]/gu,'')
const DAY = 86400000
const WEEK = 7 * DAY
const TZ_OFFSET = 8 * 3600000 // Editorial schedule: Friday midnight, Asia/Shanghai.
const categories = new Set(['动物','美食','日用品','自然与建筑','交通与运动','学习与娱乐','人物与动作','成语'])
const levels = new Set(['easy','normal','hard'])
const words = word => typeof word === 'string' && word === word.trim() && [...word].length <= 24 && /^[\p{L}\p{N}]+$/u.test(word)
const dateText = t => new Date(t + TZ_OFFSET).toISOString().slice(0,10)
function starts(weekOf) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(weekOf)) throw Error('题包日期格式错误：'+weekOf)
  const midnight=Date.parse(weekOf+'T00:00:00.000Z')
  if (!Number.isFinite(midnight) || dateText(midnight-TZ_OFFSET)!==weekOf || new Date(midnight).getUTCDay()!==5)
    throw Error('题包须指定有效的周五日期：'+weekOf)
  return midnight-TZ_OFFSET
}
function createCatalog(base,packs) {
  if(!Array.isArray(base)||!Array.isArray(packs)) throw Error('题包格式错误')
  const used=new Set(), ids=new Set(), recorded=new Map(), boundaries=[], weekly=[]
  for(const term of base) {
    if(ids.has(term.id))throw Error('旧题 ID 重复：'+term.id)
    ids.add(term.id); recorded.set(term.id,{term,at:-Infinity})
    // Legacy aliases already overlap. Never invalidate historical games, but reserve
    // every legacy spelling so that no new word can hijack an accepted answer.
    for(const answer of [term.label,...(term.alternatives||[])])used.add(normalize(answer))
  }
  let prev
  for(const {weekOf,terms} of packs) {
    const at=starts(weekOf)
    if(prev!==undefined && at!==prev+WEEK)throw Error('题包需按周连续补充：'+weekOf)
    if(!Array.isArray(terms)||terms.length<1||terms.length>30)throw Error('每包应有 1–30 道题：'+weekOf)
    prev=at
    for(const row of terms) {
      const {label,alternatives,category,difficulty,sketchCue}=row
      if(!words(label)||!categories.has(category)||!levels.has(difficulty)||!Array.isArray(alternatives)||
        alternatives.length>8||!alternatives.every(words)||typeof sketchCue!=='string'||[...sketchCue.trim()].length<6||
        [...sketchCue].length>100||/[\r\n]/.test(sketchCue)) throw Error('新题元数据不完整：'+label)
      for(const answer of [label,...alternatives]) {
        const key=normalize(answer)
        if(used.has(key))throw Error('主词或同义答案重复：'+answer+'（'+weekOf+'）')
        used.add(key)
      }
      const id='weekly-'+createHash('sha256').update(normalize(label)).digest('hex').slice(0,20)
      if(ids.has(id))throw Error('题目 ID 冲突：'+label)
      ids.add(id)
      const term=Object.freeze({id,label,alternatives:Object.freeze([...alternatives]),category,difficulty})
      recorded.set(id,{term,at}); weekly.push(term)
    }
    boundaries.push({at,weekOf,end:weekly.length})
  }
  let cachedN=-1,cached
  function count(now) {
    let lo=0,hi=boundaries.length
    while(lo<hi){const mid=(lo+hi)>>>1;if(boundaries[mid].at<=now)lo=mid+1;else hi=mid}
    return lo
  }
  return Object.freeze({
    list(now=Date.now()) {
      const n=count(now)
      if(cachedN!==n){cachedN=n;cached=Object.freeze([...base,...weekly.slice(0,n?boundaries[n-1].end:0)])}
      return cached
    },
    available(id,now=Date.now()){const row=recorded.get(id);return row&&row.at<=now?row.term:undefined},
    recorded(id){return recorded.get(id)?.term}, // Only for a game already accepted by the server.
    status(now=Date.now()){
      const n=count(now),next=boundaries[n],last=boundaries.at(-1)
      return {asOf:dateText(now),releasedPacks:n,releasedTerms:n?boundaries[n-1].end:0,
        queuedPacks:boundaries.length-n,next:next?.weekOf||null,last:last?.weekOf||null,
        overdueDays:last?Math.max(0,Math.floor((now-(last.at+WEEK))/DAY)):null}
    }
  })
}
const catalog=createCatalog(require('./petDrawBaseTerms'),require('./petDrawWeeklyPacks.json'))
module.exports={createCatalog,catalog,starts,WEEK,normalize}
