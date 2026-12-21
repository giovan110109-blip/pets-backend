const http=require('node:http')
const fs=require('node:fs')
const {createHash}=require('node:crypto')
const {once}=require('node:events')
const {canaryBindHost}=require('../src/utils/canaryBind')
const legacy=process.env.PETS_LEGACY_ORIGIN
const original=new URL(legacy)
const assetBase=process.env.PETS_PUBLIC_ASSET_PATH || '/uploads/files'
const backendHost=process.env.PETS_CANARY_BACKEND_HOST || '127.0.0.1'
if (!['127.0.0.1','pets-backend-internal'].includes(backendHost)) throw Error('Invalid private Pets backend host')
if (original.origin!=='http://homepage-server:8998' || original.href!==original.origin+'/' ||
    !/^\/uploads\/[A-Za-z0-9_-]+$/.test(assetBase))
  throw Error('Canary configuration outside expected service scope')

const tokenRE=/^Bearer pets_[a-f0-9]{64}$/i
const getLocalAuth=(req)=>typeof req.headers.authorization==='string'?req.headers.authorization:''
const authorityPath='/api/pets/auth/session'
const SESSION_READ_TTL_MS=60_000
const MAX_SESSION_ENTRIES=256
const DEFAULT_RETRY_SECONDS=10
const safeProduct= /^\/api\/admin\/users\/([a-f0-9]{24})\/products\/desktop-pets\/access$/i
const privateProductsOrigin='http://homepage-server:18998'
const listen=async(s,port,host='127.0.0.1')=>{s.listen(port,host);await once(s,'listening')}
function send(res,status,data,headers={}){res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store',...headers});res.end(JSON.stringify(data))}
function err(res,status,message){send(res,status,{success:false,code:status,data:null,message})}
function legacyReq(path,bearer){return fetch(legacy+path,{redirect:'error',signal:AbortSignal.timeout(3200),headers:{Authorization:bearer,'X-Request-Timestamp':String(Date.now()),Accept:'application/json'}})}
function pipe(req,res,port) {
  const hostname=port===8998?original.hostname:backendHost
  const target=http.request({hostname,port,path:req.url,method:req.method,headers:{...req.headers,host:hostname+':'+port}},r=>{
    res.writeHead(r.statusCode,r.headers);r.pipe(res)
  })
  target.on('error',()=>{if(!res.headersSent)err(res,502,'本机联调服务暂不可用');else res.destroy()})
  req.on('aborted',()=>target.destroy());req.pipe(target)
}
async function main(){
  const productKey=fs.readFileSync('/run/canary/product-read.token','utf8').trim()
  const internalKey=fs.readFileSync('/run/canary/product-gateway.token','utf8').trim()
  if(!/^[a-f0-9]{64}$/.test(productKey)||!/^[a-f0-9]{64}$/.test(internalKey)||productKey===internalKey)throw Error('Pets authority credential unavailable')
  const policy=http.createServer(async(req,res)=>{
    const match=req.method==='GET' && safeProduct.exec(req.url)
    if(!match||getLocalAuth(req)!=='Bearer '+internalKey)return err(res,403,'请求不在本地授权网关范围内')
    try{
      const r=await fetch(privateProductsOrigin+'/internal/pets/product-access/'+match[1].toLowerCase(),{
        redirect:'error',signal:AbortSignal.timeout(3200),headers:{Authorization:'Bearer '+productKey,Accept:'application/json'},
      })
      const body=await r.json()
      if(!r.ok)return err(res,r.status===404?404:503,'正式权限服务拒绝或不可用')
      const {accessEnabled,productStatus,expired}=body.data??{}
      if(body.success!==true||typeof accessEnabled!=='boolean'||typeof productStatus!=='string')return err(res,503,'无法取得正式权限')
      send(res,200,{success:true,code:200,data:{accessEnabled,productStatus,expired}})
    }catch{return err(res,503,'正式权限服务暂不可用')}
  })
  const privateHost=await canaryBindHost(process.env.PETS_CANARY_BIND_ALIAS,'127.0.0.1')
  await listen(policy,19002,privateHost)
  const sessions=new Map()
  const sessionKey=bearer=>createHash('sha256').update(bearer).digest('hex')
  function forgetSession(bearer){
    const key=sessionKey(bearer)
    const entry=sessions.get(key)
    if(entry)entry.invalidated=true
    sessions.delete(key)
  }
  function reserveRead(key,now){
    for(const [id,entry] of sessions)
      if(!entry.pending && (entry.expiresAt ?? entry.retryAt ?? 0)<=now)sessions.delete(id)
    if(sessions.size>=MAX_SESSION_ENTRIES){
      const evict=[...sessions].find(([,entry])=>!entry.pending)
      if(!evict)return null
      sessions.delete(evict[0])
    }
    const entry={}
    sessions.set(key,entry)
    return entry
  }
  async function fetchCurrent(bearer){
    const r=await legacyReq(authorityPath,bearer)
    if(r.status===429){
      const raw=r.headers?.get('retry-after') ?? ''
      const seconds=/^\d{1,3}$/.test(raw)?Number(raw):0
      return {status:429,retryAfter:seconds>=1&&seconds<=300?seconds:DEFAULT_RETRY_SECONDS}
    }
    if(!r.ok)return {status:[401,403].includes(r.status)?r.status:503}
    const json=await r.json()
    const a=json.data?.account
    return json.success===true && typeof a?.username==='string' && a.username &&
      typeof a.id==='string' && /^[a-f0-9]{24}$/i.test(a.id) ? {status:200, account:a} : {status:403}
  }
  async function current(bearer,readOnly=false){
    if(!tokenRE.test(bearer))return {status:401}
    const key=sessionKey(bearer)
    if(!readOnly){
      // Writes, explicit login verification and WebSocket auth always check the original authority.
      const result=await fetchCurrent(bearer)
      if(result.status===401||result.status===403)forgetSession(bearer)
      return result
    }
    const now=Date.now()
    const existing=sessions.get(key)
    if(existing?.pending)return existing.pending
    if(existing?.result&&existing.expiresAt>now)return existing.result
    if(existing?.retryAt>now)return {status:429,retryAfter:Math.ceil((existing.retryAt-now)/1000)}
    const entry=reserveRead(key,now)
    if(!entry)return {status:503}
    // Capture when validation started so network latency cannot extend the cache lifetime.
    entry.pending=fetchCurrent(bearer).then(result=>{
      if(entry.invalidated)return {status:503}
      if(sessions.get(key)===entry){
        if(result.status===200){entry.result=result;entry.expiresAt=now+SESSION_READ_TTL_MS}
        else if(result.status===429){entry.retryAt=Date.now()+result.retryAfter*1000}
        else sessions.delete(key)
      }
      return result
    }).catch(error=>{if(sessions.get(key)===entry)sessions.delete(key);throw error})
      .finally(()=>{entry.pending=undefined})
    return entry.pending
  }
  function sessionError(res,{status,retryAfter}){
    if(status===429){
      const seconds=retryAfter ?? DEFAULT_RETRY_SECONDS
      return send(res,429,{success:false,code:429,data:null,message:'账号校验请求过于频繁，请稍后重试',
        details:{retryAfterSeconds:seconds}},{'Retry-After':String(seconds)})
    }
    return err(res,status,status===503?'账号服务暂不可用，请稍后重试':'请登录有桌宠产品权限的账号')
  }
  async function replySession(req,res,readOnly){
    try{
      const t=await current(getLocalAuth(req),readOnly)
      if(t.status!==200)return sessionError(res,t)
      return send(res,200,{success:true,code:200,data:{account:t.account}})
    }catch{return sessionError(res,{status:503})}
  }
  const account=http.createServer(async(req,res)=>{
    if(req.method!=='GET'||req.url!==authorityPath)return err(res,404,'未提供此接口')
    return replySession(req,res,req.headers['x-pets-session-read']==='1')
  })
  await listen(account,19001,privateHost)
  const target=18999
  const outer=http.createServer(async(req,res)=>{
    try{
      const pathname=new URL(req.url,'http://127.0.0.1').pathname
      if((pathname==='/healthz'||pathname==='/readyz') && req.method==='GET')return pipe(req,res,target)
      if(req.method==='POST'&&pathname==='/api/pets/auth/login') {
        let input=''
        for await(const chunk of req){input+=chunk;if(input.length>4096)return err(res,413,'登录数据过大')}
        try{if(typeof JSON.parse(input)?.username!=='string')return err(res,400,'登录数据无效')}
        catch{return err(res,400,'登录数据无效')}
        const r=await fetch(legacy+pathname,{method:'POST',redirect:'error',signal:AbortSignal.timeout(8000),headers:{'Content-Type':'application/json','X-Request-Timestamp':String(Date.now())},body:input})
        const body=await r.text()
        res.writeHead(r.status,{'Content-Type':'application/json','Cache-Control':'no-store'}); return res.end(body)
      }
      if(req.method==='POST'&&req.url==='/api/admin/register'&&req.headers['x-pets-registration']==='1')
        return pipe(req,res,8998)
      if((req.method==='GET'||req.method==='HEAD') && pathname.startsWith(assetBase+'/') &&
         /^pet-community-[a-f0-9]{24}-\d{1,2}\.webp$/.test(pathname.slice(assetBase.length+1)))return pipe(req,res,target)
      if(req.method==='GET'&&(pathname.startsWith(assetBase+'/')||pathname.startsWith('/uploads/photos/')))return pipe(req,res,8998)
      if(req.method==='GET'&&req.url===authorityPath)return replySession(req,res,false)
      const accountRoute=/^\/api\/pets\/auth\/(?:logout|profile\/bio)$/.test(pathname) ||
        pathname==='/api/admin/profile'&&req.method==='PUT' ||
        pathname==='/api/upload'&&req.method==='POST'&&req.headers['x-pets-avatar']==='1'
      if(accountRoute) {
        const bearer=getLocalAuth(req)
        const result=await current(bearer)
        if(result.status!==200)return sessionError(res,result)
        // A successful logout or profile update must not leave a gateway read snapshot.
        forgetSession(bearer)
        res.once?.('finish',()=>forgetSession(bearer))
        return pipe(req,res,8998)
      }
      const pluginPlayer=process.env.PETS_GAME_PLUGINS_ENABLED==='1'
      const pluginAdmin=process.env.PETS_GAME_PLUGIN_ADMIN_ENABLED==='1'||pluginPlayer
      if(['GET','POST'].includes(req.method) &&
         (pluginPlayer&&/^\/api\/pets\/game-plugins(?:\/|$)/.test(pathname)||
          pluginAdmin&&/^\/api\/admin\/pet-game-plugins(?:\/|$)/.test(pathname)))return pipe(req,res,target)
      if(/^\/api\/pets\/(?:assets|friends|chat|quick-reminders|reminders|social|presence|games)(?:\/|$)/.test(pathname)||
         pathname==='/api/upload'&&req.headers['x-pets-public-asset']==='1')return pipe(req,res,target)
      return err(res,404,'此联调入口不代理其他产品或发版')
    }catch{return err(res,503,'本机联调暂不可用')}
  })
  outer.on('upgrade',(req,socket,head)=>{
    if(req.url!=='/api/pets/chat/push')return socket.destroy()
    const hop=http.request({hostname:backendHost,port:target,path:req.url,method:req.method,headers:{...req.headers,host:backendHost+':'+target}})
    hop.on('upgrade',(r,up,upHead)=>{
      const headers=[]
      for(let i=0;i<r.rawHeaders.length;i+=2)headers.push(r.rawHeaders[i]+': '+r.rawHeaders[i+1])
      socket.write('HTTP/1.1 '+r.statusCode+' '+r.statusMessage+'\r\n'+headers.join('\r\n')+'\r\n\r\n')
      if(upHead.length)socket.write(upHead);if(head.length)up.write(head)
      socket.on('error',()=>up.destroy());up.on('error',()=>socket.destroy())
      socket.on('close',()=>up.destroy());up.on('close',()=>socket.destroy())
      socket.pipe(up).pipe(socket)
    });hop.on('response',()=>socket.destroy()).on('error',()=>socket.destroy());hop.end()
  })
  await listen(outer,9000,'0.0.0.0')
  console.log('Docker Pets gateway ready')
  process.once('SIGTERM',()=>{
    outer.close();policy.close();account.close()
    setTimeout(()=>process.exit(0),750).unref()
  })
}
main().catch(e=>{console.error('Canary startup failed:',e.name,e.message);process.exit(1)})
