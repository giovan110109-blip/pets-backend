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
  const { store } = state()
  let game = await store.start(a, b, 1, 1)
  for (let i = 0; i < 4; i += 1) {
    game = await store.move(b, a, game.id, game.version, 10, i)
    game = await store.move(a, b, game.id, game.version, 2 + i, 1)
  }
  assert.equal(game.status, 'won')
  assert.equal(game.winner, 'black')
  assert.equal(game.turn, null)
  assert.deepEqual(game.winningLine, Array.from({ length: 5 }, (_, i) => ({ x: 1 + i, y: 1 })))
  await assert.rejects(store.move(b, a, game.id, game.version, 7, 7), { status: 409 })
  const next = await store.start(b, a, 7, 7)
  assert.notEqual(next.id, game.id)
  assert.equal(next.you, 'black')
  assert.equal(next.version, 1)
  await assert.rejects(store.move(a, b, game.id, 1, 8, 8), { status: 404 })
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
  const { store } = state()
  const app = new Koa()
  app.use(async (ctx, next) => { try { await next() } catch (error) { ctx.status = error.status || 500; ctx.body = { message: error.message } } })
  app.use(body({ multipart: false }))
  let accepted = true
  const router = createRouter({
    gameStore: store,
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
  const response = await request('/start', 'fixtureA', { peerId: b, x: 7, y: 7 })
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('cache-control'), 'private, no-store')
  assert.equal(response.headers.get('vary'), 'Authorization')
  const { data: { game } } = await response.json()
  const read = await request('?peerId=' + a, 'fixtureB')
  assert.equal(read.status, 200)
  assert.equal((await read.json()).data.game.id, game.id)
  accepted = false
  assert.equal((await request('?peerId=' + a, 'fixtureB')).status, 404)
  assert.equal((await request('/move', 'fixtureB', { peerId: a, gameId: game.id, version: 1, x: 8, y: 8 })).status, 404)
  assert.equal((await store.get(a, b)).version, 1)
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
