const test=require('node:test')
const assert=require('node:assert/strict')
const c=require('../src/services/petDrawCompetition')
const scope=(userId,members=['a','b','c','d'],groupOwner='a')=>({userId,members,groupOwner,groupId:'abc'})
let index=0
function ready(users=['a','b','c']){
  let game={...c.change(null,scope('a'),null,'configure',3),gameId:'lobby',eligibleIds:[],status:'cancelled'}
  for(const user of users)Object.assign(game,c.change(game,scope(user),'cancelled','ready'))
  return game
}
function begin(game,who,allowed,members,status='revealed'){
  const gameId='r'+(++index);const next=c.round(game,scope(who,members),status,allowed,gameId)
  return {...game,competition:next.competition,gameId,drawerId:who,eligibleIds:next.eligible,guesses:[],status:'active'}
}
function answers(game,...guesses){
  return {...game,guesses:guesses.map(([userId,correct])=>({userId,correct,nickname:userId.toUpperCase()})),status:'revealed'}
}

test('group competition accepts 2–12 rounds, locks actual readiness and rotates without creating a drawing',()=>{
  assert.throws(()=>c.change(null,scope('b'),null,'configure',3),{status:403})
  for(const limit of [1,13,3.4])assert.throws(()=>c.change(null,scope('a'),null,'configure',limit),{status:400})
  const one=ready(['b'])
  assert.throws(()=>c.change(one,scope('a'),'cancelled','start'),{status:409})
  let game=ready(['c','a','b'])
  Object.assign(game,c.change(game,scope('a'),'cancelled','start'))
  assert.deepEqual(game.competition.roster,['a','b','c'])
  assert.equal(game.gameId,'lobby')
  assert.equal(c.view(game,scope('a'),'cancelled').isMyTurn,true)
  assert.throws(()=>c.change(game,scope('d'),'cancelled','ready'),{status:409})
  assert.throws(()=>begin(game,'b',['a','c']),{status:409})
  game=begin(game,'a',['b','c','d'])
  assert.deepEqual(game.eligibleIds,['b','c'])
  assert.throws(()=>begin(game,'b',['a','c'],undefined,'active'),{status:409})
})

test('group competition scores 3/2/1, never double counts, and declares tied champions only at the end',()=>{
  let game=ready(['a','b','c','d'])
  Object.assign(game,c.change(game,scope('a'),'cancelled','start'))
  game=answers(begin(game,'a',['b','c','d']),['b',true],['c',true],['c',true],['d',true])
  let view=c.view(game,scope('c'),'revealed')
  assert.deepEqual(view.awards.map(a=>[a.userId,a.earned]),[['b',3],['c',2],['d',1]])
  assert.deepEqual(view.champions,[])
  assert.deepEqual(c.view(game,scope('c'),'revealed'),view)
  game=begin(game,'b',['a','c','d'])
  view=c.view(game,scope('b'),'active')
  assert.deepEqual(view.awards,[])
  assert.equal(view.standings[0].points,3)
  game=answers(game,['a',true],['c',false],['d',true])
  game=answers(begin(game,'c',['a','b','d']))
  view=c.view(game,scope('c'),'revealed')
  assert.equal(view.completed,3);assert.equal(view.phase,'finished')
  assert.deepEqual(view.champions.map(r=>r.userId),['a','b','d'])
  assert.ok(view.champions.every(r=>r.points===3&&r.tied))
  assert.equal(c.round(game,scope('a'),'revealed',['b','c'],'unused'),null)
  const archive=c.archives(game,scope('a'),'revealed')
  assert.equal(c.archives({...game,contestHistory:archive},scope('a'),'revealed').length,1)
})

test('departed drawers are skipped, waiting drawers can be passed, and explicit close scores at most once',()=>{
  let game=ready(['a','b','c','d'])
  Object.assign(game,c.change(game,scope('a'),'cancelled','start'))
  game=answers(begin(game,'a',['b','c','d']),['c',true])
  const members=['a','c','d']
  assert.equal(c.view(game,scope('c',members),'revealed').drawer,'c')
  Object.assign(game,c.change(game,scope('a',members),'revealed','skip'))
  assert.equal(c.view(game,scope('d',members),'revealed').drawer,'d')
  game=begin(game,'d',['a','c'],members)
  const smaller=['a','c']
  assert.equal(c.view(game,scope('a',smaller),'active').maySkip,true)
  Object.assign(game,c.change(game,scope('a',smaller),'active','skip'))
  assert.equal(game.status,'cancelled')
  assert.equal(c.view(game,scope('a',smaller),'cancelled').completed,1)
  assert.throws(()=>c.change(game,scope('c',smaller),'cancelled','end'),{status:403})
  Object.assign(game,c.change(game,scope('a',smaller),'cancelled','end'))
  assert.deepEqual(c.view(game,scope('c',smaller),'cancelled').champions.map(x=>x.userId),['c'])
  assert.equal(c.view(game,scope('c',smaller),'cancelled').completed,1)
  assert.throws(()=>c.change(game,scope('a',smaller),'cancelled','end'),{status:409})
})

test('new catalog terms are distinct, stable and have recognized answer alternatives',()=>{
  const {TERMS,normalizedAnswer}=require('../src/routes/modules/petDrawGame')._test
  assert.equal(new Set(TERMS.map(t=>t.id)).size,TERMS.length)
  assert.equal(new Set(TERMS.map(t=>t.label)).size,TERMS.length)
  const newTerms=TERMS.filter(t=>t.difficulty)
  assert.equal(newTerms.length,12)
  assert.deepEqual([...new Set(newTerms.map(t=>t.difficulty))],['easy','normal','hard'])
  assert.ok(newTerms.every(t=>t.alternatives.length&&t.alternatives.every(v=>normalizedAnswer(v)!==normalizedAnswer(t.label))))
})
