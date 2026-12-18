// No services, credentials, network or writes. Exit 2 when review stock is low.
'use strict'
const fs=require('node:fs')
const {isDeepStrictEqual}=require('node:util')
const packs=require('../src/services/petDrawWeeklyPacks.json')
const {catalog,starts}=require('../src/services/petDrawWeeklyCatalog')
function verifyPublished(old,next,now){
  const map=new Map(next.map(p=>[p.weekOf,p]))
  for(const p of old){
    if(starts(p.weekOf)>now)continue
    if(!isDeepStrictEqual(p,map.get(p.weekOf)))throw Error('已上架的题包不可删除或改写：'+p.weekOf)
  }
}
function main(args,now=Date.now()){
  const previous=args.indexOf('--previous')
  if(previous>=0)verifyPublished(JSON.parse(fs.readFileSync(args[previous+1],'utf8')),packs,now)
  const s=catalog.status(now)
  console.log('北京时间 '+s.asOf+'；按排期已到期 '+s.releasedPacks+' 批 / '+s.releasedTerms+' 题；后续 '+s.queuedPacks+' 批；下一批 '+(s.next||'无')+'；排期至 '+(s.last||'无'))
  if(s.queuedPacks<2){console.error('待发布不足两周，请按审核说明追加连续周题包；旧题不会因缺货而撤下或重新计为新题。');return 2}
  return 0
}
if(require.main===module)try{process.exitCode=main(process.argv.slice(2))}catch(error){console.error(error.message);process.exitCode=1}
module.exports={verifyPublished,main}
