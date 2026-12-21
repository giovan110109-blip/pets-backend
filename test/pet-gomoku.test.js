const test = require('node:test')
const assert = require('node:assert/strict')
const { once } = require('node:events')
const Koa = require('koa')
const body = require('koa-body')
const { HttpError } = require('../src/utils/response')
const { makeStore, lineFor, pairKey } = require('../src/services/petGomokuService')
const { createRouter } = require('../src/routes/modules/petGomoku')

const a = 'a'.repeat(24), b = 'b'.repeat(24), outsider = 'c'.repeat(24)
const state = (now = () => new Date()) => {
  const rows = new Map(), notifications = []
  const clone = (entry) => entry === undefined ? undefined : structuredClone(entry)
  const field = (row,key) => key.split('.').reduce((value, part) => value?.[part],row)
  const matches = (row, filter) => row && Object.entries(filter).every(([k, v]) => {
    if (k === '$or') return v.some(rule => matches(row,rule))
    if (k === '$and') return v.every(rule => matches(row,rule))
    const value = field(row,k)
    if (v && Array.isArray(v.$in)) return v.$in.includes(value)
    if (v && '$exists' in Object(v)) return (value !== undefined) === v.$exists
    if (v && '$gt' in Object(v)) return value > v.$gt
    return value === v
  })
  const collection = {
    async findOne(query) { const row = rows.get(query._id); return matches(row, query) ? clone(row) : null },
    async insertOne(row) {
      if (rows.has(row._id)) throw Object.assign(new Error('duplicate key'), { code: 11000 })
      rows.set(row._id, clone(row))
    },
    async replaceOne(query, row) {
      if (!matches(rows.get(query._id), query)) return { matchedCount: 0 }
      rows.set(row._id, clone(row))
      return { matchedCount: 1 }
    },
    find(filter) {
      let result = [...rows.values()].filter(row => matches(row, filter))
      const chain = {
        sort() { result.sort((x, y) => y.updatedAt - x.updatedAt); return this },
        limit(count) { result = result.slice(0, count); return this },
        async toArray() { return clone(result) },
      }
      return chain
    },
  }
  return { store: makeStore(() => collection, { now, onCommit: (actors, ref) => notifications.push({ actors, ref }) }), collection, rows, notifications }
}

test('Gomoku: horizontal, vertical and both diagonals win; fewer than five never wins', () => {
  for (const [x, y, dx, dy] of [[10, 0, 1, 0], [14, 10, 0, 1], [10, 10, 1, 1], [0, 14, 1, -1]]) {
    const moves = Array.from({ length: 5 }, (_, idx) => ({ x: x + idx * dx, y: y + idx * dy, player: 'white' }))
    assert.equal(lineFor(moves, moves[2].x, moves[2].y, 'white').length, 5)
    assert.deepEqual(lineFor(moves.slice(0, 4), moves[2].x, moves[2].y, 'white'), [])
  }
  const over = Array.from({ length: 6 }, (_, x) => ({ x, y: 1, player: 'black' }))
  assert.equal(lineFor(over, 3, 1, 'black').length, 6)
  assert.deepEqual(lineFor([{ x: 13, y: 2, player: 'black' }, { x: 14, y: 2, player: 'black' },
    { x: 0, y: 3, player: 'black' }, { x: 1, y: 3, player: 'black' }, { x: 2, y: 3, player: 'black' }], 14, 2, 'black'), [])
})

