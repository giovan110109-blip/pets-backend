const test = require('node:test')
const assert = require('node:assert/strict')
const sharp = require('sharp')
const { validateVisitArt } = require('../src/services/petVisitArt')

const src = bytes => 'data:image/webp;base64,' + bytes.toString('base64')
test('visit art accepts only a bounded static WebP with twelve nonempty transparent tiles', async () => {
  const width = 768, height = 624
  const raw = Buffer.alloc(width*height*4)
  for(let row=0;row<3;row++)for(let col=0;col<4;col++)for(let y=25;y<175;y++)for(let x=30;x<145;x++){
    const i=((row*208+y)*width+col*192+x)*4
    raw[i]=100+col*10; raw[i+1]=110+row*10; raw[i+3]=255
  }
  const encode = () => sharp(raw,{raw:{width,height,channels:4}}).webp({lossless:true}).toBuffer()
  const original = await encode()
  const purified = Buffer.from(await validateVisitArt(src(original)),'base64')
  assert.notDeepEqual(purified, original)
  const metadata=await sharp(purified).metadata()
  assert.deepEqual([metadata.width,metadata.height,metadata.hasAlpha],[768,624,true])
  for(let y=0;y<208;y++)raw.fill(0,y*width*4,y*width*4+192*4)
  const blankCell = await encode()
  await assert.rejects(validateVisitArt(src(blankCell)), error=>error.status===400)
  await assert.rejects(validateVisitArt(src(await sharp(original).resize(192,208).webp().toBuffer())), error=>error.status===400)
  await assert.rejects(validateVisitArt(src(await sharp(original).png().toBuffer())), error=>error.status===400)
  await assert.rejects(validateVisitArt('data:image/webp;base64,'+'a'.repeat(240_004)), error=>error.status===400)
})
