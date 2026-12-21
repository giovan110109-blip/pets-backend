const assert=require('node:assert/strict'), fs=require('node:fs'), vm=require('node:vm')
const {EventEmitter}=require('node:events')
const test=require('node:test')
test('Pets gateway accepts different authorized accounts but keeps original permission checks',async()=>{
  const servers=new Map()
  const bearer=n=>'Bearer pets_'+n.repeat(64)
  const internal='e'.repeat(64)
  const authorityKey='f'.repeat(64)
  let grant=true
  let sessionStatus=200, sessionCalls=0, clock=1000, holdSession=null
  const legacy='http://homepage-server:8998'
  const users={alpha:{id:'1'.repeat(24),username:'alpha'},beta:{id:'2'.repeat(24),username:'beta'}}
  const logins=[]
  const pipes=[]
  const makeResponse=(status,body)=>({status,ok:status>=200&&status<300,headers:new Headers(status===429?{'Retry-After':'7'}:{}),json:async()=>body,text:async()=>JSON.stringify(body)})
  const fetch=async(url,opts)=>{
    const p=new URL(url).pathname
    if(p==='/api/pets/auth/login'){
      const {username}=JSON.parse(opts.body)
      logins.push(username)
      return makeResponse(users[username]?200:403,{success:!!users[username],data:{account:users[username]}})
    }
    if(p==='/api/pets/auth/session'){
      sessionCalls++
      if(sessionStatus!==200)return makeResponse(sessionStatus,{success:false})
      const name=opts.headers.Authorization===bearer('a')?'alpha':opts.headers.Authorization===bearer('b')?'beta':null
      if(holdSession)await holdSession
      return makeResponse(name?200:403,{success:!!name,data:{account:users[name]}})
    }
    if(p.startsWith('/internal/pets/product-access/')) {
      assert.equal(new URL(url).origin,'http://homepage-server:18998')
      assert.equal(opts.headers.Authorization,'Bearer '+authorityKey)
      assert.equal(p,'/internal/pets/product-access/'+users.alpha.id)
      return makeResponse(200,{success:true,data:{accessEnabled:grant,productStatus:'active',expired:!grant}})
    }
    throw Error('Unexpected upstream '+p)
  }
  const bindings=new Map()
  const http={createServer(handler){
    const s=new EventEmitter()
    s.listen=(port,host)=>{bindings.set(port,host);servers.set(port,handler);queueMicrotask(()=>s.emit('listening'))}
    return s
  },request(opts,callback){
    const req=new EventEmitter()
    pipes.push(opts)
    queueMicrotask(()=>callback({statusCode:200,headers:{},pipe:res=>res.end(JSON.stringify({host:opts.hostname}))}))
    return req
  }}
  const fakeProcess={env:{PETS_LEGACY_ORIGIN:legacy,PETS_CANARY_BACKEND_HOST:'pets-backend-internal',PETS_CANARY_BIND_ALIAS:'pets-gateway-internal'},once(){},exit(){throw Error('Gateway startup failed')}}
  vm.runInNewContext(fs.readFileSync(require('node:path').join(__dirname,'../deploy/canary-gateway.cjs'),'utf8'),{
    URL,AbortSignal,fetch,Date:class extends Date{static now(){return clock}},process:fakeProcess,console:{log(){},error(){}},
    require:name=>name==='../src/utils/canaryBind'?{canaryBindHost:async alias=>{assert.equal(alias,'pets-gateway-internal');return '172.30.0.2'}}:name==='node:http'?http:name==='node:fs'?{readFileSync:p=>p.endsWith('/product-gateway.token')?internal:p.endsWith('/product-read.token')?authorityKey:(()=>{throw Error('Unexpected credential file')})()}:require(name),
  })
  await new Promise(resolve=>setImmediate(resolve))
  assert.deepEqual([...bindings],[[19002,'172.30.0.2'],[19001,'172.30.0.2'],[9000,'0.0.0.0']])
  const call=(port,method,url,auth,body,headers={})=>new Promise((resolve,reject)=>{
    const req=new EventEmitter()
    Object.assign(req,{method,url,headers:{...headers,...(auth?{authorization:auth}:{})},pipe(){},async *[Symbol.asyncIterator](){if(body)yield JSON.stringify(body)}})
    let status, responseHeaders
    const res=new EventEmitter()
    res.writeHead=(code,h)=>{status=code;responseHeaders=h}
    res.end=raw=>{res.emit('finish');resolve({status,headers:responseHeaders,body:JSON.parse(raw)})}
    Promise.resolve(servers.get(port)(req,res)).catch(reject)
  })
  for(const [name,key] of [['alpha','a'],['beta','b']]){
    assert.equal((await call(9000,'POST','/api/pets/auth/login',null,{username:name,password:'mock'})).status,200)
    const session=await call(19001,'GET','/api/pets/auth/session',bearer(key))
    assert.equal(session.status,200)
    assert.equal(session.body.data.account.username,name)
    assert.equal((await call(9000,'PUT','/api/admin/profile',bearer(key))).body.host,'homepage-server')
  }
  assert.equal((await call(9000,'POST','/api/pets/auth/login',null,{username:'denied',password:'mock'})).status,403)
  assert.deepEqual(logins,['alpha','beta','denied'])
  const session='/api/pets/auth/session', read={'x-pets-session-read':'1'}
  let base=sessionCalls
  const same=Array.from({length:12},()=>call(19001,'GET',session,bearer('a'),null,read))
  assert.ok((await Promise.all(same)).every(r=>r.status===200))
  assert.equal(sessionCalls,base+1)
  assert.equal((await call(19001,'GET',session,bearer('a'),null,read)).status,200)
  assert.equal(sessionCalls,base+1,'recent reads reuse the validation')
  assert.equal((await call(19001,'GET',session,bearer('b'),null,read)).body.data.account.username,'beta')
  assert.equal(sessionCalls,base+2,'cache never crosses sessions')
  clock+=59_999
  for(let i=0;i<120;i++)assert.equal((await call(19001,'GET',session,bearer('a'),null,read)).status,200)
  assert.equal(sessionCalls,base+2,'high-volume reads still reuse a single result for 60 seconds')
  sessionStatus=429
  const strict=await call(9000,'GET',session,bearer('a'),null,read)
  assert.equal(strict.status,429,'public caller cannot request cached validation')
  assert.equal(strict.headers['Retry-After'],'7')
  assert.equal(sessionCalls,base+3,'explicit verification does not proxy a second request')
  clock+=1
  const fresh=await call(19001,'GET',session,bearer('a'),null,read)
  assert.equal(fresh.status,429,'expired authorization fails closed')
  assert.equal(fresh.body.details.retryAfterSeconds,7)
  clock+=3000
  sessionStatus=200
  const quiet=await Promise.all(Array.from({length:12},()=>call(19001,'GET',session,bearer('a'),null,read)))
  assert.ok(quiet.every(r=>r.status===429&&r.headers['Retry-After']==='4'))
  assert.equal(sessionCalls,base+4,'requests during cooldown do not amplify upstream rate limiting')
  clock+=4000
  assert.equal((await call(19001,'GET',session,bearer('a'),null,read)).status,200)
  clock+=60_000
  sessionStatus=403
  assert.equal((await call(19001,'GET',session,bearer('a'),null,read)).status,403,'read reuse expires')
  sessionStatus=200
  assert.equal((await call(19001,'GET',session,bearer('a'),null,read)).status,200)
  sessionStatus=403
  assert.equal((await call(9000,'PUT','/api/admin/profile',bearer('a'),null,read)).status,403,'write cannot use a cached read')
  sessionStatus=200
  assert.equal((await call(19001,'GET',session,bearer('a'),null,read)).status,200)
  assert.equal((await call(9000,'POST','/api/pets/auth/logout',bearer('a'))).status,200)
  sessionStatus=401
  assert.equal((await call(19001,'GET',session,bearer('a'),null,read)).status,401,'logout drops a warm read cache')
  sessionStatus=200
  let release
  holdSession=new Promise(resolve=>{release=resolve})
  const stale=call(19001,'GET',session,bearer('a'),null,read)
  holdSession=null
  assert.equal((await call(9000,'POST','/api/pets/auth/logout',bearer('a'))).status,200)
  release()
  assert.equal((await stale).status,503,'an in-flight refresh cannot resurrect a logged-out session')
  sessionStatus=401
  assert.equal((await call(19001,'GET',session,bearer('a'),null,read)).status,401)
  sessionStatus=200
  assert.equal((await call(19001,'GET','/api/pets/auth/session',bearer('c'))).status,403)
  assert.equal((await call(19001,'GET','/api/pets/auth/session')).status,401)
  assert.equal((await call(9000,'PUT','/api/admin/profile')).status,401)
  const productPath = '/api/admin/users/'+users.alpha.id+'/products/desktop-pets/access'
  assert.equal((await call(19002,'GET',productPath,'Bearer '+internal)).body.data.accessEnabled,true)
  grant=false
  assert.equal((await call(19002,'GET',productPath,'Bearer '+internal)).body.data.accessEnabled,false)
  assert.equal((await call(19002,'GET',productPath,'Bearer '+authorityKey)).status,403)
  assert.equal((await call(19002,'GET','/api/admin/users/'+users.alpha.id+'/products/desktop-pets/access')).status,403)
  assert.equal((await call(9000,'GET','/api/admin/users',bearer('a'))).status,404)
  const register='/api/admin/register'
  assert.equal((await call(9000,'POST',register,null,{})).status,404)
  assert.equal((await call(9000,'POST',register,null,{}, {'x-pets-registration':'0'})).status,404)
  assert.equal((await call(9000,'GET',register,null,null, {'x-pets-registration':'1'})).status,404)
  assert.equal((await call(9000,'POST',register+'/email-code',null,{}, {'x-pets-registration':'1'})).status,404)
  assert.equal((await call(9000,'POST',register,null,{}, {'x-pets-registration':'1'})).body.host,'homepage-server')
  assert.equal(pipes.at(-1).headers['x-pets-registration'],'1')
  assert.equal(pipes.at(-1).path,register)
  assert.equal((await call(9000,'GET','/api/pets/games/gomoku?peerId='+users.beta.id,bearer('a'))).body.host,'pets-backend-internal')
  assert.equal((await call(9000,'POST','/api/pets/games/draw/start',bearer('a'),{})).body.host,'pets-backend-internal')
  const adminToken=bearer('a')
  assert.equal((await call(19001,'GET','/api/admin/verify',adminToken)).status,404)
  assert.equal((await call(9000,'GET','/api/pets/game-plugins/catalog',bearer('a'))).status,404)
  assert.equal((await call(9000,'GET','/api/admin/pet-game-plugins/versions',adminToken)).status,404)
  fakeProcess.env.PETS_GAME_PLUGINS_ENABLED='1'
  assert.equal((await call(9000,'GET','/api/pets/game-plugins/catalog',bearer('a'))).body.host,'pets-backend-internal')
  assert.equal((await call(9000,'POST','/api/admin/pet-game-plugins/imports',adminToken)).body.host,'pets-backend-internal')
  const scopeHeader={'x-pets-verify-scope':'game-plugins-v1'}
  assert.equal((await call(19001,'GET','/api/admin/verify',adminToken)).status,404)
  assert.equal((await call(19001,'GET','/api/admin/verify',adminToken,null,scopeHeader)).status,404)
  assert.equal((await call(19001,'GET','/api/admin/verify?other=1',adminToken)).status,404)
  assert.equal((await call(9000,'GET','/api/admin/verify',adminToken,null,scopeHeader)).status,404)
  delete fakeProcess.env.PETS_GAME_PLUGINS_ENABLED
  fakeProcess.env.PETS_GAME_PLUGIN_ADMIN_ENABLED='1'
  assert.equal((await call(9000,'GET','/api/pets/game-plugins/catalog',bearer('a'))).status,404)
  assert.equal((await call(9000,'GET','/api/admin/pet-game-plugins/test-game/1.0.0/preview/'+('a'.repeat(48))+'/bundle',adminToken)).body.host,'pets-backend-internal')
  assert.equal((await call(9000,'GET','/api/admin/users',adminToken)).status,404)
  delete fakeProcess.env.PETS_GAME_PLUGIN_ADMIN_ENABLED
  const owned='/uploads/files/pet-community-'+users.alpha.id+'-0.webp'
  assert.equal((await call(9000,'GET',owned)).body.host,'pets-backend-internal')
  assert.equal((await call(9000,'HEAD',owned)).body.host,'pets-backend-internal')
  assert.equal((await call(9000,'GET','/uploads/files/other.webp')).body.host,'homepage-server')
  assert.equal((await call(9000,'GET','/uploads/photos/avatar.webp')).body.host,'homepage-server')
})