test('Gomoku: atomic competing starts and moves, per-pair state and turn notices', async () => {
  const { store, rows, notifications } = state()
  assert.equal(await store.get(a, b), null)
  const [left, right] = await Promise.all([store.start(a, b, 7, 7), store.start(b, a, 8, 8)])
  assert.equal(left.id, right.id)
  assert.equal(rows.size, 1)
  assert.deepEqual(notifications, [{ actors: [a, b], ref: a }])
  assert.equal(left.you, 'black')
  assert.equal(right.you, 'white')
  assert.deepEqual(right.moves, [{ x: 7, y: 7, player: 'black' }])
  assert.equal((await store.notices(a, [pairKey(a, b)])).length, 0)
  assert.deepEqual((await store.notices(b, [pairKey(a, b)])).map(row => [row.kind, row.peerId, row.gameId, row.version]), [
    ['gomoku', a, left.id, 1],
  ])
  assert.deepEqual(await store.notices(b, []), [])
  assert.equal(await store.get(a, outsider), null)
  await assert.rejects(store.move(a, b, left.id, 1, 4, 4), { status: 409, message: '还没轮到你' })
  await assert.rejects(store.move(b, a, left.id, 1, 7, 7), { status: 409, message: '这里已经有棋子' })
  await assert.rejects(store.move(b, a, left.id, 1, '7', 0), { status: 400 })
  const attempts = await Promise.allSettled([store.move(b, a, left.id, 1, 8, 8), store.move(b, a, left.id, 1, 0, 0)])
  assert.equal(attempts.filter(value => value.status === 'fulfilled').length, 1)
  assert.equal(attempts.find(value => value.status === 'rejected').reason.status, 409)
  const next = await store.get(a, b)
  assert.equal(next.version, 2)
  assert.equal(next.moves.length, 2)
  assert.deepEqual(notifications, [{ actors: [a, b], ref: a }, { actors: [b, a], ref: b }])
  assert.equal((await store.notices(a, [pairKey(a, b)]))[0].version, 2)
})

test('Gomoku: a completed game cannot accept moves and a rematch fences stale revisions', async () => {
  const { store, rows } = state()
  let game = await store.start(a, b, 1, 1)
  for (let i = 0; i < 4; i += 1) {
    game = await store.move(b, a, game.id, game.version, 10, i)
    game = await store.move(a, b, game.id, game.version, 2 + i, 1)
  }
  assert.equal(game.status, 'won')
  assert.equal(game.winner, 'black')
  assert.equal(game.turn, null)
  assert.deepEqual(rows.get(pairKey(a,b)).pendingResults[0].card.gameBoard,
    {moves:[16,10,17,25,18,40,19,55,20],line:[16,17,18,19,20]})
  assert.deepEqual(game.winningLine, Array.from({ length: 5 }, (_, i) => ({ x: 1 + i, y: 1 })))
  await assert.rejects(store.move(b, a, game.id, game.version, 7, 7), { status: 409 })
  await assert.rejects(store.start(b,a,7,7), {status:409})
  const [one,two]=await Promise.allSettled([
    store.negotiate(b,a,{gameId:game.id,version:game.version,type:'rematch',decision:'request'}),
    store.negotiate(a,b,{gameId:game.id,version:game.version,type:'rematch',decision:'request'}),
  ])
  assert.equal([one,two].filter(t=>t.status==='fulfilled').length,1)
  const from=b,to=a,open=await store.get(from,to)
  assert.equal(open.id,game.id);assert.deepEqual(open.moves,game.moves)
  const action={gameId:open.id,version:open.version,offerId:open.offer.id,type:'rematch',decision:'accept'}
  const initiator=open.offer.mine?from:to,other=open.offer.mine?to:from
  await assert.rejects(store.negotiate(initiator,other,action),{status:403})
  const next=await store.negotiate(other,initiator,action)
  assert.notEqual(next.id,game.id)
  assert.equal(next.you,other===b?'black':'white');assert.deepEqual(next.moves,[])
  assert.equal(next.version,1);assert.equal(next.invite,undefined)
  assert.equal((await store.history(a,b)).history[0].id,game.id)
  assert.equal((await store.history(a,b,game.id)).game.moves.length,game.moves.length)
  assert.equal((await store.history(outsider,b,game.id)).game,null)
  assert.equal((await store.history(a,b,next.id)).game,null)
  await assert.rejects(store.move(a,b,game.id,1,8,8),{status:404})
  const chess=await store.move(b,a,next.id,1,8,8)
  assert.equal(chess.moves.length,1)
})

