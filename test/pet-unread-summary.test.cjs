const { test } = require('node:test')
const assert = require('node:assert/strict')
const { fields,view } = require('../src/services/petUnreadSummary')
function evaluate(query,row){
  if(typeof query==='string'&&query.startsWith('$'))return row[query.slice(1)]
  if(typeof query!=='object'||query===null)return query
  const [op,v]=Object.entries(query)[0]
  if(op==='$not')return !evaluate(v[0],row)
  if(op==='$and')return v.every(x=>evaluate(x,row))
  if(op==='$eq')return evaluate(v[0],row)===evaluate(v[1],row)
  if(op==='$ne')return evaluate(v[0],row)!==evaluate(v[1],row)
  if(op==='$ifNull')return evaluate(v[0],row)??evaluate(v[1],row)
  if(op==='$cond')return evaluate(evaluate(v[0],row)?v[1]:v[2],row)
  return Object.fromEntries(Object.entries(query).map(([k,x])=>[k,evaluate(x,row)]))
}
for (const group of [true,false]) test((group?'group':'private')+' unread aggregate ignores friend and game reminders and keeps latest real message',()=>{
  const mark=group?{gameId:'round'}:{gameNotice:true,gameId:'round'}
  const groupFields=fields(group)
  const rows=[
    {_id:'1',createdAt:'1',kind:'text'},
    {_id:'2',createdAt:'2',kind:'reminder'},
    ...['invitation','turn','result'].map((outcome,i)=>({_id:String(3+i),createdAt:String(3+i),kind:'reminder',gameOutcome:outcome,...mark}))
  ]
  const sum=rows.reduce((n,x)=>n+evaluate(groupFields.ordinaryUnreadCount.$sum,x),0)
  const latest=rows.map(x=>evaluate(groupFields.latestOrdinaryUnread.$max,x)).filter(Boolean).at(-1)
  assert.deepEqual(view({ordinaryUnreadCount:sum,latestOrdinaryUnread:latest}),
    {ordinaryUnreadCount:1,latestOrdinaryUnread:{id:'1',at:'1'}})
  assert.equal(rows.length,5) // Backward-compatible unread count remains independent.
  assert.deepEqual(view(null),{ordinaryUnreadCount:0})
})
