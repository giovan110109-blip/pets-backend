'use strict'
const test=require('node:test'),assert=require('node:assert/strict')
const {randomUUID}=require('node:crypto')
const {parsePackage,manifest,safePath}=require('../src/services/gamePlugins/package')
const {makeArchiveStore}=require('../src/services/gamePlugins/archive')
const {roomEngine}=require('../src/services/gamePlugins/rooms')
const {registry}=require('../src/services/gamePlugins/rules')
const {makeStore}=require('../src/services/gamePlugins/store')
const {staticServer}=require('../src/services/gamePlugins/staticServer')
const {createRouter,PLAYER,ADMIN}=require('../src/routes/modules/petGamePlugins')
const {HttpError}=require('../src/utils/response')
const Koa=require('koa'),body=require('koa-body'),fs=require('node:fs/promises'),path=require('node:path'),os=require('node:os')
const {spawnSync,spawn}=require('node:child_process'),{once}=require('node:events'),net=require('node:net')
const m={schemaVersion:1,hostApi:1,id:'four-example',version:'1.0.0',name:'四连棋',description:'',mode:'turn-based',
  rules:{template:'connect-n@1',config:{columns:7,rows:6,connect:4,turnSeconds:60}},players:{min:2,max:2},entry:'index.html',cover:'assets/cover.png'}
