'use strict'
const {test}=require('node:test'),assert=require('node:assert/strict')
const {catalog,createCatalog,starts,WEEK}=require('../src/services/petDrawWeeklyCatalog')
const base=require('../src/services/petDrawBaseTerms'),packs=require('../src/services/petDrawWeeklyPacks.json')
const {verifyPublished,main}=require('../scripts/check-draw-queue.cjs')
const draw=require('../src/routes/modules/petDrawGame')
const Games=require('../src/models/petDrawGame')
const push=require('../src/services/petChatPushService')
const first=starts(packs[0].weekOf), term=()=>catalog.list(first).find(t=>t.label===packs[0].terms[0].label)

test('发布前常规测试给出当前库存，不因库存低阻断其他服务',t=>{
  const s=catalog.status()
  t.diagnostic('排期内还有 '+s.queuedPacks+' 批，下一批：'+(s.next||'无')+'；排期至 '+(s.last||'无'))
  if(s.queuedPacks<2)t.diagnostic('补题提醒：剩余不足两周，请审核追加；旧题继续正常使用。')
})

test('周五零点分界、停机跨周补发、新词逐周增加且进程无需重启',()=>{
  assert.equal(catalog.list(first-1).length,base.length)
  const a=catalog.list(first),b=catalog.list(first+WEEK)
  assert.strictEqual(b,catalog.list(first+WEEK+9999))
  assert.equal(a.length-base.length,packs[0].terms.length);assert.equal(b.length-a.length,packs[1].terms.length)
  const last=starts(packs.at(-1).weekOf),end=catalog.list(last)
  assert.equal(end.length,base.length+packs.flatMap(p=>p.terms).length)
  assert.equal(new Set(end.map(t=>t.id)).size,end.length);assert.strictEqual(end,catalog.list(last+52*WEEK))
  assert.equal(catalog.available(term().id,first-1),undefined)
  assert.equal(catalog.recorded(term().id).label,term().label)
  const empty=createCatalog(base,[]);assert.equal(empty.status().queuedPacks,0)
})
test('校验视觉线索、词义字段、日期、主词及历史和未来同义词碰撞',()=>{
  function altered(fn){const x=structuredClone(packs);fn(x);return ()=>createCatalog(base,x)}
  for(const change of [
    x=>x[0].terms[0].alternatives=['猫咪'],x=>x[0].terms[0].label='猫咪',x=>x[1].terms[0].alternatives=[x[0].terms[0].label],
    x=>x[0].terms[0].alternatives=[x[0].terms[0].label],x=>x[0].terms[0].sketchCue='抽象',
    x=>x[0].terms[0].difficulty='mystery',x=>x[0].terms[0].category='未知',x=>x.splice(1,1),x=>x[0].weekOf='2026-02-31',
  ])assert.throws(altered(change))
  const p=structuredClone(packs);p[1].terms[0].label='后来的词'
  assert.doesNotThrow(()=>verifyPublished(packs,p,first))
  assert.throws(()=>verifyPublished(packs,p,first+WEEK),/不可删除或改写/)
  assert.throws(()=>verifyPublished(packs,[],first),/不可删除或改写/)
  assert.equal(main([],first),0);assert.equal(main([],starts(packs.at(-1).weekOf)),2)
})
test('使用真实选题接口、开局及猜词函数验证到期、保密与同义词',async t=>{
  const clock=t.mock.method(Date,'now',()=>first-1)
  const get=draw.stack.find(l=>l.methods.includes('GET')&&l.path.endsWith('/terms')).stack.at(-1)
  const ctx={}
  await get(ctx);assert.equal(ctx.body.data.terms.some(v=>v.id===term().id),false)
  const a='a'.repeat(24),b='b'.repeat(24),scope={key:'direct',userId:a,members:[a,b],peerIds:[a,b]}
  const strokes=[{color:'#abc',width:2,erase:false,points:[[0,0],[1,1]]}]
  const body={termId:term().id,strokes}
  await assert.rejects(draw._test.start(scope,body),{status:400})
  clock.mock.mockImplementation(()=>first)
  await get(ctx);const shown=ctx.body.data.terms.find(v=>v.id===term().id)
  assert.deepEqual(Object.keys(shown).sort(),['category','difficulty','id','label']);assert.equal(shown.label,term().label)
  let game
  t.mock.method(Games,'findById',()=>({lean:async()=>game}))
  t.mock.method(Games,'create',async doc=>{game={...doc,updatedAt:new Date()};return {toObject:()=>game}})
  t.mock.method(Games,'findOneAndUpdate',(_q,u)=>({lean:async()=>game={...game,...u.$set,version:game.version+1}}))
  t.mock.method(push,'publish',async()=>{})
  await draw._test.start(scope,body)
  const other={...scope,userId:b};assert.equal(draw._test.toView(game,other).term,undefined)
  const answer=await draw._test.update(other,{gameId:game.gameId,answer:term().alternatives[0]},false,async()=>{})
  assert.equal(answer.myResult,'correct');assert.equal(answer.term,term().label)
})
