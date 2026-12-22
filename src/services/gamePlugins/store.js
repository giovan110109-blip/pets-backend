'use strict'
const {randomBytes}=require('node:crypto')
const {HttpError}=require('../../utils/response')
const {parsePackage,idOK,versionOK,safePath,CONTENT,PREVIEW_LIMITS}=require('./package')
const {posix}=require('node:path')
const {makeArchiveStore}=require('./archive')
const R=require('./rooms')
const {rule}=require('./rules')
const die=(m,s)=>{throw new HttpError(m,s)}
const validPeer=v=>typeof v==='string'&&/^[a-f0-9]{24}$/.test(v)
const roomId=v=>typeof v==='string'&&/^[a-f0-9]{40}$/.test(v)
function assetOrigin(value){
  let u;try{u=new URL(value)}catch{throw Error('Dedicated game asset origin required')}
  const h=u.hostname
  if(u.protocol!=='https:'||u.origin!==value||u.port||!/(?:^|\.)[a-z][a-z0-9-]*\.[a-z]{2,}$/.test(h)||h==='giovan.cn'||h.endsWith('.giovan.cn')||h.endsWith('.invalid')||h.endsWith('.localhost'))throw Error('Dedicated HTTPS site required for game assets')
  return u.origin
}
function makeStore({db,friend,notify=async()=>{},now=Date.now,assetSite=process.env.GIOVAN_GAME_PLUGIN_ASSET_ORIGIN,
  archiveDir=process.env.PETS_GAME_PLUGIN_ARCHIVE_DIR,runtimeEnabled=true,
  previewTransport=runtimeEnabled&&assetSite?'isolated-url':'bundle'}){
  const origin=runtimeEnabled&&assetSite?assetOrigin(assetSite):null
  const assetTransport=origin?'isolated-url':'bundle'
  if(!['isolated-url','bundle'].includes(previewTransport)||(!origin&&previewTransport!=='bundle'))throw Error('Invalid game preview mode')
  let archive
  try{archive=makeArchiveStore(archiveDir)}catch(error){if(runtimeEnabled)throw error}
  async function checkAdminStorage(){
    try{
      if(!archive)throw Error('Missing archive binding')
      await archive.check(true)
    }catch{die('小游戏上传目录未配置或暂不可用',503)}
  }
  const publicPath=(m)=>origin?origin+'/game-plugins/v1/'+m.id+'/'+m.version+'/':null
  const c=n=>db().collection('pet_plugin_v1_'+n)
  let indexed
  async function init(){
    if(!indexed) indexed=Promise.all([
      c('rooms').createIndex({players:1,preview:1,createdAt:-1,_id:-1}),
      c('rooms').createIndex({previewUntil:1},{expireAfterSeconds:0}),
      c('versions').createIndex({id:1,createdAt:-1}),
      c('players').createIndex({until:1},{expireAfterSeconds:0}),
      c('previews').createIndex({until:1},{expireAfterSeconds:0})
    ]).catch(e=>{indexed=null;throw e})
    await indexed
  }
  const version=async(id,v)=>idOK(id)&&versionOK(v)?c('versions').findOne({_id:id+'@'+v}):null
  const metadata=(row,url=publicPath(row.manifest))=>{const m=row.manifest;return {...m,assetTransport:url?'isolated-url':'bundle',entryUrl:url?url+m.entry:null,coverUrl:url?url+m.cover:null}}
  const roomView=(row,actor,time)=>{
    const view=R.view(row,actor,time)
    if(row.preview)return view
    // Existing rooms keep their chosen game version when transport changes.
    const isolated=origin&&typeof view.entryUrl==='string'&&view.entryUrl.startsWith(origin+'/game-plugins/v1/'+row.gameId+'/'+row.gameVersion+'/')
    return {...view,assetTransport:isolated?'isolated-url':'bundle',entryUrl:isolated?view.entryUrl:null}
  }
  const adminView=(row,active)=>({id:row.id,version:row.manifest.version,name:row.manifest.name,manifest:row.manifest,
    status:active===row.manifest.version?'published':row.publishedAt?'archived':'draft',digest:row.digest,
    previewed:!!row.previewedAt,createdAt:new Date(row.createdAt).toISOString()})
  async function importZip(bytes,actor){
    const {files,digest,manifest:m}=await parsePackage(bytes,{forBundle:previewTransport==='bundle'}),id=m.id+'@'+m.version
    if(await version(m.id,m.version))die('该游戏版本已经存在',409)
    try{await archive.put(digest,bytes)}catch{die('游戏包共享上传目录暂不可用',503)}
    const row={_id:id,id:m.id,manifest:m,digest,archiveBytes:bytes.length,
      archiveEntries:[...files].map(([path,data])=>({path,bytes:data.length})),createdAt:now(),createdBy:actor}
    try{
      await c('versions').insertOne(row);return adminView(row)
    }catch(e){
      // A verified archive is content-addressed. Never remove it on a metadata
      // race: another successful import may already point to the same digest.
      if(e.code===11000)die('该游戏版本已经存在',409);throw e
    }
  }
  async function catalog(actor,register=true){
    if(register){
      const until=new Date(now()+7*86400000)
      await c('players').updateOne({_id:actor},{$set:{until}},{upsert:true})
    }
    const pointers=await c('catalog').find({enabled:true}).sort({_id:1}).limit(500).toArray()
    const list=await c('versions').find({_id:{$in:pointers.map(p=>p._id+'@'+p.version)}}).toArray()
    return list.map(row=>metadata(row)).sort((a,b)=>a.name.localeCompare(b.name))
  }
  async function versions(){
    const rows=await c('versions').find({}).sort({createdAt:-1}).limit(500).toArray()
    const pointers=await c('catalog').find({enabled:true},{projection:{version:1}}).toArray()
    const active=new Map(pointers.map(p=>[p._id,p.version]))
    return rows.map(row=>adminView(row,active.get(row.id)))
  }
  async function ensureArchived(row){
    if(!Array.isArray(row.archiveEntries))die('该旧测试版本没有原 ZIP，请以新版本导入',409)
    const entry=row.archiveEntries.find(asset=>asset.path===row.manifest.entry)
    let available
    try{available=entry&&await archive.read(row.digest,row.archiveBytes,entry.path,entry.bytes)}
    catch{die('游戏包共享上传目录或压缩包暂不可用',503)}
    if(!available?.length)die('游戏包中没有可用入口',503)
  }
  async function preview(id,v,actor){
    const row=await version(id,v);if(!row)die('找不到版本',404)
    await ensureArchived(row)
    const token=randomBytes(24).toString('hex'),time=now(),until=new Date(time+600000)
    const url=previewTransport==='isolated-url'?origin+'/game-plugins/preview/'+token+'/':null
    const game=metadata(row,url), r=R.newRoom(keyPreview(token),game,[actor,'preview:'+actor],time,true)
    r.previewUntil=until
    await c('previews').insertOne({_id:token,versionKey:row._id,until,actor,roomId:r._id,transport:previewTransport})
    await c('rooms').insertOne(r)
    return {token,room:R.view(r,actor,time),entryUrl:game.entryUrl,expiresAt:until,previewTransport}
  }
  function keyPreview(token){return token.slice(0,40)}
  async function previewAccess(id,v,actor,token){
    if(!idOK(id)||!versionOK(v)||typeof token!=='string'||!/^[a-f0-9]{48}$/.test(token))die('预览已过期',404)
    const p=await c('previews').findOne({_id:token,versionKey:id+'@'+v,actor,until:{$gt:new Date(now())}})
    if(!p)die('预览已过期',404)
    return p
  }
  async function previewGet(id,v,actor,token){
    const p=await previewAccess(id,v,actor,token)
    return R.view(await load(p.roomId,actor,true),actor,now())
  }
  async function previewBundle(id,v,actor,token){
    if(previewTransport!=='bundle')die('当前后台未开启同域网页预览',404)
    const p=await previewAccess(id,v,actor,token)
    if(p.transport!=='bundle')die('此预览需要重新打开',404)
    const row=await version(id,v)
    return exportBundle(row,id,v)
  }
  async function exportBundle(row,id,v){
    if(!row||!Array.isArray(row.archiveEntries))die('找不到可预览游戏包',404)
    try{
      const {manifest:m,files}=await archive.bundle(row.digest,row.archiveBytes)
      if(m.id!==id||m.version!==v||m.entry!==row.manifest.entry)die('找不到可预览游戏包',404)
      return {entry:m.entry,files:[...files].map(([path,data])=>({path,mime:CONTENT[posix.extname(path)],base64:data.toString('base64')}))}
    }catch(error){
      if(error instanceof HttpError&&[404,413].includes(error.status))throw error
      die('游戏包共享上传目录或压缩包暂不可用',503)
    }
  }
  async function publishedGame(id,v){
    if(!runtimeEnabled||!idOK(id)||!versionOK(v))die('找不到已发布游戏包',404)
    const pointer=await c('catalog').findOne({_id:id,version:v,enabled:true})
    const row=pointer&&await version(id,v)
    if(!row?.publishedAt)die('找不到已发布游戏包',404)
    return row
  }
  async function gameBundle(id,v){
    return exportBundle(await publishedGame(id,v),id,v)
  }
  async function gameCover(id,v){
    const row=await publishedGame(id,v)
    const m=row.manifest
    const missing=()=>die('封面不可用',404)
    if(m?.id!==id||m.version!==v||!safePath(m.cover)||!Array.isArray(row.archiveEntries))missing()
    const mime=CONTENT[posix.extname(m.cover)]
    const size=row.archiveEntries.find(e=>e.path===m.cover)?.bytes
    if(!['image/png','image/jpeg','image/webp'].includes(mime)||!Number.isSafeInteger(size)||size<12||size>256*1024)missing()
    const bytes=await archive.read(row.digest,row.archiveBytes,m.cover,size)
    if(!bytes||bytes.length!==size)missing()
    const magic=bytes.subarray(0,12).toString('hex')
    if(!(mime==='image/png'?magic.startsWith('89504e470d0a1a0a'):
      mime==='image/jpeg'?magic.startsWith('ffd8ff'):magic.startsWith('52494646')&&magic.endsWith('57454250')))missing()
    return {mime,bytes}
  }
  async function roomBundle(id,actor){
    if(!runtimeEnabled)die('找不到已发布游戏包',404)
    // A GET for bytes may check membership, but must not expire/write the room.
    const room=await scopedRoom(id,actor,false)
    const row=await version(room.gameId,room.gameVersion)
    if(!row?.publishedAt)die('找不到已发布游戏包',404)
    return exportBundle(row,room.gameId,room.gameVersion)
  }
  async function previewAction(id,v,actor,token,input){
    const p=await previewAccess(id,v,actor,token)
    const result=await change(p.roomId,actor,true,(r,_,time)=>{
      const old = r.receipts.find(x=>x.id===String(input.actionId).toLowerCase())
      const seat=old?.seat??r.turnSeat??input.previewSeat??(r.revision%2)
      if(seat!==0&&seat!==1)die('预览已结束',409)
      return R.move(r,seat,input,time)
    })
    const internal=await load(p.roomId,actor,true)
    if(rule(internal.rules.template).previewReady(internal)){
      await c('versions').updateOne({_id:p.versionKey},{$set:{previewedAt:now(),previewedBy:actor}})
    }
    return result
  }
  async function publish(id,v,actor){
    const row=await version(id,v)
    if(!row)die('找不到版本',404)
    if(!row.previewedAt)die('请先完成一次预览对局',409)
    await ensureArchived(row)
    const t=now()
    // Mark assets readable before switching the live pointer; active rooms can still read old versions.
    await c('versions').updateOne({_id:row._id},{$set:{publishedAt:t,publishedBy:actor}})
    await c('catalog').updateOne({_id:id},{$set:{enabled:true,version:v,updatedAt:t,updatedBy:actor}},{upsert:true})
    return adminView({...row,publishedAt:t},v)
  }
  async function unpublish(id,actor){
    if(!idOK(id))die('游戏 ID 无效',400)
    const result=await c('catalog').updateOne({_id:id},{$set:{enabled:false,updatedAt:now(),updatedBy:actor}})
    if(!result.matchedCount)die('找不到游戏',404)
    return {id,status:'unpublished'}
  }
  async function authorise(actor,peer){
    if(!validPeer(peer)||actor===peer)die('无效的好友',400)
    if(!await friend(actor,peer))die('仅限当前好友',404)
  }
  async function announce(r,actor){if(!r.preview)await notify(r.players,actor).catch(()=>{})}
  async function invite(actor,{peerId,gameId,requestId}){
    await authorise(actor,peerId)
    if(!R.uuid(requestId)||!idOK(gameId))die('邀请参数无效',400)
    let _id=R.key(actor,requestId)
    const replay=async(row)=>{
      if(!row.players.includes(actor)||!row.players.includes(peerId)||row.gameId!==gameId)die('邀请编号已被使用',409)
      return roomView(await current(row),actor,now())
    }
    const exists=await c('rooms').findOne({_id});if(exists)return replay(exists)
    if(!await c('players').findOne({_id:peerId,until:{$gt:new Date(now())}}))die('好友尚未启用扩展游戏',409)
    const ptr=await c('catalog').findOne({_id:gameId,enabled:true})
    const row=ptr&&await version(gameId,ptr.version);if(!row)die('游戏未上架',404)
    if(rule(row.manifest.rules.template).persistentPair){
      _id=R.key([actor,peerId].sort().join(':')+':'+gameId,'shared')
      const same=await c('rooms').findOne({_id});if(same)return replay(same)
    }
    const time=now(),r=R.newRoom(_id,metadata(row),[actor,peerId],time)
    if(await c('rooms').countDocuments({players:actor,preview:false,createdAt:{$gte:time-60000}},{limit:30})>=30)die('请稍后再发邀请',429)
    try{await c('rooms').insertOne(r)}catch(e){if(e.code!==11000)throw e;return replay(await c('rooms').findOne({_id}))}
    await announce(r,actor);return roomView(r,actor,time)
  }
  async function current(r){
    for(let n=0;n<4;n++){
      if(!r)die('没有这场对局',404)
      const next=R.expire(r,now());if(next===r)return r
      if((await c('rooms').replaceOne({_id:r._id,revision:r.revision},next)).matchedCount)return next
      r=await c('rooms').findOne({_id:r._id})
    }
    die('对局正在同步',409)
  }
  async function scopedRoom(id,actor,preview){
    if(!roomId(id))die('没有这场对局',404)
    const r=await c('rooms').findOne({_id:id,players:actor,preview})
    if(!r|| (preview && (r.players[0]!==actor||r.previewUntil<=new Date(now()))))die('没有这场对局',404)
    if(!preview)await authorise(actor,r.players[1-r.players.indexOf(actor)])
    return r
  }
  const load=async(id,actor,preview)=>current(await scopedRoom(id,actor,preview))
  async function change(id,actor,preview,apply,input){
    let r=await load(id,actor,preview)
    for(let i=0;i<4;i++){
      const t=now(),seat=r.players.indexOf(actor)
      if(input && r.receipts.length>=128){
        const past=r.receipts.slice(0,-64)
        // Only previously committed receipts are archived; preserve them durably before pruning a room.
        const ops=past.map(item=>({updateOne:{filter:{_id:id+':'+item.seat+':'+item.id},update:{$setOnInsert:{...item}},upsert:true}}))
        try{await c('receipts').bulkWrite(ops,{ordered:false})}catch(e){
          if(!e.writeErrors?.length||!e.writeErrors.every(w=>w.code===11000))throw e
        }
        r={...r,receipts:r.receipts.slice(-64),hasArchivedReceipts:true}
      }
      if(input && r.hasArchivedReceipts && R.uuid(input.actionId)){
        const prior=await c('receipts').findOne({_id:id+':'+seat+':'+input.actionId.toLowerCase()})
        if(prior){const ref={...r,receipts:[prior]};R.move(ref,seat,input,t);return roomView(r,actor,t)}
      }
      let next
      try{next=apply(r,seat,t)}catch(e){if(e.status===409)e.details={room:roomView(r,actor,t)};throw e}
      if(next===r)return roomView(r,actor,t)
      const result=await c('rooms').replaceOne({_id:r._id,revision:r.revision},next)
      if(result.matchedCount){await announce(next,actor);return roomView(next,actor,t)}
      r=await load(id,actor,preview)
    }
    throw new HttpError('对局已更新',409,{room:roomView(r,actor,now())})
  }
  async function list(actor,peer,history,cursor){
    if(peer)await authorise(actor,peer)
    const q={players:peer?{$all:[actor,peer]}:actor,preview:false}
    if(history)q.status={$in:['finished','cancelled']}
    if(cursor){
      const match=typeof cursor==='string'&&/^(\d{10,15}):([a-f0-9]{40})$/.exec(cursor)
      if(!match)die('翻页位置无效',400)
      const t=Number(match[1]);q.$or=[{createdAt:{$lt:t}},{createdAt:t,_id:{$lt:match[2]}}]
    }
    const rows=await c('rooms').find(q).sort({createdAt:-1,_id:-1}).limit(51).toArray()
    const visible=[],peers=new Map()
    for(const row of rows.slice(0,50)){
      const other=row.players[1-row.players.indexOf(actor)]
      if(!peer&&!peers.has(other))peers.set(other,await friend(actor,other))
      if(peer||peers.get(other))visible.push(roomView(await current(row),actor,now()))
    }
    const last=rows[49];return {rooms:visible,nextCursor:rows.length>50?last.createdAt+':'+last._id:null}
  }
  async function asset(id,v,token,path){
    let row
    if(token){
      const p=await c('previews').findOne({_id:token,transport:{$ne:'bundle'},until:{$gt:new Date(now())}})
      if(p)row=await c('versions').findOne({_id:p.versionKey})
    }else{row=await version(id,v);if(!row?.publishedAt)return null}
    if(!row)return null
    if(!safePath(path)||!Array.isArray(row.archiveEntries))return null
    const entry=row.archiveEntries.find(asset=>asset.path===path)
    return entry?archive.read(row.digest,row.archiveBytes,path,entry.bytes):null
  }
  return {init,checkAdminStorage,catalog,versions,importZip,preview,previewGet,previewAction,previewBundle,gameBundle,gameCover,roomBundle,publish,unpublish,invite,list,asset,assetTransport,
    capabilities:{playerAvailable:runtimeEnabled,previewTransport,...(previewTransport==='bundle'?{previewLimits:PREVIEW_LIMITS}:{})},
    room:async(id,actor)=>roomView(await load(id,actor,false),actor,now()),
    accept:(id,actor)=>change(id,actor,false,R.accepted),
    action:(id,actor,input)=>change(id,actor,false,(r,s,t)=>R.move(r,s,input,t),input)}
}
module.exports={makeStore,assetOrigin}
