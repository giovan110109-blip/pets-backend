const test=require('node:test')
const assert=require('node:assert/strict')
const {configureAuthority,getSessionUser,runInAuthorityScope}=require('../src/services/petAccountService')
test('only allowlisted reads can reuse sessions; 429 retains its retry delay',async()=>{
  const seen=[]
  let status=200
  configureAuthority({PETS_AUTHORITY_ORIGIN:'http://127.0.0.1:19001'},async(_url,req)=>{
    seen.push(req.headers['X-Pets-Session-Read'])
    return Response.json({success:true,data:{account:{id:'a'.repeat(24),username:'fixture'}}},{status,headers:{'Retry-After':'7'}})
  })
  const token='Bearer pets_'+'b'.repeat(64)
  for(const [method,path] of [['GET','/api/pets/social'],['GET','/api/pets/chat/poll'],['POST','/api/pets/social/visit'],
    ['GET','/api/pets/friends'],['GET','/api/pets/friends/profile'],['GET','/api/pets/friends/extra'],
    ['POST','/api/pets/chat/ack'],['POST','/api/pets/presence'],['GET','/api/pets/assets']]){
    await runInAuthorityScope({method,path},()=>getSessionUser(token))
  }
  await getSessionUser(token)
  assert.deepEqual(seen,['1','1',undefined,'1','1',undefined,undefined,undefined,undefined,undefined])
  status=429
  await assert.rejects(runInAuthorityScope({method:'GET',path:'/api/pets/social'},()=>getSessionUser(token)),
    {status:429,message:'账号校验请求过于频繁，请稍后重试',details:{code:'PET_SESSION_RATE_LIMIT',retryAfterSeconds:7}})
})