const care={...m,id:'grow-together',mode:'shared-care',rules:{template:'shared-care@1',config:{species:'tree',growthTarget:20,cooldownSeconds:5}}}
const action=(rev,col)=>({actionId:randomUUID(),expectedRevision:rev,type:'drop',payload:{column:col}})
function pack(meta,more={}){
  const files={'manifest.json':JSON.stringify(meta),'index.html':'<!doctype html><p>Hello</p>','assets/cover.png':'test',...more}
  const encoded=Object.fromEntries(Object.entries(files).map(([k,v])=>[k,Buffer.from(v).toString('base64')]))
  const out=spawnSync('python3',['-c','import zipfile,io,sys,json,base64; b=io.BytesIO(); z=zipfile.ZipFile(b,"w",zipfile.ZIP_DEFLATED); [z.writestr(k,base64.b64decode(v)) for k,v in json.load(sys.stdin).items()]; z.close(); sys.stdout.buffer.write(b.getvalue())'],{input:JSON.stringify(encoded)})
  assert.equal(out.status,0,String(out.stderr));return out.stdout
}
test('package contract admits only known rule + mode, required files, strict resource names',async()=>{
  assert.equal((await parsePackage(pack(m))).manifest.name,'四连棋')
  assert.equal((await parsePackage(pack(care))).manifest.mode,'shared-care')
  for(const meta of [{...m,mode:'shared-care'},{...m,id:'gomoku'},{...m,entry:'missing.html'},{...m,rules:{template:'unknown@1',config:{}}}])
    await assert.rejects(parsePackage(pack(meta)),{status:400})
  await assert.rejects(parsePackage(pack(m,{'setup.exe':'ignored'})),{status:400})
  assert.throws(()=>manifest({...m,players:{min:1,max:2}}),{status:400})
  for(const name of ['.','..','.pet-game-plugins','assets//cover.png','/index.html'])
    assert.equal(safePath(name),false)
  assert.throws(()=>makeArchiveStore('/tmp/uploads'),/reserved Homepage uploads directory/)
  const many=pack(m,Object.fromEntries(Array.from({length:248},(_,i)=>['assets/item-'+i+'.css',''])))
  assert.equal((await parsePackage(many)).files.size,251)
  await assert.rejects(parsePackage(many,{forBundle:true}),{status:413})
})
test('room projection is per player, hidden information and receipts never appear; no board/turn assumption',()=>{
  const secrets=['one','two']
  const adapter={id:'private@1',modes:['other'],validate:()=>true,open:()=>({secrets}),start:({state})=>({state,status:'active',turnSeat:null,deadlineAt:null,result:null}),
    project:({state,seat})=>({myValue:state.secrets[seat]}),expire:()=>assert.fail(),action:({state})=>({state,status:'active',turnSeat:null,deadlineAt:null,result:null})}
  const r=roomEngine(registry([adapter])),game={...m,rules:{template:adapter.id,config:{}}},row=r.newRoom('id',game,['a','b'],0,true)
  const normal={...row,preview:false}
  for(const [i,u] of ['a','b'].entries()){
    const v=r.view(normal,u,10000);assert.deepEqual(v.gameState,{myValue:secrets[i]});assert.equal(v.board,undefined)
    assert.ok(!JSON.stringify(v).includes(secrets[1-i]));assert.equal(v.receipts,undefined);assert.equal(v.state,undefined)
    assert.equal(r.expire(normal,99999999),normal)
  }
})
test('connect-n permits only legal moves and stores server-calculated result; shared care never expires',()=>{
  const e=roomEngine(),a='a',b='b';let r=e.accepted(e.newRoom('g',m,[a,b],0),1,1)
  assert.throws(()=>e.move(r,1,action(1,0),2),{status:409})
  for(const [i,c]of[0,1,0,1,0,1,0].entries())r=e.move(r,i%2,action(r.revision,c),i+2)
  assert.deepEqual(r.result,{winnerSeat:0,reason:'line'});assert.equal(e.view(r,b,0).gameState.board[5][0],0)
  let s=e.newRoom('w',care,[a,b],0);assert.equal(e.expire(s,99999999),s);s=e.accepted(s,1,1)
  for(const i of [1,0])s=e.move(s,i,{actionId:randomUUID(),expectedRevision:s.revision,type:'care',payload:{}},2)
  assert.equal(e.view(s,a,2).gameState.careCount,2);assert.equal(e.expire(s,99999999),s)
  assert.throws(()=>e.move(s,0,{actionId:randomUUID(),expectedRevision:s.revision,type:'care',payload:{}},3),{status:409})
})
async function listen(server){server.listen(0,'127.0.0.1');await once(server,'listening');return server.address().port}
const close=server=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections?.()})
test('real isolated Mongo + HTTP: import, preview, publish/rollback, invite, private state, restart, shared tree', {skip:!process.env.PET_PLUGIN_TEST_MONGOD,timeout:120000},async t=>{
  const {MongoClient}=require('mongoose').mongo
  const temp=await fs.mkdtemp(path.join(os.tmpdir(),'pets-plugin-fixture-'))
  const homepageRoot=path.join(temp,'uploads'),archiveDir=path.join(homepageRoot,'.pet-game-plugins')
  await fs.mkdir(archiveDir,{recursive:true})
  await fs.mkdir(path.join(homepageRoot,'photos'))
  const existing=path.join(homepageRoot,'photos','existing.png')
  await fs.writeFile(existing,'existing Home asset')
  const probe=net.createServer();const mp=await listen(probe);await close(probe)
  const proc=spawn(process.env.PET_PLUGIN_TEST_MONGOD,['--dbpath',temp,'--bind_ip','127.0.0.1','--port',String(mp),'--nounixsocket','--logpath',path.join(temp,'mongod.log')],{stdio:'ignore'})
  const uri='mongodb://127.0.0.1:'+mp+'/plugin_test'
  const client=new MongoClient(uri,{serverSelectionTimeoutMS:12000,heartbeatFrequencyMS:500})
  const servers=[]
  t.after(async()=>{for(const s of servers)await close(s);await client.close()
    if(proc.exitCode===null && proc.signalCode===null){const end=once(proc,'exit');proc.kill('SIGTERM');await end}
    await fs.rm(temp,{recursive:true,force:true})})
  await client.connect();const db=client.db()
  const a='a'.repeat(24),b='b'.repeat(24),c='c'.repeat(24),admin='d'.repeat(24)
  let time=Date.now(),notified=0,friendship=true
  const assetSite='https://assets.pet-plugin-demo.example.net'
  const opts={assetSite,archiveDir,db:()=>db,now:()=>time,friend:async(x,y)=>friendship&&[a,b].includes(x)&&[a,b].includes(y)&&x!==y,notify:async()=>{notified++}}
  let store=makeStore(opts)
  const api=async()=>{
    const app=new Koa()
    app.use(async(ctx,next)=>{try{await next()}catch(e){ctx.status=e.status||500;ctx.body={message:e.message,details:e.details}}})
    app.use(body({multipart:false,urlencoded:false,text:false}))
    const resolve=async(auth)=>{const id=String(auth).replace(/^Bearer /,'');if(![a,b,c,admin].includes(id))throw new HttpError('auth',401);return {_id:id,roles:id===admin?[{code:'admin-plus'}]:[]}}
    const router=createRouter({store,user:resolve,admin:resolve});app.use(router.routes())
    const server=require('node:http').createServer(app.callback()),port=await listen(server);servers.push(server)
    return async(url,u,data,code=200)=>{
      const isBytes=Buffer.isBuffer(data);const res=await fetch('http://127.0.0.1:'+port+url,{method:data===undefined?'GET':'POST',headers:{Authorization:'Bearer '+u,...(data===undefined?{}:{'Content-Type':isBytes?'application/zip':'application/json'})},body:data===undefined?undefined:isBytes?data:JSON.stringify(data)})
      const obj=await res.json();assert.equal(res.status,code,JSON.stringify(obj));return obj.data||obj
    }
  }
  let call=await api()
  const getCatalogue=u=>call(PLAYER+'/catalog?hostApi=1',u)
  const gameWire=(id,v)=>PLAYER+'/games/'+id+'/'+v+'/bundle'
  const roomWire=id=>PLAYER+'/rooms/'+id+'/bundle'
  const save=async(meta,bytes)=>{
    bytes??=pack(meta)
    const base=ADMIN+'/'+meta.id+'/'+meta.version
    const imported=(await call(ADMIN+'/imports',admin,bytes)).version
    const stored=path.join(archiveDir,imported.digest+'.zip')
    assert.deepEqual(await fs.readFile(stored),bytes,'exact upload in original Homepage volume')
    assert.equal(await store.asset(meta.id,meta.version,null,meta.entry),null,'draft resources are private')
    await call(gameWire(meta.id,meta.version),a,undefined,404)
    assert.equal((await call(base+'/publish',admin,{})).version.status,'published')
    const {preview}=await call(base+'/preview',admin,{});assert.equal(preview.room.selfSeat,0)
    const previewURL=base+'/preview/'+preview.token
    const previewBytes=preview.previewTransport==='bundle'
      ?Buffer.from((await call(previewURL+'/bundle',admin)).files.find(x=>x.path===meta.entry).base64,'base64')
      :await store.asset(meta.id,meta.version,preview.token,meta.entry)
    assert.deepEqual(previewBytes,(await parsePackage(bytes)).files.get(meta.entry))
    assert.equal((await call(previewURL,admin)).room.id,preview.room.id)
    let r=preview.room
    const cols=meta.mode==='turn-based'?[0,1,0,1,0,1,0]:[0,0]
    for(const col of cols){
      const input=meta.mode==='turn-based'?action(r.revision,col):{actionId:randomUUID(),expectedRevision:r.revision,type:'water',payload:{}}
      r=(await call(previewURL+'/actions',admin,input)).room
    }
    await call(base+'/publish',admin,{})
    return {bytes,stored,digest:imported.digest}
  }
  const fixtureDir=process.env.PET_PLUGIN_TEST_KIT_DIR
  const inputs={}
  if(fixtureDir){
    for(const id of ['four-in-a-row','grow-together']){
      const location=path.join(temp,id+'.zip')
      const out=spawnSync('python3',['-B',path.join(fixtureDir,'tools/package.py'),'pack',path.join(fixtureDir,'examples',id),location])
      assert.equal(out.status,0,String(out.stderr));inputs[id]=await fs.readFile(location)
    }
  }
  const chess=fixtureDir?{...m,id:'four-in-a-row'}:m
  await call(ADMIN+'/versions',a,undefined,403);await call(PLAYER+'/catalog?hostApi=1','invalid',undefined,401)
  const chessArchive=await save(chess,inputs[chess.id]);await save(care,inputs[care.id]);assert.equal(notified,0)
  assert.deepEqual((await fs.readdir(homepageRoot)).sort(),['.pet-game-plugins','photos'])
  assert.equal(await fs.readFile(existing,'utf8'),'existing Home asset')
  assert.equal(await db.collection('pet_plugin_v1_assets').countDocuments({}),0)
  const homepageServer=process.env.PET_PLUGIN_TEST_HOMEPAGE_SERVER
  if(homepageServer){
    // Mirror the existing Homepage mount with its installed middleware, never the live server.
    const localRequire=require('node:module').createRequire(path.join(homepageServer,'package.json'))
    const homepage=new Koa()
    homepage.use(localRequire('koa-mount')('/uploads',localRequire('koa-static')(homepageRoot,{maxage:0})))
    const testSite=require('node:http').createServer(homepage.callback()),base='http://127.0.0.1:'+await listen(testSite)
    servers.push(testSite)
    assert.equal(await (await fetch(base+'/uploads/photos/existing.png')).text(),'existing Home asset')
    const privatePath='/uploads/.pet-game-plugins/'+chessArchive.digest+'.zip'
    assert.equal((await fetch(base+privatePath)).status,404)
    assert.equal((await fetch(base+privatePath,{method:'HEAD'})).status,404)
  }
  const games=(await getCatalogue(a)).games;assert.equal(games.length,2)
  const browse=await call(PLAYER+'/catalog?hostApi=1&browse=1',b)
  assert.equal(browse.assetTransport,'isolated-url');assert.equal(browse.games.length,2)
  assert.equal(await db.collection('pet_plugin_v1_players').findOne({_id:b}),null,'browse never grants player capability')
  const publicBundle=await call(gameWire(chess.id,chess.version),a)
  assert.deepEqual(Buffer.from(publicBundle.files.find(x=>x.path===publicBundle.entry).base64,'base64'),
    (await parsePackage(chessArchive.bytes)).files.get(chess.entry))
  await call(gameWire(chess.id,chess.version),'invalid',undefined,401)
  const assets=staticServer({assetSite,asset:store.asset,adminOrigin:'https://pets.giovan.cn'});servers.push(assets);const sp=await listen(assets)
  const imgUrl=new URL(games[0].entryUrl)
  const stat=await new Promise((resolve,reject)=>require('node:http').get({host:'127.0.0.1',port:sp,path:imgUrl.pathname,headers:{Host:imgUrl.host}},async res=>{let data='';for await(const part of res)data+=part;resolve({status:res.statusCode,headers:res.headers,data})}).on('error',reject))
  assert.equal(stat.status,200);assert.match(stat.headers['content-security-policy'],/connect-src 'none'/);assert.ok(stat.data.length)
  assert.match(stat.headers['content-security-policy'],/frame-ancestors .*https:\/\/pets\.giovan\.cn/)
  assert.equal(await store.asset(chess.id,chess.version,null,'unlisted.html'),null)
  assert.equal(await store.asset(chess.id,chess.version,null,'..'),null)
  assert.equal((await fetch('http://127.0.0.1:'+sp+imgUrl.pathname)).status,404)
  // The rest of the live two-player cycle runs with no independent asset domain.
  store=makeStore({...opts,assetSite:''});call=await api()
  const embeddedList=await getCatalogue(a)
  assert.equal(embeddedList.assetTransport,'bundle')
  assert.equal(embeddedList.games.find(x=>x.id===chess.id).entryUrl,null)
  assert.deepEqual(await call(gameWire(chess.id,chess.version),a),publicBundle)
  const req={requestId:randomUUID(),peerId:b,gameId:chess.id}
  await call(PLAYER+'/invites',a,req,409)
  assert.equal((await getCatalogue(b)).assetTransport,'bundle')
  assert.deepEqual(await call(gameWire(chess.id,chess.version),b),publicBundle)
  const r=(await call(PLAYER+'/invites',a,req)).room
  assert.equal(r.assetTransport,'bundle');assert.equal(r.entryUrl,null)
  assert.equal((await call(PLAYER+'/invites',a,req)).room.id,r.id);assert.equal((await call(PLAYER+'/rooms?peerId='+a,b)).rooms[0].id,r.id)
  await call(PLAYER+'/rooms/'+r.id,c,undefined,404);await call(PLAYER+'/invites/'+r.id+'/accept',a,{},403)
  let active=(await call(PLAYER+'/invites/'+r.id+'/accept',b,{})).room
  const moves=PLAYER+'/rooms/'+r.id+'/actions', first=action(active.revision,0)
  await call(moves,b,action(active.revision,0),409)
  const duplicates=await Promise.all([call(moves,a,first),call(moves,a,first)]);assert.equal(duplicates[0].room.revision,duplicates[1].room.revision)
  active=duplicates[0].room
  await save({...chess,version:'1.0.1'});assert.equal((await call(PLAYER+'/rooms/'+r.id,a)).room.gameVersion,'1.0.0')
  const latest=(await call(PLAYER+'/invites',a,{...req,requestId:randomUUID()})).room;assert.equal(latest.gameVersion,'1.0.1')
  await call(gameWire(chess.id,'1.0.0'),a,undefined,404)
  assert.deepEqual(await call(roomWire(r.id),b),publicBundle,'match participants retain the exact historical version')
  await call(roomWire(r.id),c,undefined,404)
  friendship=false;await call(roomWire(r.id),b,undefined,404);friendship=true
  const latestBefore=await db.collection('pet_plugin_v1_rooms').findOne({_id:latest.id})
  time+=600_000
  await call(roomWire(latest.id),a)
  assert.deepEqual(await db.collection('pet_plugin_v1_rooms').findOne({_id:latest.id}),latestBefore,'bundle download never mutates a room')
  time-=600_000
  await call(ADMIN+'/'+chess.id+'/1.0.0/publish',admin,{});assert.equal((await getCatalogue(a)).games.find(g=>g.id===chess.id).version,'1.0.0')
  const beforeTamper=await store.asset(chess.id,'1.0.0',null,chess.entry)
  const changed=Buffer.from(chessArchive.bytes);changed[0]^=1
  await fs.writeFile(chessArchive.stored,changed)
  await assert.rejects(store.asset(chess.id,'1.0.0',null,chess.entry),/does not match its digest/)
  await call(ADMIN+'/'+chess.id+'/1.0.0/publish',admin,{},503)
  await fs.writeFile(chessArchive.stored,chessArchive.bytes)
  assert.deepEqual(await store.asset(chess.id,'1.0.0',null,chess.entry),beforeTamper)
  await call(ADMIN+'/'+chess.id+'/unpublish',admin,{});assert.ok(!(await getCatalogue(a)).games.find(g=>g.id===chess.id))
  await call(gameWire(chess.id,'1.0.0'),a,undefined,404)
  assert.deepEqual(await call(roomWire(r.id),a),publicBundle)
  for(const [i,col]of [1,0,1,0,1,0].entries())active=(await call(moves,i%2?a:b,action(active.revision,col))).room
  assert.deepEqual(active.result,{winnerSeat:0,reason:'line'});assert.ok((await call(PLAYER+'/history',a)).rooms.some(x=>x.id===active.id))
  const tree=(await call(PLAYER+'/invites',a,{...req,gameId:care.id,requestId:randomUUID()})).room
  const reverse=(await call(PLAYER+'/invites',b,{...req,peerId:a,gameId:care.id,requestId:randomUUID()})).room;assert.equal(reverse.id,tree.id)
  let s=(await call(PLAYER+'/invites/'+tree.id+'/accept',b,{})).room
  const water=(s)=>({actionId:randomUUID(),expectedRevision:s.revision,type:'water',payload:{}})
  const change=PLAYER+'/rooms/'+s.id+'/actions', firstCare=water(s);s=(await call(change,a,firstCare)).room
  const other=(await call(PLAYER+'/rooms/'+s.id,b)).room;assert.equal(other.gameState.careCount,1);assert.equal(other.gameState.nextCareAt,null);assert.notEqual(s.gameState.nextCareAt,null)
  s=(await call(change,b,water(s))).room;await call(change,b,water(s),409)
  store=makeStore(opts);call=await api();time+=3*86400000
  s=(await call(PLAYER+'/rooms/'+s.id,a)).room;assert.equal(s.status,'active');assert.equal(s.deadlineAt,null);assert.equal(s.result,null);assert.equal(s.gameState.growth,4)
  assert.equal((await call(change,a,firstCare)).room.revision,s.revision)
  let last;for(let i=0;i<2051;i++){time+=6000;last=water(s);s=(await call(change,a,last)).room}
  assert.equal((await call(change,a,firstCare)).room.revision,s.revision)
  assert.equal(s.gameState.stage,'mature');assert.equal(s.status,'active')
  assert.equal(s.gameState.careCount,2053);assert.ok((await db.collection('pet_plugin_v1_rooms').findOne({_id:s.id})).receipts.length<128)
  assert.ok(await db.collection('pet_plugin_v1_receipts').countDocuments({})>1900)
  // Isolated fixture: none of the built-in games or real chat collections were written.
  assert.ok((await db.listCollections({},{nameOnly:true}).toArray()).every(x=>x.name.startsWith('pet_plugin_v1_')))

  await t.test('management over the real Pets app uses current product entitlement plus current database role', async t=>{
    const http=require('node:http'),mongoose=require('mongoose'),{createApp}=require('../src/app')
    const {configureAuthority,GAME_PLUGIN_MANAGE}=require('../src/services/petAccountService')
    const actor=new mongoose.Types.ObjectId(a),other=new mongoose.Types.ObjectId(b),owner=new mongoose.Types.ObjectId(),manager=new mongoose.Types.ObjectId(),menu=new mongoose.Types.ObjectId()
    await db.collection('users').insertMany([
      {_id:actor,username:'xiajq',roleIds:[owner],status:'active'},
      {_id:other,username:'another-admin',roleIds:[owner],status:'active'},
    ])
    await db.collection('roles').insertMany([{_id:owner,code:'admin-plus',status:'active'},{
      _id:manager,code:'test-manager',status:'active',actionKeys:[GAME_PLUGIN_MANAGE],menuIds:[menu],
    }])
    await db.collection('menus').insertOne({_id:menu,actions:[{key:GAME_PLUGIN_MANAGE,status:'active'}]})
    await mongoose.connect(uri,{autoIndex:false,autoCreate:false,serverSelectionTimeoutMS:4000})
    t.after(()=>mongoose.disconnect())
    const token='Bearer pets_'+'b'.repeat(64),otherToken='Bearer pets_'+'a'.repeat(64)
    let sessionStatus=200, checks=0, otherAuthorityCalls=0
    const upstream=http.createServer((req,res)=>{
      if(req.url!=='/api/pets/auth/session' || req.method!=='GET') {
        otherAuthorityCalls++;res.writeHead(500).end();return
      }
      checks++
      const id=req.headers.authorization===token?a:req.headers.authorization===otherToken?b:null
      const status=!id?401:
        req.headers['x-pets-session-read']?500:sessionStatus
      res.writeHead(status,{'Content-Type':'application/json'})
      res.end(JSON.stringify({success:status===200,data:status===200?{
        // The token determines ID, even if a supplied display name claims to be the owner.
        account:{id,username:'xiajq',roleId:'pet-avatar-not-rbac'},
      }:null}))
    })
    const ap=await listen(upstream);t.after(()=>close(upstream))
    configureAuthority({PETS_AUTHORITY_ORIGIN:'http://127.0.0.1:'+ap})
    const wire=async(opened,url=ADMIN+'/versions',bearer=token,payload)=>{
      const binary=Buffer.isBuffer(payload)
      const r=await fetch(opened+url,{method:payload===undefined?'GET':'POST',headers:{
        ...(bearer?{Authorization:bearer}:{}),...(payload===undefined?{}:{'Content-Type':binary?'application/zip':'application/json'}),
      },body:payload===undefined||binary?payload:JSON.stringify(payload)})
      const body=r.headers.get('content-type')?.includes('application/json')?await r.json():await r.text()
      return {status:r.status,headers:r.headers,body}
    }
    const local=async(enabled,storage=true,site=enabled?assetSite:undefined)=>{
      const app=createApp({business:true,gamePlugins:enabled,
        gamePluginAssetOrigin:site,gamePluginArchiveDir:storage?archiveDir:'',checkReady:async()=>{},reader:{}})
      const server=http.createServer(app.callback());const p=await listen(server);t.after(()=>close(server))
      return 'http://127.0.0.1:'+p
    }
    const off=await local(false,false),on=await local(true)
    assert.equal((await wire(off,undefined,null)).status,401)
    assert.equal((await wire(on,undefined,null)).status,401)
    assert.equal((await wire(on,undefined,'Bearer legacy-fixture-admin-token')).status,401)
    assert.equal(checks,0)
    const noStorage=await wire(off)
    assert.equal(noStorage.status,503)
    assert.match(noStorage.body.message,/上传目录/)
    assert.equal((await wire(off,PLAYER+'/catalog?hostApi=1')).status,404)
    assert.equal((await wire(on,undefined,otherToken)).status,403,'a second real super-admin ID cannot enter')
    const allowed=await wire(on)
    assert.equal(allowed.status,200);assert.equal(allowed.headers.get('cache-control'),'private, no-store')
    assert.equal(allowed.body.data.versions.length,3)
    assert.equal((await wire(on,ADMIN+'/imports',token,pack({...m,id:'extra-fixture-game'}))).status,200)
    sessionStatus=401
    assert.equal((await wire(on)).status,401,'expired session cannot reuse a cached success')
    sessionStatus=403
    assert.equal((await wire(on)).status,403,'entitlement revoked/product disabled by existing authority')
    sessionStatus=503
    assert.equal((await wire(on)).status,503,'unavailable authority fails closed')
    sessionStatus=200
    await db.collection('roles').updateOne({_id:owner},{$set:{status:'inactive'}})
    assert.equal((await wire(on)).status,403,'active player with no live active admin role is not an administrator')
    await db.collection('users').updateOne({_id:actor},{$set:{roleIds:[manager]}})
    assert.equal((await wire(on)).status,200,'existing delegated role and assigned action definition')
    await db.collection('menus').updateOne({_id:menu},{$set:{actions:[]}})
    assert.equal((await wire(on)).status,403,'an orphaned action key is not a live privilege')
    await db.collection('roles').updateOne({_id:owner},{$set:{status:'active'}})
    await db.collection('users').updateOne({_id:actor},{$set:{roleIds:[owner],petOnlyAccount:true}})
    assert.equal((await wire(on)).status,403,'product-only account is not an administrator')
    await db.collection('users').updateOne({_id:actor},{$set:{petOnlyAccount:false,status:'disabled'}})
    assert.equal((await wire(on)).status,403,'disabled local authority record fails closed')
    await db.collection('users').updateOne({_id:actor},{$set:{status:'active'}})
    const board=await local(false,true)
    const capability=(await wire(board)).body.data
    assert.equal(capability.playerAvailable,false)
    assert.equal(capability.previewTransport,'bundle')
    assert.deepEqual(capability.previewLimits,{maxZipBytes:20*1024**2,maxDecodedBytes:15*1024**2,maxFiles:250})
    assert.equal((await wire(board,PLAYER+'/catalog?hostApi=1')).status,404,'player routes not mounted')
    const source=await parsePackage(inputs[chess.id]||pack(chess))
    const newGame={...source.manifest,version:'1.0.9'}
    source.files.delete('manifest.json')
    const realZip=pack(newGame,Object.fromEntries(source.files))
    const uploaded=await wire(board,ADMIN+'/imports',token,realZip)
    assert.equal(uploaded.status,200)
    const gamePath=ADMIN+'/'+newGame.id+'/1.0.9'
    const startPreview=async()=>(await wire(board,gamePath+'/preview',token,{})).body.data.preview
    const p=await startPreview()
    assert.equal(p.previewTransport,'bundle');assert.equal(p.entryUrl,null)
    const bundlePath=gamePath+'/preview/'+p.token+'/bundle'
    assert.equal((await wire(on,bundlePath)).status,200)
    assert.equal((await wire(board,bundlePath,null)).status,401)
    assert.equal((await wire(board,bundlePath,otherToken)).status,403)
    sessionStatus=403
    assert.equal((await wire(board,bundlePath)).status,403,'product checked on each bundle read');sessionStatus=200
    assert.equal((await wire(board,bundlePath.replace('/1.0.9/','/1.0.0/'))).status,404)
    await db.collection('pet_plugin_v1_previews').updateOne({_id:p.token},{$set:{actor:b}})
    assert.equal((await wire(board,bundlePath)).status,404,'token never authorizes another user')
    await db.collection('pet_plugin_v1_previews').updateOne({_id:p.token},{$set:{actor:a}})
    const data=await wire(board,bundlePath)
    assert.equal(data.status,200);assert.match(data.headers.get('content-type'),/^application\/json/)
    assert.equal(data.headers.get('cache-control'),'private, no-store')
    assert.equal(data.headers.get('x-content-type-options'),'nosniff')
    assert.match(data.headers.get('content-disposition'),/^attachment/)
    assert.match(data.headers.get('content-security-policy'),/frame-ancestors 'none'/)
    assert.equal(data.body.data.entry,newGame.entry)
    assert.deepEqual(Buffer.from(data.body.data.files.find(x=>x.path===newGame.entry).base64,'base64'),source.files.get(newGame.entry))
    assert.equal(await store.asset(newGame.id,newGame.version,p.token,newGame.entry),null,'bundle preview token not exposed on an asset origin')
    let playing=p.room
    for(const col of [0,1,0,1,0,1,0]){
      const moved=await wire(board,gamePath+'/preview/'+p.token+'/actions',token,action(playing.revision,col))
      assert.equal(moved.status,200);playing=moved.body.data.room
    }
    assert.deepEqual(playing.result,{winnerSeat:0,reason:'line'})
    assert.equal((await wire(board,gamePath+'/publish',token,{})).status,200)
    assert.equal((await wire(board)).body.data.playerAvailable,false)
    assert.equal((await wire(board,PLAYER+'/catalog?hostApi=1')).status,404)
    assert.equal((await wire(board,gameWire(newGame.id,newGame.version))).status,404)
    const embedded=await local(true,true,'')
    const eligible=(await wire(embedded,PLAYER+'/catalog?hostApi=1&browse=1',otherToken))
    assert.equal(eligible.status,200)
    assert.equal(eligible.body.data.assetTransport,'bundle')
    const embeddedGame=eligible.body.data.games.find(x=>x.id===newGame.id)
    assert.equal(embeddedGame.assetTransport,'bundle');assert.equal(embeddedGame.entryUrl,null);assert.equal(embeddedGame.coverUrl,null)
    const published=await wire(embedded,gameWire(newGame.id,newGame.version),otherToken)
    assert.equal(published.status,200,'regular product users need no admin permission to read the listed game')
    assert.equal(published.headers.get('cache-control'),'private, no-store')
    assert.equal(published.headers.get('x-content-type-options'),'nosniff')
    assert.match(published.headers.get('content-type'),/^application\/json/)
    assert.deepEqual(published.body.data,data.body.data)
    sessionStatus=403
    assert.equal((await wire(embedded,gameWire(newGame.id,newGame.version),otherToken)).status,403)
    sessionStatus=200
    assert.equal((await wire(board,ADMIN+'/'+newGame.id+'/unpublish',token,{})).status,200)
    await db.collection('pet_plugin_v1_previews').updateOne({_id:p.token},{$set:{until:new Date(0)}})
    assert.equal((await wire(board,bundlePath)).status,404,'expired preview is rejected')
    assert.equal(otherAuthorityCalls,0,'no second login or separate admin verify path')
  })
})