test('Gomoku: a full board without five is a draw', async () => {
  const { store, rows } = state()
  const id = pairKey(a, b)
  const game = await store.start(a, b, 0, 0)
  const row = rows.get(id)
  // Offset the BBWW pattern two columns on alternating rows to avoid runs of five.
  const pattern = (x, y) => (((14 - x) + 2 * (y % 2)) % 4 < 2) ? 'black' : 'white'
  row.moves = Array.from({ length: 224 }, (_, n) => ({ x: n % 15, y: Math.floor(n / 15), player: pattern(n % 15, Math.floor(n / 15)) }))
  assert.equal(row.moves.filter(move => move.player === 'black').length, 112)
  row.turn = pattern(14, 14)
  assert.equal(row.turn, 'black')
  row.version = 224
  const result = await store.move(row.turn === 'black' ? a : b, row.turn === 'black' ? b : a, game.id, 224, 14, 14)
  assert.equal(result.status, 'draw')
  assert.equal(result.winner, null)
  assert.equal(result.turn, null)
})

test('Gomoku HTTP: require a current friend every read and write, keep the game private', async (t) => {
  const { store, notifications } = state()
  const reminders = []
  const app = new Koa()
  app.use(async (ctx, next) => { try { await next() } catch (error) { ctx.status = error.status || 500; ctx.body = { message: error.message } } })
  app.use(body({ multipart: false }))
  let accepted = true
  const router = createRouter({
    gameStore: store,
    notify: (...args) => reminders.push(args),
    getUser: async (token) => {
      const id = ({ fixtureA: a, fixtureB: b, fixtureC: outsider })[token]
      if (!id) throw new HttpError('请登录', 401)
      return { _id: id }
    },
    friendProfile: async (userId, peerId) => ({ friendStatus: accepted && pairKey(userId, peerId) === pairKey(a, b) ? 'friend' : 'available' }),
  })
  app.use(router.routes()).use(router.allowedMethods())
  const server = app.listen(0, '127.0.0.1')
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)) })
  await once(server, 'listening')
  const base = 'http://127.0.0.1:' + server.address().port + '/api/pets/games/gomoku'
  const request = (path, token, payload) => fetch(base + path, payload ?
    { method: 'POST', headers: { Authorization: token, 'Content-Type': 'application/json' }, body: JSON.stringify(payload) } :
    { headers: { Authorization: token } })
  assert.equal((await request('?peerId=' + b, '')).status, 401)
  assert.equal((await request('/start', 'fixtureC', { peerId: b, x: 7, y: 7 })).status, 404)
  const invite = (await (await request('/start','fixtureA',{peerId:b,x:5,y:5})).json()).data.game
  assert.equal((await request('/decline','fixtureA',{peerId:b,gameId:invite.id})).status,403)
  const responseToInvite = await request('/decline','fixtureB',{peerId:a,gameId:invite.id})
  assert.equal(responseToInvite.status,200)
  assert.equal((await responseToInvite.json()).data.game.status,'declined')
  assert.equal((await (await request('?peerId='+b,'fixtureA')).json()).data.game.status,'declined')
  assert.equal(reminders.length,1)
  notifications.length = reminders.length = 0
  const response = await request('/start', 'fixtureA', { peerId: b, x: 7, y: 7 })
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('cache-control'), 'private, no-store')
  assert.equal(response.headers.get('vary'), 'Authorization')
  const { data: { game } } = await response.json()
  const read = await request('?peerId=' + a, 'fixtureB')
  assert.equal(read.status, 200)
  assert.equal((await read.json()).data.game.id, game.id)
  const firstReply = await request('/move', 'fixtureB', { peerId: a, gameId: game.id, version: 1, x: 8, y: 8 })
  assert.equal(firstReply.status, 200)
  const nextMove = await request('/move', 'fixtureA', { peerId: b, gameId: game.id, version: 2, x: 7, y: 8 })
  assert.equal(nextMove.status, 200)
  assert.deepEqual(reminders.map(([,target,kind,id])=>[target.peerId,kind,id]), [[b,'gomokuStart',game.id]])
  const resign = await request('/resign', 'fixtureA', { peerId:b, gameId:game.id, version:3 })
  assert.equal(resign.status, 200)
  assert.equal((await resign.json()).data.game.winner, 'white')
  const opponent = (await (await request('?peerId=' + a, 'fixtureB')).json()).data.game
  assert.deepEqual(opponent.record,{wins:1,losses:0,draws:0})
  assert.equal(opponent.endReason, 'resigned')
  assert.equal(opponent.resignedBy, 'black')
  assert.deepEqual(notifications.map(row=>row.actors), [[a,b],[b,a],[a,b],[a,b]])
  assert.equal(reminders.length, 2)
  assert.equal(reminders[1][2],'gomokuResult')
  assert.equal(reminders[1][6],'peer')
  assert.match(reminders[1][5],/白棋获胜.*认输/)
  assert.deepEqual(reminders[1][8].gameBoard,{moves:[112,128,127],line:[]})
  assert.equal((await request('/start','fixtureA',{peerId:b,x:5,y:5})).status,409)
  const rematch = await request('/offer','fixtureA',{peerId:b,gameId:game.id,version:4,type:'rematch',decision:'request'})
  assert.equal(rematch.status,200)
  const offered = (await rematch.json()).data.game
  assert.equal(offered.offer.type,'rematch')
  assert.equal(reminders.length,2)
  accepted = false
  assert.equal((await request('/resign', 'fixtureB', { peerId:a, gameId:game.id, version:4 })).status, 404)
  assert.equal((await request('?peerId=' + a, 'fixtureB')).status, 404)
  assert.equal((await request('/move', 'fixtureB', { peerId: a, gameId: game.id, version: 1, x: 8, y: 8 })).status, 404)
  assert.equal((await store.get(a, b)).version, offered.version)
})

