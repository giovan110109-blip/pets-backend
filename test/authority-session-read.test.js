const test=require('node:test')
const assert=require('node:assert/strict')
const {configureAuthority,getSessionUser,runInAuthorityScope}=require('../src/services/petAccountService')
test('only read-only chat and social endpoints can request session reuse; 429 remains 429',async()=>{
  const seen=[]
  let status=200
  configureAuthority({PETS_AUTHORITY_ORIGIN:'http://127.0.0.1:19001'},async(_url,req)=>{
    seen.push(req.headers['X-Pets-Session-Read'])
    return Response.json({success:true,data:{account:{id:'a'.repeat(24),username:'fixture'}}},{status})
  })
  const token='Bearer pets_'+'b'.repeat(64)
  for(const [method,path] of [['GET','/api/pets/social'],['GET','/api/pets/chat/poll'],['POST','/api/pets/social/visit'],
    ['GET','/api/pets/friends'],['POST','/api/pets/chat/ack']]){
    await runInAuthorityScope({method,path},()=>getSessionUser(token))
  }
  await getSessionUser(token)
  assert.deepEqual(seen,['1','1',undefined,undefined,undefined,undefined])
  status=429
  await assert.rejects(runInAuthorityScope({method:'GET',path:'/api/pets/social'},()=>getSessionUser(token)),
    {status:429,message:'账号校验请求过于频繁，请稍后重试'})
})
