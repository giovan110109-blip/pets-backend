const {HttpError}=require('../utils/response')
const id=/^[a-f0-9]{24}$/i
const RECALL_MS=2*60_000
const validId=(v)=>typeof v==='string'&&id.test(v)
function mapDetails(row){
  if(row.recalledAt)return {text:'消息已撤回',recalledAt:row.recalledAt}
  return row.replyTo?{replyTo:String(row.replyTo)}:{}
}
function searchTerm(value){
  const str=typeof value==='string'?value.trim():''
  if(!str||[...str].length>40||/[\u0000-\u001f\u007f]/.test(str))throw new HttpError('请输入 1–40 个字符搜索消息',400)
  return str.toLocaleLowerCase()
}
function searchRows(rows,q){
  return rows.filter(row=>!row.recalledAt&&!row.social&&row.kind!=='reminder'&&typeof row.text==='string'&&row.text.toLocaleLowerCase().includes(q)).slice(0,40)
}
async function recall(model,filter,now=new Date()){
  // Do not retain recalled message bodies in this collection, cache, or quoted copies.
  const match={...filter,recalledAt:null,createdAt:{$gte:new Date(+now-RECALL_MS),$lte:now}}
  const changed=await model.findOneAndUpdate(match,{$set:{recalledAt:now,text:'消息已撤回'},$unset:{replyTo:1,mentionAll:1,mentionIds:1}},{new:true}).lean()
  if(changed)return {row:changed,changed:true}
  const prior=await model.findOne({...filter,recalledAt:{$ne:null}}).lean()
  if(!prior)throw new HttpError('只能撤回 2 分钟内自己发送的文字消息',409)
  return {row:prior,changed:false}
}
module.exports={validId,mapDetails,searchTerm,searchRows,recall}
