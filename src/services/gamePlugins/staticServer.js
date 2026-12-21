'use strict'
// Separate service. Never mount the asset handler under the privileged app origin.
const {createServer}=require('node:http')
const {extname}=require('node:path')
const {CONTENT,safePath,idOK,versionOK}=require('./package')
const {assetOrigin,makeStore}=require('./store')
function staticServer({asset,adminOrigin,assetSite=process.env.GIOVAN_GAME_PLUGIN_ASSET_ORIGIN}){
  const origin=assetOrigin(assetSite)
  const allowed=['tauri://localhost','http://tauri.localhost','https://tauri.localhost']
  if(adminOrigin){
    const url=new URL(adminOrigin)
    if(url.protocol!=='https:'||url.origin!==adminOrigin||adminOrigin===origin)throw Error('Invalid admin UI origin')
    allowed.push(adminOrigin)
  }
  return createServer(async(req,res)=>{
    function reject(status){res.writeHead(status,{'Cache-Control':'no-store','Content-Type':'text/plain','X-Content-Type-Options':'nosniff'});res.end()}
    try{
      if(req.headers.host!==new URL(origin).host||!['GET','HEAD'].includes(req.method))return reject(404)
      const parts=req.url.split('/')
      if(parts[0]!==''||parts[1]!=='game-plugins')return reject(404)
      const preview=parts[2]==='preview', token=preview?parts[3]:null,id=preview?null:parts[3],v=preview?null:parts[4]
      if(preview?!/^[a-f0-9]{48}$/.test(token):parts[2]!=='v1'||!idOK(id)||!versionOK(v))return reject(404)
      const path=parts.slice(preview?4:5).join('/'),type=CONTENT[extname(path)]
      if(!type||!safePath(path))return reject(404)
      const bytes=await asset(id,v,token,path);if(!bytes)return reject(404)
      const base=origin+parts.slice(0,preview?4:5).join('/')+'/'
      const csp=["sandbox allow-scripts","default-src 'none'","script-src "+base,"style-src "+base,"img-src "+base,"media-src "+base,
        "frame-src 'none'","connect-src 'none'","form-action 'none'","base-uri 'none'","object-src 'none'","worker-src 'none'","frame-ancestors "+allowed.join(' ')].join('; ')
      res.writeHead(200,{'Content-Type':type,'Content-Length':bytes.length,'Content-Security-Policy':csp,
        'Permissions-Policy':'camera=(), microphone=(), geolocation=(), clipboard-read=(), clipboard-write=(), display-capture=()',
        'X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer','Access-Control-Allow-Origin':'*',
        'Cache-Control':'no-store','Cross-Origin-Resource-Policy':'cross-origin'})
      res.end(req.method==='HEAD'?undefined:bytes)
    }catch{if(!res.headersSent)reject(503);else res.destroy()}
  })
}
if(require.main===module){
  ;(async()=>{
    const env=process.env,uri=env.PETS_GAME_PLUGIN_ASSET_MONGO_URI,port=Number(env.PETS_GAME_PLUGIN_ASSET_PORT||8799)
    if(env.PETS_GAME_PLUGINS_ENABLED!=='1'||!uri||!Number.isInteger(port)||port<1||port>65535)throw Error('Unconfigured standalone asset listener')
    await require('./archive').makeArchiveStore(env.PETS_GAME_PLUGIN_ARCHIVE_DIR).check()
    const mongoose=require('mongoose')
    await mongoose.connect(uri,{autoIndex:false,autoCreate:false,bufferCommands:false,maxPoolSize:3,serverSelectionTimeoutMS:3000})
    const store=makeStore({db:()=>mongoose.connection.db})
    const http=staticServer({asset:store.asset,adminOrigin:env.PETS_GAME_PLUGIN_ADMIN_ORIGIN})
    http.once('error',()=>{mongoose.disconnect();process.exitCode=1})
    http.listen(port,'127.0.0.1')
    const stop=()=>http.close(()=>mongoose.disconnect())
    process.once('SIGINT',stop);process.once('SIGTERM',stop)
  })().catch(()=>{console.error('独立游戏静态服务未启动；请核对专用只读数据库和端口配置。');process.exitCode=1})
}
module.exports={staticServer}