test('Gomoku: pending invite can be cancelled or expires; a begun game does neither', async () => {
  let t=1_800_000_000_000
  const {store}=state(()=>new Date(t))
  let game=await store.start(a,b,7,7)
  assert.equal(game.invite.remainingMs,300_000)
  assert.equal((await store.get(b,a)).invite.canCancel,false)
  await assert.rejects(store.cancel(b,a,game.id),{status:403})
  const first=game.id
  assert.equal((await store.cancel(a,b,first)).status,'cancelled')
  assert.equal((await store.cancel(a,b,first)).status,'cancelled')
  assert.deepEqual(await store.notices(b,[pairKey(a,b)]),[])
  game=await store.start(a,b,7,7)
  t+=300_000
  assert.equal((await store.get(a,b)).status,'expired')
  await assert.rejects(store.move(b,a,game.id,game.version,8,8),{status:409})
  assert.deepEqual(await store.notices(b,[pairKey(a,b)]),[])
  const next=await store.start(a,b,7,7)
  assert.notEqual(next.id,game.id)
  await assert.rejects(store.cancel(a,b,first),{status:404})
  const joined=await store.move(b,a,next.id,next.version,8,7)
  assert.equal(joined.invite,undefined)
  t+=300_000
  assert.equal((await store.get(a,b)).status,'active')
  await assert.rejects(store.cancel(a,b,next.id),{status:409})
})

