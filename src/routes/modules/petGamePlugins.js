'use strict'
const Router=require('@koa/router')
const {getSessionUser,getGamePluginAdmin,GAME_PLUGIN_MANAGE}=require('../../services/petAccountService')
const {requireAdminPermission}=require('../../middleware/requirePermission')
const {HttpError,Response}=require('../../utils/response')
const {makeStore}=require('../../services/gamePlugins/store')
const {readBytes,LIMIT}=require('../../services/gamePlugins/package')
const PLAYER='/api/pets/game-plugins', ADMIN='/api/admin/pet-game-plugins'
function createRouter({store,user=getSessionUser,admin=getGamePluginAdmin,assetSite,archiveDir,players=true}={}){
  store??=defaultStore(assetSite,archiveDir,players)
  const router=new Router()
  const permission=requireAdminPermission(GAME_PLUGIN_MANAGE)
  const wrap=fn=>async ctx=>{await store.init();ctx.body=Response.success(await fn(ctx,String(ctx.state.user._id),ctx.request.body||{}))}
  const auth=lookup=>async(ctx,next)=>{
    ctx.set('Cache-Control','private, no-store');ctx.vary('Authorization')
    ctx.state.user=await lookup(ctx.get('Authorization'));await next()
  }
  let importing=false,sendingBundle=false
  const p=auth(user),a=auth(admin)
  const storage=async(ctx,next)=>{await store.checkAdminStorage();await next()}
  const adminOnly=[a,permission,storage]
  const deliverBundle=read=>async ctx=>{
    if(sendingBundle)throw new HttpError('正在读取另一个游戏包，请稍后重试',429)
    sendingBundle=true
    let workFinished=false,responseFinished=ctx.res.destroyed
    const release=()=>{
      if(!workFinished||!responseFinished)return
      ctx.res.off('finish',end);ctx.res.off('close',end);sendingBundle=false
    }
    const end=()=>{responseFinished=true;release()}
    ctx.res.once('finish',end);ctx.res.once('close',end)
    try{
      const data=await read(ctx.params,String(ctx.state.user._id))
      ctx.set('X-Content-Type-Options','nosniff')
      ctx.set('Content-Security-Policy',"default-src 'none'; sandbox; frame-ancestors 'none'")
      ctx.set('Content-Disposition','attachment; filename="game-bundle.json"')
      ctx.type='application/json'
      ctx.body=Response.success(data)
    }catch(error){responseFinished=true;throw error}
    finally{workFinished=true;release()}
  }
  if(players){
    router.get(PLAYER+'/catalog',p,async ctx=>{
      if(ctx.query.hostApi!=='1')throw new HttpError('不支持的插件 API 版本',400)
      if(ctx.query.browse!==undefined&&ctx.query.browse!=='1')throw new HttpError('无效的游戏浏览模式',400)
      const register=ctx.query.browse!=='1'
      if(register)await store.init()
      const games=await store.catalog(String(ctx.state.user._id),register)
      ctx.body=Response.success({games,assetTransport:store.assetTransport})
    })
    router.get(PLAYER+'/games/:id/:version/cover',p,async ctx=>{
      const {mime,bytes}=await store.gameCover(ctx.params.id,ctx.params.version)
      ctx.set('X-Content-Type-Options','nosniff')
      ctx.type=mime
      ctx.body=bytes
    })
    router.get(PLAYER+'/games/:id/:version/bundle',p,deliverBundle(({id,version})=>store.gameBundle(id,version)))
    router.get(PLAYER+'/rooms/:id/bundle',p,deliverBundle(({id},actor)=>store.roomBundle(id,actor)))
    router.post(PLAYER+'/invites',p,wrap(async(_,u,b)=>({room:await store.invite(u,b)})))
    router.post(PLAYER+'/invites/:id/accept',p,wrap(async(ctx,u)=>({room:await store.accept(ctx.params.id,u)})))
    router.get(PLAYER+'/rooms/:id',p,wrap(async(ctx,u)=>({room:await store.room(ctx.params.id,u)})))
    router.post(PLAYER+'/rooms/:id/actions',p,wrap(async(ctx,u,b)=>({room:await store.action(ctx.params.id,u,b)})))
    for(const list of ['rooms','history'])router.get(PLAYER+'/'+list,p,wrap((ctx,u)=>store.list(u,ctx.query.peerId,list==='history',ctx.query.cursor)))
  }
  router.get(ADMIN+'/versions',...adminOnly,wrap(async()=>({versions:await store.versions(),...store.capabilities})))
  router.post(ADMIN+'/imports',...adminOnly,wrap(async(ctx,u)=>{
    if(ctx.request.type!=='application/zip')throw new HttpError('请上传 application/zip 原始包',415)
    if(Number(ctx.get('Content-Length'))>LIMIT)throw new HttpError('ZIP 过大',413)
    if(importing)throw new HttpError('已有 ZIP 正在校验，请稍后重试',429)
    importing=true
    try{return {version:await store.importZip(await readBytes(ctx.req,LIMIT),u)}}finally{importing=false}
  }))
  router.post(ADMIN+'/:id/:version/preview',...adminOnly,wrap(async(ctx,u)=>({preview:await store.preview(ctx.params.id,ctx.params.version,u)})))
  router.get(ADMIN+'/:id/:version/preview/:token',...adminOnly,wrap(async(ctx,u)=>({room:await store.previewGet(ctx.params.id,ctx.params.version,u,ctx.params.token)})))
  router.get(ADMIN+'/:id/:version/preview/:token/bundle',...adminOnly,deliverBundle(({id,version,token},actor)=>store.previewBundle(id,version,actor,token)))
  router.post(ADMIN+'/:id/:version/preview/:token/actions',...adminOnly,wrap(async(ctx,u,b)=>({room:await store.previewAction(ctx.params.id,ctx.params.version,u,ctx.params.token,b)})))
  router.post(ADMIN+'/:id/:version/publish',...adminOnly,wrap(async(ctx,u)=>({version:await store.publish(ctx.params.id,ctx.params.version,u)})))
  router.post(ADMIN+'/:id/unpublish',...adminOnly,wrap(async(ctx,u)=>store.unpublish(ctx.params.id,u)))
  return router
}
function defaultStore(assetSite,archiveDir,players){
  const {connection}=require('mongoose'),friends=require('../../services/petFriendService'),push=require('../../services/petChatPushService')
  return makeStore({assetSite,archiveDir,runtimeEnabled:players,previewTransport:'bundle',
    db:()=>connection.db,friend:async(actor,peer)=>{
    try{return (await friends.profile(actor,peer)).friendStatus==='friend'}catch(e){if(e.status===404||e.status===403)return false;throw e}
  },notify:(players,actor)=>push.publish(players,'dirty',actor)})
}
module.exports={createRouter,PLAYER,ADMIN}