test('player flag independent of protected admin; health/Gomoku/Draw start without archives',async t=>{
  const {createApp}=require('../src/app'),http=require('node:http')
  for(const mode of [false,true]){
    const app=createApp({business:true,...(mode?{gamePlugins:true,gamePluginAssetOrigin:'https://assets.pet-plugin-demo.example.net',gamePluginArchiveDir:'/fixture/.pet-game-plugins'}:{}),checkReady:async()=>{},reader:{}})
    const server=http.createServer(app.callback()),base='http://127.0.0.1:'+await listen(server);t.after(()=>close(server))
    assert.equal((await fetch(base+PLAYER+'/catalog?hostApi=1')).status,mode?401:404)
    assert.equal((await fetch(base+ADMIN+'/versions')).status,401)
    assert.equal((await fetch(base+'/healthz')).status,200)
    for(const path of ['/api/pets/games/gomoku/overview','/api/pets/games/draw/overview'])
      assert.equal((await fetch(base+path)).status,401)
  }
})

test('runtime cover reads only the active authenticated raster entry',async t=>{
  const temp=await fs.mkdtemp(path.join(os.tmpdir(),'cover-'))
  const archiveDir=path.join(temp,'.pet-game-plugins')
  await fs.mkdir(archiveDir)
  t.after(()=>fs.rm(temp,{recursive:true,force:true}))
  let row,enabled=true
  const db=()=>({collection:name=>({findOne:q=>name.endsWith('_catalog')
    ?enabled&&q.enabled&&q._id===m.id&&q.version===m.version
    :q._id===m.id+'@'+m.version&&row})})
  const store=makeStore({db,archiveDir,assetSite:''})
  const route=createRouter({store,user:async auth=>{
    if(auth!=='Bearer fixture')throw new HttpError('auth',401)
    return {_id:'fixture'}
  }}).routes()
  async function get(version=m.version,authorization='Bearer fixture'){
    const {IncomingMessage,ServerResponse}=require('node:http')
    const req=new IncomingMessage(new net.Socket())
    req.method='GET'
    req.url=PLAYER+'/games/'+m.id+'/'+version+'/cover'
    req.headers.authorization=authorization
    const ctx=new Koa().createContext(req,new ServerResponse(req))
    try{await route(ctx,async()=>{})}catch(e){if(!e.status)throw e;ctx.status=e.status}
    return ctx
  }
  async function upload(bytes,cover=m.cover){
    const manifest={...m,cover}
    const zip=pack(manifest,{[cover]:bytes})
    const {digest}=await parsePackage(zip)
    await makeArchiveStore(archiveDir).put(digest,zip)
    row={manifest,digest,archiveBytes:zip.length,publishedAt:1,archiveEntries:[{path:cover,bytes:bytes.length}]}
  }
  assert.equal((await get(m.version,'')).status,401)
  for(const [ext,hex,mime] of [['jpg','ffd8ff','jpeg'],['jpeg','ffd8ff','jpeg'],['webp','524946460000000057454250','webp'],['png','89504e470d0a1a0a','png']]){
    const bytes=Buffer.concat([Buffer.from(hex,'hex'),Buffer.alloc(12)])
    await upload(bytes,'assets/art.'+ext)
    const res=await get()
    assert.equal(res.status,200)
    assert.equal(res.type,'image/'+mime)
    assert.match(res.response.get('cache-control'),/no-store/)
    assert.deepEqual(res.body,bytes)
  }
  assert.equal((await get('1.0.1')).status,404)
  enabled=false
  assert.equal((await get()).status,404)
  enabled=true
  row.publishedAt=null
  assert.equal((await get()).status,404)
  row.publishedAt=1
  for(const size of [-1,1.5,256*1024+1]){
    row.archiveEntries[0].bytes=size
    assert.equal((await get()).status,404)
  }
  await upload(Buffer.from('<svg>invalid</svg>'))
  assert.equal((await get()).status,404)
})