test('Gomoku: either player can end an accepted game; stale, repeated or competing writes are fenced', async () => {
  for (const ender of [a,b]) {
    const { store, notifications } = state()
    const started = await store.start(a,b,7,7)
    assert.equal(started.canResign, false)
    await assert.rejects(store.resign(a,b,started.id,1),{status:409})
    await assert.rejects(store.resign(b,a,started.id,1),{status:409})
    const active = await store.move(b,a,started.id,1,8,8)
    assert.equal(active.canResign,true)
    const peer = ender === a ? b : a
    await assert.rejects(store.resign(ender,peer,active.id,1),{status:409})
    const ended = await store.resign(ender,peer,active.id,2)
    assert.equal(ended.status,'won')
    assert.equal(ended.turn,null)
    assert.equal(ended.canResign,false)
    assert.equal(ended.resignedBy,ender === a ? 'black' : 'white')
    assert.notEqual(ended.winner,ended.resignedBy)
    assert.equal((await store.get(peer,ender)).endReason,'resigned')
    assert.deepEqual(await store.resign(ender,peer,active.id,2),ended)
    await assert.rejects(store.resign(peer,ender,active.id,3),{status:409})
    await assert.rejects(store.move(a,b,active.id,3,5,5),{status:409})
    assert.equal(notifications.length,3)
    const invite=await store.negotiate(ender,peer,{gameId:ended.id,version:ended.version,type:'rematch',decision:'request'})
    assert.notEqual((await store.negotiate(peer,ender,{gameId:invite.id,version:invite.version,type:'rematch',decision:'accept',offerId:invite.offer.id})).id,active.id)
    await assert.rejects(store.resign(ender,peer,active.id,3),{status:404})
  }
  const { store } = state()
  const game = await store.start(a,b,7,7)
  await store.move(b,a,game.id,1,8,8)
  const race = await Promise.allSettled([store.resign(a,b,game.id,2),store.resign(b,a,game.id,2)])
  assert.equal(race.filter(x=>x.status==='fulfilled').length,1)
  assert.equal((await store.get(a,b)).version,3)
})

test('Gomoku: invited player can decline without a loss; both players see the result and can start again', async () => {
  const {store,notifications}=state()
  const invite=await store.start(a,b,7,7)
  assert.equal(invite.invite.canDecline,false)
  assert.equal((await store.get(b,a)).invite.canDecline,true)
  await assert.rejects(store.decline(a,b,invite.id),{status:403})
  const result=await store.decline(b,a,invite.id)
  assert.equal(result.status,'declined')
  assert.equal(result.winner,null)
  assert.equal(result.turn,null)
  assert.equal(result.invite,undefined)
  assert.equal((await store.get(a,b)).status,'declined')
  assert.deepEqual(await store.decline(b,a,invite.id),result)
  assert.deepEqual(await store.notices(b,[pairKey(a,b)]),[])
  assert.equal(notifications.length,2)
  await assert.rejects(store.move(b,a,invite.id,result.version,8,8),{status:409})
  const rematch=await store.start(a,b,7,7)
  await store.move(b,a,rematch.id,rematch.version,8,8)
  await assert.rejects(store.decline(b,a,rematch.id),{status:409})
  const nextSetup=state()
  const last=await nextSetup.store.start(a,b,7,7)
  const actions=await Promise.allSettled([nextSetup.store.decline(b,a,last.id),nextSetup.store.move(b,a,last.id,1,8,8)])
  assert.equal(actions.filter(x=>x.status==='fulfilled').length,1)
})

test('guest opens on an empty board, with correct invitation rights and no timeout after joining', async () => {
  let time = new Date()
  const {store} = state(() => time)
  const invite = await store.start(a,b,undefined,undefined,true)
  assert.equal(invite.you,'white')
  assert.equal((await store.get(b,a)).invite.canDecline,true)
  assert.equal(invite.invite.canCancel,true)
  assert.deepEqual(invite.moves,[])
  assert.equal((await store.notices(b,[pairKey(a,b)]))[0].event,'invite')
  await assert.rejects(store.cancel(b,a,invite.id),{status:403})
  await assert.rejects(store.move(a,b,invite.id,1,7,7),{status:409})
  const joined = await store.move(b,a,invite.id,1,7,7)
  assert.equal(joined.invite,undefined)
  time = new Date(+time+310000)
  assert.equal((await store.notices(a,[pairKey(a,b)]))[0].event,'turn')
  assert.equal((await store.move(a,b,invite.id,2,8,7)).version,3)
})

