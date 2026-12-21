'use strict'
const { promisify } = require('node:util')
const { posix } = require('node:path')
const { createHash } = require('node:crypto')
const zip = require('yauzl')
const crc32=require('yauzl/crc32')
const {rule}=require('./rules')
const { HttpError } = require('../../utils/response')
const LIMIT = 20 * 1024 ** 2
const MAX_TOTAL = 60 * 1024 ** 2
const MAX_ENTRY = 8 * 1024 ** 2
const PREVIEW_LIMITS = Object.freeze({maxZipBytes:LIMIT,maxDecodedBytes:15*1024**2,maxFiles:250})
const CONTENT = Object.freeze({ '.html':'text/html', '.js':'text/javascript', '.css':'text/css', '.json':'application/json',
  '.webp':'image/webp', '.png':'image/png', '.jpg':'image/jpeg', '.jpeg':'image/jpeg', '.ogg':'audio/ogg', '.mp3':'audio/mpeg', '.wav':'audio/wav' })
const bad = (message) => { throw new HttpError(message, 400) }
const idOK = s => typeof s === 'string' && /^[a-z][a-z0-9-]{0,47}$/.test(s) && !['gomoku','draw','you-draw','draw-guess','guess','draw-game','constructor','prototype','to-string'].includes(s)
const versionOK = s => typeof s === 'string' && /^(0|[1-9]\d{0,4})\.(0|[1-9]\d{0,4})\.(0|[1-9]\d{0,4})$/.test(s)
const safePath = s => typeof s === 'string' && s.length<=220 && s.split('/').every(v =>
  /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,79}$/.test(v) && !v.endsWith('.') && v.toLowerCase()!=='node_modules')
const exact = (o,keys) => o && typeof o==='object' && !Array.isArray(o) && Object.keys(o).length===keys.length && keys.every(k=>Object.hasOwn(o,k))
const int=(v,min,max)=>Number.isInteger(v)&&v>=min&&v<=max
function manifest(m) {
  if (!exact(m,['schemaVersion','hostApi','id','version','name','description','entry','cover','players','mode','rules']) ||
      m.schemaVersion!==1 || m.hostApi!==1 || !idOK(m.id) || !versionOK(m.version) ||
      typeof m.name!=='string' || !m.name.trim() || m.name.length>60 || typeof m.description!=='string' || m.description.length>300 ||
      !safePath(m.entry) || !m.entry.endsWith('.html') || !safePath(m.cover) || !/\.(?:png|webp|jpe?g)$/.test(m.cover) ||
      !exact(m.players,['min','max']) || m.players.min!==2 || m.players.max!==2 ||
      !exact(m.rules,['template','config'])) bad('manifest.json：游戏清单、版本、资源或规则模板无效')
  const adapter=rule(m.rules.template)
  if(!adapter.modes.includes(m.mode)||!adapter.validate(m.rules.config))bad('manifest.json：玩法模式或规则参数无效')
  return m
}
async function readBytes(stream,max) {
  const chunks=[]; let size=0
  for await(const part of stream) {size+=part.length; if(size>max)throw new HttpError('文件超过大小限制',413); chunks.push(part)}
  return Buffer.concat(chunks,size)
}
async function parsePackage(bytes,{forBundle=false}={}) {
  if(!Buffer.isBuffer(bytes)||!bytes.length||bytes.length>LIMIT)throw new HttpError('ZIP 为空或过大',413)
  let z
  try {
    z=await promisify(zip.fromBuffer)(bytes,{lazyEntries:true,strictFileNames:true,validateEntrySizes:true})
    if(z.entryCount>500)bad('ZIP 条目过多')
    if(forBundle&&z.entryCount>PREVIEW_LIMITS.maxFiles)throw new HttpError('网页预览包最多 250 个条目',413)
    const files=new Map(),names=new Set(); let total=0
    await new Promise((resolve,reject)=>{
      z.on('error',reject); z.on('end',resolve); z.on('entry',ent=>{ (async()=>{
        const dir=ent.fileName.endsWith('/'), path=dir?ent.fileName.slice(0,-1):ent.fileName
        const mode=(ent.externalFileAttributes>>>16)&0o170000
        if(!safePath(path)||names.has(path.toLowerCase())|| (mode && mode!==(dir?0o040000:0o100000)) || ent.isEncrypted() ||
           ![0,8].includes(ent.compressionMethod))bad('ZIP 内路径、重复文件、文件类型或压缩格式无效')
        names.add(path.toLowerCase())
        if(!dir){
          if(!Object.hasOwn(CONTENT,posix.extname(path)) || ent.uncompressedSize>MAX_ENTRY ||
             (total+=ent.uncompressedSize)>MAX_TOTAL) bad('不支持的资源类型或资源过大：'+path)
          if(forBundle&&total>PREVIEW_LIMITS.maxDecodedBytes)throw new HttpError('网页预览包解压后最多 15 MiB',413)
          const stream=await promisify(z.openReadStream.bind(z))(ent)
          const data=await readBytes(stream,Math.min(MAX_ENTRY,ent.uncompressedSize))
          if(data.length!==ent.uncompressedSize || crc32(data)!==ent.crc32)bad('ZIP 条目大小不一致')
          files.set(path,data)
        } else if(ent.uncompressedSize)bad('非空目录条目')
        z.readEntry()
      })().catch(reject) });z.readEntry()
    })
    const raw=files.get('manifest.json'); if(!raw || raw.length>16*1024)bad('缺少根目录 manifest.json 或清单过大')
    const m=manifest(JSON.parse(raw.toString('utf8')))
    if(!files.get(m.entry)?.length || !files.get(m.cover)?.length)bad('缺少入口或封面')
    return {manifest:m,files,digest:createHash('sha256').update(bytes).digest('hex')}
  } catch(e){ if(e instanceof HttpError)throw e; bad('ZIP 或 manifest.json 无法解析') } finally{z?.close()}
}

// Published archives have already passed the complete import validation and are
// verified by digest before this call; bound and check the one requested entry again.
async function readEntry(bytes,name,size){
  if(!safePath(name)||!Object.hasOwn(CONTENT,posix.extname(name))||
     !Number.isSafeInteger(size)||size<0||size>MAX_ENTRY)throw Error('Invalid game asset metadata')
  const z=await promisify(zip.fromBuffer)(bytes,{lazyEntries:true,strictFileNames:true,validateEntrySizes:true})
  try{
    if(z.entryCount>500)throw Error('Invalid game archive entry count')
    return await new Promise((resolve,reject)=>{
      z.once('error',reject);z.once('end',()=>resolve(null))
      z.on('entry',ent=>{
        if(ent.fileName!==name){z.readEntry();return}
        ;(async()=>{
          if(ent.uncompressedSize!==size||ent.isEncrypted()||![0,8].includes(ent.compressionMethod))
            throw Error('Invalid game asset entry')
          const stream=await promisify(z.openReadStream.bind(z))(ent)
          const data=await readBytes(stream,size)
          if(data.length!==size||crc32(data)!==ent.crc32)throw Error('Invalid game asset integrity')
          resolve(data)
        })().catch(reject)
      });z.readEntry()
    })
  } finally {z.close()}
}

module.exports={LIMIT,PREVIEW_LIMITS,CONTENT,safePath,idOK,versionOK,parsePackage,readEntry,readBytes,manifest}
