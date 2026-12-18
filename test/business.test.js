const test = require('node:test')
const assert = require('node:assert/strict')
const { createServer } = require('node:http')
const { mkdtemp, rm, readFile, writeFile } = require('node:fs/promises')
const { join } = require('node:path')
const { tmpdir } = require('node:os')
const { once } = require('node:events')
const { randomUUID, randomBytes, createHash } = require('node:crypto')
const mongoose = require('mongoose')
const sharp = require('sharp')
const { WebSocket } = require('ws')
const { start } = require('../src/index')

const id = (suffix) => new mongoose.Types.ObjectId('6762191111111111111111' + suffix)
const a = id('10'), b = id('11'), outsider = id('12')
const admin = id('13')
const accountTokens = new Map([a, b, outsider].map((key, ix) => ['Bearer pets_' + String(ix + 1).repeat(64), String(key)]))
const [alice, bob, eve] = Array.from(accountTokens.keys())
const productBearer = 'Bearer product-fixture-read-0001'
const adminBearer = 'Bearer admin-fixture-full-0001'
const limitedBearer = 'Bearer admin-fixture-limited-0001'
const petOnlyBearer = 'Bearer admin-fixture-petonly-0001'
const close = (s) => new Promise(resolve => s.close(resolve))

test('migrated features with isolated Mongo, original-authority contract and actual WebSocket', { skip: !process.env.PET_TEST_MONGO_PORT }, async (t) => {
  const port = process.env.PET_TEST_MONGO_PORT, password = process.env.PET_TEST_MONGO_PASSWORD
  assert.match(port, /^\d{1,5}$/); assert.match(password, /^[a-f0-9]{24,64}$/)
  const name = 'pets_business_test_' + randomUUID().replaceAll('-', '')
  const uri = 'mongodb://fixtureAdmin:' + password + '@127.0.0.1:' + port + '/' + name + '?authSource=admin'
  const seed = await mongoose.createConnection(uri, { serverSelectionTimeoutMS: 3000 }).asPromise()
  t.after(() => seed.close())
  const dir = await mkdtemp(join(tmpdir(), 'pets-business-test-'))
  process.env.UPLOAD_FILES_DIR = dir
  process.env.PET_RELEASES_DIR = join(dir, 'releases')
  t.after(() => rm(dir, { recursive: true, force: true }))
  await seed.db.collection('users').insertMany([a, b, outsider, admin].map((_id, ix) => ({ _id, status: 'active', username: 'fixture-' + ix, nickname: ['甲','乙','外部','后台'][ix] })))
  await seed.db.collection('petrelationships').insertOne({ _id:'legacy', memberIds:[a,b], active:true, threadKey:'legacy-chat-fixture' })
  const denied = new Set()
  let unavailable = false
  let rateLimited = false
  const auth = createServer((req, res) => {
    const finish = (code, data) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ code, success:code === 200, data })) }
    if (unavailable || !req.headers['x-request-timestamp']) return finish(503, null)
    const bearer = req.headers.authorization
    if (req.url === '/api/pets/auth/session') {
      if (rateLimited) {
        res.setHeader('Retry-After', '7')
        return finish(429, null)
      }
      const user = accountTokens.get(bearer)
      if (!user) return finish(401, null)
      if (denied.has(user)) return finish(403, null)
      return finish(200, { account: { id: user, nickname: user === String(a) ? '甲' : '乙' } })
    }
    if (req.url === '/api/admin/verify') {
      if (![adminBearer, limitedBearer, petOnlyBearer].includes(bearer)) return finish(401, null)
      return finish(200, { valid: true, user: {
        _id:String(admin), petOnlyAccount: bearer === petOnlyBearer,
        permissionCodes: bearer === limitedBearer ? [] : ['admin.pet-assets.manage','admin.pet-overview.read','admin.pet-releases.read'],
      } })
    }
    const match = /^\/api\/admin\/users\/([0-9a-f]{24})\/products\/desktop-pets\/access$/.exec(req.url)
    if (match && bearer === productBearer) return finish(200, { accessEnabled: !denied.has(match[1]), productStatus: 'active' })
    return finish(404, null)
  })
  auth.listen(0, '127.0.0.1'); await once(auth, 'listening'); t.after(() => close(auth))
  const { server, db, stopPush } = await start({
    HOST: '127.0.0.1', PORT: '0', PETS_MONGO_URI: uri, PETS_FILES_DIR: dir, UPLOAD_FILES_DIR: dir,
    PETS_BUSINESS_ENABLED:'1', PETS_RELEASES_ENABLED:'1', PET_RELEASES_DIR:process.env.PET_RELEASES_DIR, PETS_AUTHORITY_ORIGIN:'http://127.0.0.1:' + auth.address().port,
    PETS_AUTHORITY_PRODUCT_TOKEN: productBearer.slice(7),
  })
  t.after(async () => { stopPush(); await close(server); await db.disconnect() })
  // Existing indexes are installed by the old service in production. Seed only the disposable database.
  await Promise.all(Object.values(mongoose.models).filter(m => m.modelName !== 'User').map(m => m.createIndexes()))
  const base = 'http://127.0.0.1:' + server.address().port
  const call = async (path, bearer, body, status = 200, method = body ? 'POST' : 'GET') => {
    const headers = bearer ? { Authorization: bearer } : {}
    if (body) headers['Content-Type'] = 'application/json'
    const r = await fetch(base + path, { method, headers, body: body && JSON.stringify(body) })
    assert.equal(r.status, status, path + ': ' + (r.status === status ? '' : await r.text()))
    return r.headers.get('content-type')?.includes('application/json') ? (await r.json()).data : undefined
  }
  await call('/api/pets/auth/session', alice, null, 404)
  await call('/api/pets/friends', null, null, 401)
  await call('/api/admin/pet-assets?kind=role', alice, null, 401)
  await call('/api/admin/pet-assets?kind=role', limitedBearer, null, 403)
  await call('/api/admin/pet-assets?kind=role', petOnlyBearer, null, 403)
  await call('/api/admin/pet-overview/users', adminBearer, null, 404)
  rateLimited = true
  const deferred = await fetch(base + '/api/pets/friends?groups=1', { headers: { Authorization: alice } })
  assert.equal(deferred.status, 429)
  assert.equal(deferred.headers.get('retry-after'), '7')
  assert.deepEqual((await deferred.json()).details, { code:'PET_SESSION_RATE_LIMIT', retryAfterSeconds:7 })
  rateLimited = false
  const roster = await call('/api/pets/friends?groups=1', alice)
  assert.equal(roster.mentionsVersion, 1)
  assert.equal(roster.mentionAllVersion, 1)
  assert.equal(roster.pushVersion, 1)
  assert.equal(roster.gamesVersion, 1)
  const fresh = await call('/api/pets/friends', eve)
  const applied = await call('/api/pets/friends/requests', alice, { code: fresh.code })
  await call('/api/pets/friends/requests/' + applied.id + '/respond', eve, { action: 'accept' })
  const gameBase = '/api/pets/games/'
  const chess = (await call(gameBase + 'gomoku/start', alice, {peerId:String(outsider),x:7,y:7})).game
  const drawing = (await call(gameBase + 'draw/start', alice, {peerId:String(outsider),termId:'litter-box',
    strokes:[{color:'#353535',width:4,erase:false,points:[[.2,.3],[.4,.35]]}]})).game
  const plainPoll = await call('/api/pets/chat/poll?all=1', eve)
  assert.equal(plainPoll.gameNotices, undefined)
  const gamePoll = await call('/api/pets/chat/poll?all=1&gameNotices=1', eve)
  assert.equal(gamePoll.gameNotices.length, 2)
  assert.equal(gamePoll.gameNotices.find(n=>n.kind==='gomoku').gameId,chess.id)
  const incomingDraw=gamePoll.gameNotices.find(n=>n.kind==='draw')
  assert.equal(incomingDraw.gameId,drawing.id)
  assert.equal(incomingDraw.term, undefined)
  assert.equal(incomingDraw.strokes, undefined)
  const replayStart=await call(gameBase+'gomoku/start',alice,{peerId:String(outsider),x:8,y:8})
  assert.equal(replayStart.game.id,chess.id)
  const moves=await call(gameBase+'gomoku/move',eve,{peerId:String(a),gameId:chess.id,version:chess.version,x:8,y:8})
  assert.equal(moves.game.version,2)
  const opponentThread = 'pet-friends:' + [String(a),String(outsider)].sort().join(':')
  const gameMessages = (await call('/api/pets/chat/messages?'+new URLSearchParams({conversationId:opponentThread}),eve)).messages
  assert.equal(gameMessages.filter(row=>row.kind==='reminder'&&row.text.includes('邀请你下一局五子棋')).length,1)
  assert.equal(gameMessages.filter(row=>row.kind==='reminder'&&row.text.includes('发了一张你画我猜')).length,1)
  // Turns are signaled by gameNotices below, not persisted as chat bubbles.
  assert.equal(gameMessages.filter(row=>row.kind==='reminder'&&row.text.includes('五子棋轮到你了')).length,0)
  assert.ok(!gameMessages.some(row=>row.text.includes('猫砂盆')))
  const directHistory = () => call('/api/pets/chat/messages?conversationId='+opponentThread,eve)
  const sendMixed = text => call('/api/pets/chat/messages',alice,{conversationId:opponentThread,kind:'text',clientId:randomUUID(),text})
  const earlier = await sendMixed('游戏后的第一条')
  const later = await sendMixed('跳转的目标')
  const mixed = await directHistory()
  assert.equal(mixed.exactRead,true)
  assert.equal(mixed.firstUnread,earlier.id)
  const result = await call('/api/pets/chat/ack',eve,{conversationId:opponentThread,readIds:[later.id],syncRead:true})
  assert.equal(result.ordinaryUnreadCount,1)
  assert.equal((await directHistory()).firstUnread,earlier.id)
  await call('/api/pets/chat/ack',eve,{conversationId:opponentThread,readIds:[earlier.id]})
  assert.equal((await directHistory()).firstUnread,undefined)
  const answered=await call(gameBase+'draw/guess',eve,{peerId:String(a),gameId:drawing.id,answer:'猫砂盆'})
  assert.equal(answered.game.status,'revealed')
  const nextPoll = await call('/api/pets/chat/poll?all=1&gameNotices=1', eve)
  assert.deepEqual(nextPoll.gameNotices.map(n=>n.kind),[])
  const senderPoll=await call('/api/pets/chat/poll?all=1&gameNotices=1',alice)
  assert.ok(senderPoll.gameNotices.some(n=>n.kind==='gomoku'&&n.version===2))
  const direct = await call('/api/pets/chat/messages', alice, { conversationId:'legacy-chat-fixture', kind:'text', clientId:randomUUID(), text:'新服务私聊' })
  assert.ok((await call('/api/pets/chat/messages?conversationId=legacy-chat-fixture', bob)).messages.some(item => item.id === direct.id))
  const directory = await call('/api/pets/friends', alice)
  const newFriend = directory.friendships.find(item => item.peer.id === String(outsider))
  const heart = await call('/api/pets/chat/messages', eve, { conversationId:newFriend.conversationId, kind:'heart', clientId:randomUUID() })
  assert.equal(heart.kind, 'heart')
  const created = await call('/api/pets/chat/groups', alice, { name:'隔离群聊', memberIds:[String(b)] })
  const invitation = created.invitationResults[0].invitationId
  await call('/api/pets/chat/group-invitations/' + invitation + '/respond', bob, { action: 'accept' })
  const ws = new WebSocket(base.replace('http:', 'ws:') + '/api/pets/chat/push')
  t.after(() => ws.terminate())
  await once(ws, 'open')
  const got = []
  ws.on('message', data => got.push(JSON.parse(data.toString()).type))
  const wait = async (want) => {
    for (let i=0;i<60;i++) { if (got.includes(want)) return; await new Promise(r=>setTimeout(r, 20)) }
    assert.fail('missing websocket event: ' + want)
  }
  ws.send(JSON.stringify({ type:'auth', token:bob.slice(7) }))
  await wait('ready')
  const sent = await call('/api/pets/chat/messages', alice, { conversationId:created.conversationId, kind:'text', clientId:randomUUID(), text:'新服务群消息' })
  await wait('changed')
  const history = await call('/api/pets/chat/messages?conversationId=' + created.conversationId, bob)
  assert.equal(history.messages.at(-1).id, sent.id)
  await call('/api/pets/chat/messages?conversationId=' + created.conversationId, eve, null, 404)
  const online = await call('/api/pets/presence', alice, { userIds:[String(b)], conversationId:created.conversationId })
  assert.deepEqual(online.onlineIds, [String(b)])
  const syncQuery = '/api/pets/chat/poll?all=1&groups=1&sync=1'
  const cursorBeforeSleep = (await call(syncQuery, bob)).sync.cursor
  ws.close()
  await once(ws, 'close')
  const asleep = await call('/api/pets/chat/messages', alice, {
    conversationId:created.conversationId, kind:'text', clientId:randomUUID(), text:'休眠期间收到的群消息',
  })
  const catchup = await call(syncQuery + '&after=' + cursorBeforeSleep, bob)
  assert.deepEqual(catchup.sync.messages.map(row=>row.id), [asleep.id], 'cursor retrieves only new persisted messages after socket disconnect')
  assert.equal(catchup.sync.reset, false)
  assert.equal(catchup.unread, true)
  assert.equal(catchup.conversations.find(row=>row.conversationId===created.conversationId).unread, true)
  const follow = await call(syncQuery + '&after=' + catchup.sync.cursor, bob)
  assert.deepEqual(follow.sync.messages, [], 'advanced cursor does not fan out the same message again')
  assert.equal(follow.unread, true, 'incremental delivery is not a read receipt')
  const broadcast = { conversationId:created.conversationId, kind:'text', clientId:randomUUID(),
    text:'@全体成员 明天见', mentionAll:true }
  const everybody = await call('/api/pets/chat/messages', alice, broadcast)
  assert.equal(everybody.mentionAll, true)
  assert.deepEqual(everybody.mentionIds, [String(b)], 'only current peers, not sender or outsider')
  assert.equal((await call('/api/pets/chat/messages', alice, broadcast)).id, everybody.id, 'broadcast retry uses saved recipients')
  await call('/api/pets/chat/messages', alice, { ...broadcast, mentionAll:undefined }, 409)
  await call('/api/pets/chat/messages', alice, { ...broadcast, mentionIds:[String(b)] }, 400)
  await call('/api/pets/chat/messages', alice, { ...broadcast, conversationId:'legacy-chat-fixture' }, 400)
  const mentionPoll = await call('/api/pets/chat/poll?all=1&groups=1', bob)
  assert.equal(mentionPoll.conversations.find(row=>row.conversationId===created.conversationId).mentionedUnread,true)
  // Reading the later mention must leave earlier unseen messages intact.
  const exact = {conversationId:created.conversationId, readIds:[everybody.id], includeMentions:true}
  const partial = await call('/api/pets/chat/ack', bob, exact)
  assert.equal(partial.exactRead, true)
  assert.equal(partial.mentionedUnread, false)
  assert.equal(partial.ordinaryUnreadCount, 2)
  assert.equal((await call('/api/pets/chat/ack', bob, exact)).ordinaryUnreadCount, 2)
  assert.equal((await call('/api/pets/chat/messages?conversationId='+created.conversationId,bob)).firstUnread,sent.id)
  await call('/api/pets/chat/ack',bob,{...exact,readThrough:everybody.id},400)
  await call('/api/pets/chat/ack',bob,{...exact,readIds:Array(31).fill(sent.id)},400)
  await call('/api/pets/chat/ack',eve,exact,404)
  const mentionRead = await call('/api/pets/chat/ack', bob, {
    conversationId:created.conversationId, readThrough:everybody.id, includeMentions:true,
  })
  assert.equal(mentionRead.mentionedUnread,false)

  await call('/api/pets/quick-reminders/active-role', bob, { roleKey:'jingjing', source:'selection' }, 200, 'PUT')
  const choices = await call('/api/pets/quick-reminders?roleActions=1&conversationId=legacy-chat-fixture', alice)
  assert.equal(choices.roleKey, 'jingjing')
  assert.ok(choices.motions.length)
  // Same-size public assets are not interchangeable between characters.
  const coffee = { _id: new mongoose.Types.ObjectId(), name: '婧婧新咖啡', roleId: 'jingjing', digest: 'fixture-role-matching' }
  const filename = 'pet-community-' + coffee._id + '-0.webp'
  const sprite = await sharp({ create:{width:192,height:208,channels:4,background:{r:200,g:80,b:20,alpha:.75}} }).webp().toBuffer()
  coffee.importedBy = b
  coffee.files = [{filename,name:'sheet.webp',bytes:sprite.length,sha256:createHash('sha256').update(sprite).digest('hex')}]
  await writeFile(join(dir,filename),sprite)
  const wrongRole = { _id: new mongoose.Types.ObjectId(), name: '其它角色咖啡', roleId: 'chibi-glasses', digest: 'fixture-role-mismatch' }
  await seed.db.collection('petpublicassets').insertMany([coffee, wrongRole].map(asset => ({
    ...asset, kind: 'action', frameWidth: 192, frameHeight: 208, deleting: false,
  })))
  const action = item => 'public-action-' + String(item._id)
  const conv = 'legacy-chat-fixture'
  const listChoices = () => call('/api/pets/quick-reminders?roleActions=1&conversationId=' + conv, alice)
  const prefs = (items, revision, status=200) => call('/api/pets/quick-reminders/role-preferences/jingjing', bob, {items,revision}, status, 'PUT')
  const request = { conversationId:conv, kind:'reminder', reminderId:action(coffee), reminderRole:'jingjing', text:'喝杯咖啡', clientId:randomUUID() }
  const sendReminder = (body, status=200) => call('/api/pets/chat/messages', alice, body, status)
  assert.deepEqual((await listChoices()).extensions, [], 'public assets alone do not grant a friend trigger')
  await sendReminder(request, 409)
  await prefs([{id:action(wrongRole)}], 0, 400)
  await prefs([{id:action(coffee)}], 0)
  assert.deepEqual((await listChoices()).extensions.map(({id}) => id), [action(coffee)])
  await sendReminder({...request, reminderId:action(wrongRole)}, 409)
  const reminder = await sendReminder(request)
  assert.equal(reminder.reminderAction.assetId, String(coffee._id))
  await prefs([{id:action(coffee),hidden:true}], 1)
  assert.deepEqual((await listChoices()).extensions, [])
  assert.equal((await sendReminder(request)).id, reminder.id, 'retry returns the existing message rather than re-triggering')
  await sendReminder({...request,clientId:randomUUID()}, 409)
  await prefs([{id:action(coffee),hidden:false}], 2)
  // Match the desktop's publish-local flow: owner lookup preflight, multipart
  // publication, then verify the uploaded action is linked to this account.
  const ownerBase = '/api/pets/assets/owned-actions?roleId=jingjing&ids='
  assert.deepEqual((await call(ownerBase,bob)).items,[])
  const ownUpload = new FormData()
  ownUpload.append('metadata',JSON.stringify({kind:'action',roleId:'jingjing',name:'模拟本机动作',
    frameWidth:192,frameHeight:208,frameCount:1,frameMs:120}))
  ownUpload.append('file',new Blob([sprite],{type:'image/webp'}),'sheet.webp')
  const ownResponse = await fetch(base+'/api/upload',{method:'POST',headers:{Authorization:bob,'x-pets-public-asset':'1'},body:ownUpload})
  assert.equal(ownResponse.status,201)
  const published = (await ownResponse.json()).data
  assert.equal(published.roleId,'jingjing')
  assert.deepEqual((await call(ownerBase+published.id,bob)).items,[{id:published.id,hidden:false}])
  assert.deepEqual((await call(ownerBase+published.id,alice)).items,[])
  assert.equal((await fetch(base+published.files[0].path)).status,200)

  const statusPath = '/api/pets/assets/owned-actions?roleId=jingjing&ids=' + coffee._id
  const detailPath = '/api/pets/assets/' + coffee._id
  const setVisibility = (bearer, hidden, status=200) => call(detailPath+'/visibility',bearer,{hidden},status,'PATCH')
  const visibilityBefore=process.env.PETS_ACTION_VISIBILITY_ENABLED
  t.after(() => { if (visibilityBefore === undefined) delete process.env.PETS_ACTION_VISIBILITY_ENABLED
    else process.env.PETS_ACTION_VISIBILITY_ENABLED = visibilityBefore })
  delete process.env.PETS_ACTION_VISIBILITY_ENABLED
  assert.deepEqual(await call(statusPath,bob),{items:[{id:String(coffee._id),hidden:false}],publicIds:[String(coffee._id)],visibilityEnabled:false})
  await setVisibility(bob,true,503)
  process.env.PETS_ACTION_VISIBILITY_ENABLED='1'
  assert.deepEqual((await call(statusPath,alice)).items,[])
  await setVisibility(null,true,401)
  await setVisibility(alice,true,404)
  await setVisibility(bob,'true',400)
  assert.equal((await fetch(base+'/uploads/files/'+filename)).status,200)
  assert.deepEqual(await setVisibility(bob,true),{id:String(coffee._id),hidden:true})
  assert.deepEqual((await call(statusPath,bob)).items,[{id:String(coffee._id),hidden:true}])
  assert.deepEqual((await call(statusPath,alice)).publicIds,[])
  assert.equal((await call('/api/pets/assets?kind=action')).items.some(row=>row.id===String(coffee._id)),false)
  await call(detailPath,null,null,404)
  await call('/uploads/files/'+filename,null,null,404)
  assert.deepEqual(await readFile(join(dir,filename)),sprite,'hiding does not erase the source file')
  assert.deepEqual((await listChoices()).extensions,[])
  await sendReminder({...request,clientId:randomUUID()},409)
  assert.deepEqual(await setVisibility(bob,false),{id:String(coffee._id),hidden:false})
  await call(detailPath)
  assert.equal((await fetch(base+'/uploads/files/'+filename)).status,200)
  assert.deepEqual((await listChoices()).extensions.map(({id}) => id),[action(coffee)])

  await call('/api/pets/quick-reminders/active-role', bob, { roleKey:'chibi-glasses', source:'selection' }, 200, 'PUT')
  await sendReminder({...request,clientId:randomUUID()}, 409)
  await sendReminder({conversationId:conv,kind:'reminder',reminderId:'coffee',clientId:randomUUID()}, 404)
  await call('/api/pets/quick-reminders/active-role', bob, { roleKey:'jingjing', source:'selection' }, 200, 'PUT')
  // Isolate the later social-flow fixture from the valid reminder’s cooldown.
  await seed.db.collection('petchatratebuckets').deleteOne({ _id: 'quick:' + String(a) + ':' + String(b) })
  const passPath = '/api/pets/chat/messages'
  const passThread = 'legacy-chat-fixture'
  const sendBall = (user, extras = {}, status = 200) => call(passPath, user, {
    conversationId: passThread, clientId: randomUUID(), kind: 'football', ...extras,
  }, status)
  assert.equal((await call('/api/pets/friends', alice)).footballVersion, 1)
  const pass = await sendBall(alice)
  assert.equal(pass.kind, 'text')
  assert.equal(pass.interaction, 'football')
  assert.equal(pass.text, '传球给你')
  const inbox = await call(passPath + '?conversationId=' + passThread, bob)
  assert.ok(inbox.messages.some(row => row.id === pass.id && row.interaction === 'football'))
  await sendBall(alice, { footballReplyTo: pass.id }, 404)
  await sendBall(eve, { conversationId: newFriend.conversationId, footballReplyTo: pass.id }, 404)
  await sendBall(bob, { footballReplyTo: 'bad' }, 400)
  const data = { footballReplyTo: pass.id, clientId: randomUUID() }
  const [reply1, reply2] = await Promise.all([sendBall(bob, data), sendBall(bob, data)])
  await sendBall(bob, { footballReplyTo: pass.id }, 409)
  const afterReceive = await call(passPath + '?conversationId=' + passThread, bob)
  assert.equal(afterReceive.messages.find(row => row.id === pass.id).footballReplied, true)
  assert.equal(reply1.id, reply2.id)
  assert.equal(reply1.footballReplyTo, pass.id)
  assert.equal(reply1.text, '把球踢回来了')
  const afterReply = await call(passPath + '?conversationId=' + passThread, alice)
  assert.equal(afterReply.messages.filter(row => row.footballReplyTo === pass.id).length, 1)
  const visit = await call('/api/pets/social/visit', alice, { conversationId:'legacy-chat-fixture', roleId:'chibi-glasses', visitVersion:2, clientId:randomUUID() })
  assert.equal(visit.roleId, 'chibi-glasses')
  assert.equal(visit.hasVisitArt, undefined)
  await seed.db.collection('petchatratebuckets').deleteOne({ _id: 'quick:' + String(a) + ':' + String(b) })
  const advertised = await call('/api/pets/social/capabilities', alice)
  assert.equal(advertised.visitArtMaxBytes, 360000)
  function rgba(width,height,visible) {
    const raw = randomBytes(width*height*4)
    for (let y=0;y<height;y++) for(let x=0;x<width;x++){
      const index=(y*width+x)*4
      if (visible(x,y)) raw[index+3]=255
      else raw.fill(0,index,index+4)
    }
    return sharp(raw,{raw:{width,height,channels:4}})
  }
  const tile = await rgba(768,624,(x,y)=>x%192>=15&&x%192<103&&y%208>=15&&y%208<113).webp({lossless:true}).toBuffer()
  const still = await rgba(192,208,(x,y)=>x>=5&&x<184&&y>=5&&y<197).png().toBuffer()
  assert.ok(tile.length>180000&&tile.length<=advertised.visitArtMaxBytes)
  const delivery = { conversationId:conv, roleId:'local-custom', visitVersion:3, clientId:randomUUID(),
    frame:'data:image/png;base64,'+still.toString('base64'), visitArt:'data:image/webp;base64,'+tile.toString('base64') }
  assert.ok(Buffer.byteLength(JSON.stringify(delivery))>512*1024,'real visit exceeds ordinary JSON cap')
  await call('/api/pets/social/visit', null, delivery, 401)
  await call('/api/pets/social/photo', alice, delivery, 413)
  const animated = await call('/api/pets/social/visit', alice, delivery)
  assert.equal(animated.hasVisitArt, true)
  assert.equal((await call('/api/pets/social/visit', alice, delivery)).id, animated.id, 'retry remains idempotent')
  const recentVisit = (await call('/api/pets/social/recent', bob)).items.find(x => x.id === animated.id)
  assert.equal(recentVisit?.hasVisitArt, true)
  assert.equal(recentVisit?.visitArt, undefined, 'the catch-up list never sends sprite binaries')
  const recordPath = '/api/pets/social/record?' + new URLSearchParams({ conversationId:conv, id:animated.id })
  const shown = await call(recordPath, bob)
  assert.match(shown.visitArt, /^data:image\/webp;base64,/)
  await call(recordPath, eve, null, 404)
  const photo = await call('/api/pets/social/photo', bob, { conversationId:'legacy-chat-fixture', roleId:'jingjing', pose:'cheer', clientId:randomUUID() })
  const accepted = await call('/api/pets/social/photo/' + photo.id + '/respond', alice, { conversationId:'legacy-chat-fixture', action:'accept', roleId:'chibi-glasses', pose:'shy' })
  assert.equal(accepted.status, 'accepted')
  // Exercise the actual atomic Mongo bucket across private and group sends.
  await seed.db.collection('petchatratebuckets').deleteOne({ _id: 'text:' + String(a) })
  let lastBody, lastMessage
  for (let index = 0; index < 12; index++) {
    lastBody = { conversationId: index % 2 ? created.conversationId : conv, kind:'text', clientId:randomUUID(), text:'正常连发 ' + index }
    lastMessage = await call('/api/pets/chat/messages', alice, lastBody)
  }
  assert.equal((await call('/api/pets/chat/messages', alice, lastBody)).id, lastMessage.id)
  const limited = await fetch(base + '/api/pets/chat/messages', { method:'POST',
    headers:{ Authorization:alice, 'Content-Type':'application/json' },
    body:JSON.stringify({ ...lastBody, clientId:randomUUID(), text:'第 13 条' }) })
  assert.equal(limited.status, 429)
  assert.match(limited.headers.get('Retry-After') || '', /^(?:[1-9]|10)$/)
  denied.add(String(b))
  const inaccessibleVisit = await call(recordPath, alice)
  assert.equal(inaccessibleVisit.canReplay, false)
  assert.equal(inaccessibleVisit.visitArt, undefined)
  await call('/api/pets/friends', bob, null, 403)
  await call('/api/pets/quick-reminders?roleActions=1&conversationId=legacy-chat-fixture', alice, null, 403)
  unavailable = true
  await call('/api/pets/reminders', alice, null, 503)
  unavailable = false

  const image = await sharp({ create:{width:32,height:16,channels:4,background:{r:7,g:8,b:9,alpha:0.6}} }).webp().toBuffer()
  const form = new FormData()
  const idle = { sheet:'sheet.webp', row:0, frames:[0,1], delayMs:100 }
  form.append('metadata', JSON.stringify({ kind:'role', manifest:{ displayName:'测试公开', cellWidth:16,cellHeight:16,motions:{idle,runLeft:idle,runRight:idle} } }))
  form.append('file', new Blob([image], { type:'image/webp' }), 'sheet.webp')
  const upload = await fetch(base + '/api/upload', { method:'POST', headers:{ Authorization:alice,'x-pets-public-asset':'1' }, body:form })
  const item = await upload.json()
  assert.equal(upload.status, 201, JSON.stringify(item))
  const asset = '/api/pets/assets/' + item.data.id
  await call(asset, null)
  assert.equal((await fetch(base+asset+'/thumbnail')).status, 200)
  const assets = await call('/api/admin/pet-assets?kind=role', adminBearer)
  assert.equal(assets.items[0].importedBy, String(a))
  await call('/api/admin/pet-assets/' + item.data.id, adminBearer, { name:'改名' }, 200, 'PATCH')
  assert.equal((await call(asset, null)).name, '改名')
  await call('/api/admin/pet-assets/' + item.data.id, adminBearer, null, 200, 'DELETE')
  await call(asset, null, null, 404)
  await call('/api/admin/pet-overview/groups', adminBearer)
  const feed = await fetch(base + '/updates/pets/macos/arm64/latest-mac.yml')
  assert.equal(feed.status, 401)
  assert.equal((await fetch(base + '/updates/pets/windows/x64/install', { headers:{ 'X-Request-Timestamp': String(Date.now()) } })).status, 200)
  assert.equal((await fetch(base + '/api/admin/pet-releases?platform=macos', { headers:{ Authorization:adminBearer, 'X-Request-Timestamp': String(Date.now()) } })).status, 200)
  assert.equal(await seed.db.collection('petsessions').countDocuments(), 0)
  assert.equal(await seed.db.collection('userproductgrants').countDocuments(), 0)
})
