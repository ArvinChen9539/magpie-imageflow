import {test} from 'node:test'
import assert from 'node:assert/strict'
import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {execFileSync} from 'node:child_process'
import {processImages} from '../lib/engine.mjs'
import {Store} from '../lib/store.mjs'
import {policyFor} from '../lib/policy.mjs'

function harness(context) {
  const root = mkdtempSync(join(tmpdir(),'visionflow-'))
  const store = new Store(join(root,'.cache','magpie-visionflow'),root)
  context.after(() => {
    store.close()
    rmSync(root,{recursive:true})
  })
  const events = () => {
    store.snapshot()
    return JSON.parse(readFileSync(join(root,'metrics.js'),'utf8').split(' = ')[1].trim().slice(0,-1)).events
  }
  const run = (body,options={},extra={}) => processImages(structuredClone(body),{options,model:'example/chat',protocol:'responses',origin:'local',agent:'codex',session:'private-id',...extra},store)
  return {store,root,events,run}
}

const data = value => Buffer.from(value.repeat(1000)).toString('base64')
const picture = input => ({type:'input_image',image_url:'data:image/png;base64,'+input})
const message = (...photos) => ({role:'user',content:[{type:'input_text',text:'confidential'},...photos.map(picture)]})
const request = {model:'example/chat',stream:true,input:[message(data('root')),message(data('a')),message(data('b')),message(data('b')),message(data('current'))]}
const active = {mode:'enforce',preset:'custom',maxImages:1}

test('observe counts every occurrence without retaining identifiers or payloads',async context=>{
  const {store,events,run,root} = harness(context)
  const legacy = {cache:true,previewOriginals:true,pins:['secret'],sessionRules:{'private-id':'low'}}
  assert.equal(await run(request,legacy),undefined)
  assert.equal(await run(request,legacy),undefined)
  const [second,first] = events()
  assert.equal(first.size,14000)
  assert.equal(second.size,first.size)
  assert.equal(second.count,5)
  assert.deepEqual(first.sources,{user:{count:5,input:first.input}})
  assert.equal(first.input,first.output)
  assert.equal(first.omittedBytes,0)
  assert.equal(first.omitted,0)
  assert.equal(first.sim.details.custom.omitted,0)
  assert.equal(first.sim.details.custom.omittedBytes,0)
  assert.equal(first.sim.custom,first.input)
  assert.equal(first.provider,'example')
  assert.equal(first.count,5)
  assert.equal(existsSync(join(root,'originals')),false)
  const stored = store.statement('SELECT event FROM events').all()
  for (const text of [JSON.stringify(stored),readFileSync(join(root,'metrics.js'),'utf8')]) {
    assert.doesNotMatch(text,/private-id|confidential|data:image|YWFhYWFh|session|images|duplicates|originals|cache|secret/)
  }
})

test('enforce protects root and current turn and honors provider rules',async context=>{
  const {events,run} = harness(context)
  const result=await run(request,active)
  assert.deepEqual(result.input[0],request.input[0])
  assert.deepEqual(result.input.at(-1),request.input.at(-1))
  assert.deepEqual(result.input[3],request.input[3])
  assert.equal(result.input[1].content[1].type,'input_text')
  const event = events()[0]
  assert.equal(event.omitted,2)
  assert.equal(event.count-event.omitted,3)
  assert.equal(event.omittedBytes,event.input-event.output)
  assert.equal(event.sim.details.custom.omittedBytes,event.omittedBytes)
  assert.equal(event.input-event.output,data('a').length*2)
  assert.equal(result.input[1].content[1].text,'[Historical image omitted by ImageFlow. Not a new attachment.]')
  assert.equal(await run(request,{...active,providerRules:{example:'local'}}),undefined)
})

test('byte budget applies only to unprotected history, compact and explicit comparison stay intact',async context=>{
  const {run,events} = harness(context)
  const result=await run(request,{...active,maxMB:0.0001})
  assert.equal(result.input[3].content[1].type,'input_text')
  assert.deepEqual(result.input.at(-1),request.input.at(-1))
  assert.equal(await run(request,active,{path:'/v1/responses/compact'}),undefined)
  assert.equal(events()[0].status,'compact')
  const compare=structuredClone(request)
  compare.input.at(-1).content[0].text='请对比两张截图'
  assert.equal(await run(compare,active),undefined)
})

test('untrusted origins, aborts, external images and text generate no events',async context=>{
  const {run,events}=harness(context)
  for (const origin of ['remote','gateway-key','','other']) assert.equal(await run(request,active,{origin}),undefined)
  await run(request,active,{signal:AbortSignal.abort()})
  await run({input:[message(),{role:'user',content:[{type:'input_image',image_url:'https://example.invalid/'}]}]},active)
  assert.deepEqual(events(),[])
})