test('interrupted settlement, process restart and simultaneous replay send one card without replaying moves', async t => {
  const {store,rows,collection}=state()
  const {deliver,replay}=require('../src/services/petResultOutbox')
  const model=require('../src/models/petChatMessage')
  const friendship=require('../src/models/petFriendship')
  const push=require('../src/services/petChatPushService')
  const {sendGameReminder}=require('../src/services/petGameReminder')
  let failed=true
  const cards=new Map()
  t.mock.method(friendship,'findById',()=>({lean:async()=>({active:true,memberIds:[a,b],blockedBy:[],conversationId:'pet-friends:'+a+':'+b})}))
  t.mock.method(model,'findOneAndUpdate',({clientId},update)=>({lean:async()=>{
    if(failed)throw Error('offline')
    if(!cards.has(clientId))cards.set(clientId,{...update.$setOnInsert,_id:'d'.repeat(24)})
    return cards.get(clientId)
  }}))
  t.mock.method(push,'publish',async()=>{})
  let game=await store.start(a,b,0,0)
  game=await store.move(b,a,game.id,1,0,1)
  game=await store.resign(a,b,game.id,2)
  const id=pairKey(a,b), e=rows.get(id).pendingResults[0]
  assert.equal(e.card.outcome,'peer')
  assert.equal(await deliver(collection,id,e,sendGameReminder),undefined)
  assert.equal(rows.get(id).pendingResults.length,1)
  // A new game can begin before delivery. The committed result survives rollover and restart.
  const offer=await store.negotiate(b,a,{gameId:game.id,version:game.version,type:'rematch',decision:'request'})
  const accepted=await store.negotiate(a,b,{gameId:offer.id,version:offer.version,type:'rematch',decision:'accept',offerId:offer.offer.id})
  assert.deepEqual(accepted.moves,[])
  const next=await store.move(b,a,accepted.id,accepted.version,1,1)
  const saved=structuredClone(rows.get(id))
  const recovered={
    find:()=>({limit:()=>({toArray:async()=>[structuredClone(saved)]})}),
    updateOne:async(_filter,op)=>{saved.pendingResults=saved.pendingResults.filter(p=>p.key!==op.$pull.pendingResults.key)}
  }
  failed=false
  await Promise.all([replay(recovered,{},a,sendGameReminder),replay(recovered,{},b,sendGameReminder)])
  assert.equal(cards.size,1); assert.equal(saved.pendingResults.length,0)
  assert.deepEqual([...cards.values()][0].gameBoard,{moves:[0,15],line:[]})
  assert.equal(saved.gameId,next.id); assert.equal(saved.moves.length,1)
  assert.deepEqual(saved.records[b],{wins:1,losses:0,draws:0})
})

test('Gomoku: undo/draw require the other player, and expiring a request never changes the board',async()=>{
  let n=Date.now();const {store,rows}=state(()=>new Date(n))
  let game=await store.start(a,b,7,7)
  game=await store.move(b,a,game.id,game.version,8,8)
  const req=type=>({gameId:game.id,version:game.version,type,decision:'request'})
  await assert.rejects(store.negotiate(a,b,req('undo')),{status:409})
  game=await store.negotiate(b,a,req('undo'))
  assert.equal(game.moves.length,2)
  const answer={gameId:game.id,version:game.version,type:'undo',offerId:game.offer.id,decision:'accept'}
  await assert.rejects(store.negotiate(b,a,answer),{status:403})
  n+=301000;await assert.rejects(store.negotiate(a,b,answer),{status:409})
  game=await store.negotiate(b,a,req('undo'))
  game=await store.negotiate(a,b,{...answer,version:game.version,offerId:game.offer.id})
  assert.equal(game.moves.length,1);assert.equal(game.turn,'white')
  game=await store.negotiate(a,b,req('draw'))
  game=await store.negotiate(b,a,{gameId:game.id,version:game.version,type:'draw',offerId:game.offer.id,decision:'accept'})
  assert.equal(game.status,'draw');assert.equal(game.endReason,'agreed')
  assert.equal(rows.get(pairKey(a,b)).pendingResults.length,1)
})