const farm={...m,id:'farm-demo',mode:'cooperative',rules:{template:'resources@1',config:{
  resources:{grain:{scope:'shared',initial:1,max:4},bread:{scope:'personal',initial:0,max:1}},
  actions:{harvest:{changes:{grain:2},cooldownSeconds:5},bake:{changes:{grain:-2,bread:1},cooldownSeconds:0}}
}}}

test('resource package validates references, limits, names and mode',async()=>{
  assert.deepEqual((await parsePackage(pack(farm))).manifest,farm)
  for(const patch of [
    c=>c.resources.grain.scope='global',c=>c.resources.grain.max=0,
    c=>c.actions.harvest.changes.unknown=1,c=>c.actions.harvest.changes.grain=0,
    c=>c.actions.bake.cooldownSeconds=-1,c=>c.actions.constructor=c.actions.bake,
    c=>c.actions.bake.script='run',c=>c.actions={}
  ]){
    const bad=structuredClone(farm)
    patch(bad.rules.config)
    assert.throws(()=>manifest(bad),{status:400})
  }
  assert.throws(()=>manifest({...farm,mode:'turn-based'}),{status:400})
})

test('resource world validates atomic costs, private inventories, retries, cooldowns and preview',()=>{
  const engine=roomEngine(),adapter=require('../src/services/gamePlugins/rules').rule('resources@1')
  const players=['a','b']
  let r=engine.accepted(engine.newRoom('farm',{...farm,entryUrl:null},players,0),1,1)
  const input=(type,payload={})=>({type,payload,expectedRevision:r.revision,actionId:randomUUID()})
  const view=seat=>engine.view(r,players[seat],100).gameState
  assert.throws(()=>engine.move(r,0,input('bake'),10),{status:409})
  for(const bad of [input('harvest',{grain:99}),input('toString'),input('cheat')])
    assert.throws(()=>engine.move(r,0,bad,10),{status:400})
  const harvest=input('harvest'),stale=input('bake')
  r=engine.move(r,0,harvest,100)
  assert.equal(engine.move(r,0,harvest,120),r)
  assert.throws(()=>engine.move(r,1,stale,150),{status:409})
  assert.equal(adapter.previewReady(r),false)
  assert.deepEqual(view(1),{shared:{grain:3},personal:{bread:0},readyAt:{}})
  r=engine.move(r,1,input('bake'),200)
  assert.equal(adapter.previewReady(r),true)
  assert.throws(()=>engine.move(r,0,input('harvest'),5099),{status:409})
  r=engine.move(r,1,input('harvest'),300)
  assert.throws(()=>engine.move(r,1,input('bake'),400),{status:409})
  assert.equal(view(0).shared.grain,3)
  assert.equal(view(0).personal.bread,0)
  assert.equal(view(1).personal.bread,1)
  r=engine.move(r,0,input('bake'),500)
  r=engine.move(r,0,input('harvest'),5100)
  assert.deepEqual(engine.expire(JSON.parse(JSON.stringify(r)),99999999),r)
  let preview=engine.newRoom('preview',farm,players,0,true)
  for(const type of ['harvest','bake']){
    const v=engine.view(preview,'a',0)
    preview=engine.move(preview,v.selfSeat,{...input(type),expectedRevision:v.revision},0)
  }
  assert.equal(adapter.previewReady(preview),true)
})

test('publish without preview still requires a readable archived entry',async t=>{
  const temp=await fs.mkdtemp(path.join(os.tmpdir(),'publish-'))
  t.after(()=>fs.rm(temp,{recursive:true,force:true}))
  const archiveDir=path.join(temp,'.pet-game-plugins')
  await fs.mkdir(archiveDir)
  const zip=pack(m),{digest,files}=await parsePackage(zip)
  const row={id:m.id,manifest:m,createdAt:1,digest,archiveBytes:zip.length,
    archiveEntries:[{path:m.entry,bytes:files.get(m.entry).length}]}
  const updates=[]
  const db=()=>({collection:name=>({
    findOne:async()=>row,
    updateOne:async(query,update)=>updates.push({name,query,update})
  })})
  const store=makeStore({db,archiveDir,assetSite:''})
  const publish=()=>store.publish(m.id,m.version,'admin')
  await assert.rejects(publish(),{status:503})
  assert.equal(updates.length,0)
  await makeArchiveStore(archiveDir).put(digest,zip)
  const result=await publish()
  assert.equal(result.status,'published')
  assert.equal(result.previewed,false)
  assert.equal(updates[1].name,'pet_plugin_v1_catalog')
  assert.equal(updates[1].update.$set.version,m.version)
})