test('Pillow measures and optimizes without storing either image',async context=>{
  const {events,run,root}=harness(context)
  const pixels = execFileSync(process.platform === 'win32'?'python':'python3',['-I','-c',"from PIL import Image;import sys;Image.new('RGB',(700,300),'red').save(sys.stdout.buffer,'PNG',compress_level=0)"]).toString('base64')
  const photo={input:[message(),message(pixels),message()]}
  const options={mode:'enforce',preset:'low',compress:true}
  assert.equal(await run(photo,{mode:'enforce',preset:'low',keepTurns:0,previewTurns:0}),undefined)
  assert.equal(await run(photo,{preset:'low',measure:true,compress:true}),undefined)
  const trial = events()[0]
  assert.equal(trial.output,trial.input)
  const result=await run(photo,options)
  assert.equal(events()[0].output,trial.sim.custom)
  assert.match(result.input[1].content[1].image_url,/^data:image\/webp/)
  assert.ok(events()[0].output < 20000)
  assert.equal(events()[0].omittedBytes,0)
  assert.equal(events()[0].resized,1)
  const current=await run({input:[message(),message(pixels)]},options)
  assert.deepEqual(current.input[1],result.input[1])
  const rootImage=await run({input:[message(pixels)]},options)
  assert.deepEqual(rootImage.input[0],result.input[1])
  const mixed = {input:[message(),message(data('old')),message(pixels),message()]}
  const changed = await run(mixed,{...options,preset:'custom',maxImages:1})
  const event = events()[0]
  const kept = changed.input[2].content[1].image_url.split(',')[1]
  assert.equal(event.count,2)
  assert.equal(event.omitted,1)
  assert.equal(event.resized,1)
  assert.equal(event.omittedBytes,data('old').length)
  assert.equal(event.input-event.output-event.omittedBytes,pixels.length-kept.length)
  assert.deepEqual(event.sim.details.custom,{omitted:1,omittedBytes:event.omittedBytes})
  assert.equal(event.sim.custom,kept.length)
  assert.equal(existsSync(join(root,'originals')),false)
  assert.doesNotMatch(JSON.stringify(events()),/image_url|base64|payload|images/)
  await run({input:[]},{clearBefore:Date.now()})
  assert.equal(events().length,0)
})

test('migration keeps totals and removes old identities, cached payloads and generated previews',context=>{
  const {store,root,events}=harness(context)
  store.db.exec("CREATE TABLE cache (payload BLOB); INSERT INTO cache VALUES (x'0102'); CREATE TABLE seen (id TEXT); INSERT INTO info VALUES ('salt','secret')")
  const ts = Date.now()
  const legacy = {ts,session:'secret',input:24,output:12,count:2,images:[{source:'user',bytes:12,id:'secret'},{source:'tool',bytes:12,id:'secret'}]}
  store.statement('INSERT INTO events(ts,event) VALUES (?,?)').run(ts,JSON.stringify(legacy))
  const folder = join(root,'originals')
  mkdirSync(folder)
  const preview = join(folder,'0123456789abcdef.png')
  writeFileSync(preview,'fixture')
  writeFileSync(join(folder,'unrelated.png'),'unrelated')
  const upgraded = new Store(join(root,'.cache','magpie-visionflow'),root)
  upgraded.close()
  assert.equal(existsSync(preview),false)
  assert.ok(existsSync(join(folder,'unrelated.png')))
  assert.deepEqual(store.statement("SELECT name FROM sqlite_master WHERE name IN ('cache','seen')").all(),[])
  assert.deepEqual(store.statement("SELECT name FROM info WHERE name='salt'").all(),[])
  assert.deepEqual(events(),[{ts,input:24,output:12,count:2,size:18,estimated:true,sources:{user:{count:1,input:12},tool:{count:1,input:12}}}])
})

test('counts padded and unpadded Base64 independently of transport size',async context=>{
  const {events,run}=harness(context)
  await run({input:[message('YQ==','YWI=','YQ','YWI','YWJj')]})
  const [event] = events()
  assert.equal(event.input,17)
  assert.equal(event.size,9)
  assert.equal(event.count,5)
})

test('compression stays off for coding unless enabled and design needs a separate opt-in',async context=>{
  const {events,run}=harness(context)
  const photo=message(data('abc'.repeat(24)))
  const history={input:[message(),...Array(17).fill(photo),message()]}
  for (const preset of ['code','design','custom','browser','low','ocr']) {
    assert.equal(policyFor({preset,compress:false,compressDesign:true}).compress,false)
  }
  const options={mode:'enforce',preset:'code'}
  await run(history,options)
  const [event]=events()
  assert.equal(event.omitted,12)
  assert.equal(event.resized,0)
  assert.equal(event.input-event.output,event.omittedBytes)
  assert.ok(event.sim.compressed<event.input)
  assert.equal(event.sim.custom,event.output)
  const mixed={...options,compress:true,providerRules:{example:'design'}}
  assert.equal(policyFor(mixed,'other').compress,true)
  assert.equal(policyFor(mixed,'example').compress,false)
  assert.equal(policyFor({...mixed,preset:'design'},'other').compress,false)
  assert.equal(policyFor({...mixed,compressDesign:true},'example').compress,true)
  await run(history,mixed)
  assert.equal(events()[0].omitted,8)
  assert.equal(events()[0].status,'ok')
})

test('unknown and unbounded settings cannot escape the preset limits',()=>{
  assert.equal(policyFor({preset:'constructor'}).preset,'code')
  assert.equal(policyFor({preset:'custom',width:1}).width,256)
  assert.equal(policyFor({preset:'custom',maxImages:10000}).maxImages,200)
})
