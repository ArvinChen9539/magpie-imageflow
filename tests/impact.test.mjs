import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync,readFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Store} from '../lib/store.mjs'
import {processImages} from '../lib/engine.mjs'
import {plan,policyFor} from '../lib/policy.mjs'
import {promptUsage,finish,prefix,track} from '../lib/impact.mjs'

test('batch cuts stay fixed until the next threshold, even with protected images',()=>{
  const rule=policyFor({preset:'custom',maxImages:20,maxMB:0,batchSize:10})
  for(const [count,drop] of [[20,0],[21,10],[22,10],[30,10],[31,20]]) {
    const items=[{protected:true},...Array.from({length:count},()=>({bytes:20})),{protected:true}]
    assert.deepEqual(plan(items,rule),['keep',...Array(drop).fill('omit'),...Array(count-drop+1).fill('keep')])
  }
  const items=Array.from({length:5},()=>({bytes:400000}))
  assert.deepEqual(plan(items,{maxMB:1,batchSize:2}),['omit','omit','omit','omit','keep'])
  assert.deepEqual(plan(items,{maxMB:0,maxImages:0,batchSize:2}),Array(5).fill('keep'))
})

test('cache accounting normalizes inclusive and exclusive totals, missing is not zero',()=>{
  assert.deepEqual(promptUsage({usage:{input_tokens:100,input_tokens_details:{cached_tokens:60}}}),{total:100,read:60,write:0})
  assert.deepEqual(promptUsage({usage:{prompt_tokens:100,prompt_tokens_details:{cached_tokens:0}}}),{total:100,read:0,write:0})
  assert.deepEqual(promptUsage({usage:{input_tokens:30,cache_read_input_tokens:60,cache_creation_input_tokens:10}}),{total:100,read:60,write:10})
  assert.deepEqual(promptUsage({usageMetadata:{promptTokenCount:100,cachedContentTokenCount:10}}),{total:100,read:10,write:0})
  assert.deepEqual(promptUsage({usage:{prompt_tokens:80,prompt_cache_hit_tokens:12}}),{total:80,read:12,write:0})
  for (const usage of [{},{input_tokens:20},{input_tokens:20,input_tokens_details:{cached_tokens:21}},{prompt_tokens:10,prompt_tokens_details:{cached_tokens:-1}},{magpie_cache_unknown:true,input_tokens:20,cache_read_input_tokens:10}]) assert.equal(promptUsage({usage}),undefined)
})

function fixture(context) {
  const root=mkdtempSync(join(tmpdir(),'imageflow-impact-'))
  const store=new Store(join(root,'data'),root)
  context.after(()=>{store.close();rmSync(root,{recursive:true})})
  async function begin(count,session='private-session',override={}) {
    const ctx={origin:'local',protocol:'responses',model:'test/model',agent:'codex',session,state:{},success:true,options:{mode:'enforce',preset:'custom',maxImages:2,maxMB:0,batchSize:2,...override}}
    const input=[{role:'user',content:'first'},...Array.from({length:count},(_,index)=>({role:'user',content:[{type:'input_image',image_url:'data:image/png;base64,'+Buffer.from('secret-'+index).toString('base64')}]}))]
    await processImages({input},ctx,store)
    return ctx
  }
  function end(ctx,read){finish(store,ctx,{model:'test',usage:{input_tokens:10000,input_tokens_details:{cached_tokens:read}}})}
  function list(){store.snapshot();return JSON.parse(readFileSync(join(root,'metrics.js'),'utf8').split(' = ')[1].trim().slice(0,-1)).events.reverse()}
  return {store,begin,end,list}
}

test('matched reply detects a batch change and never writes identifiers or image data',async context=>{
  const {begin,end,list}=fixture(context)
  end(await begin(3),9600)
  end(await begin(4),100)
  end(await begin(5),9800)
  end(await begin(5,'private-session',{batchSize:1}),9900)
  const logs=list()
  assert.deepEqual(logs.map(row=>row.omitted),[0,2,2,2])
  assert.equal(logs[1].prompt.changed,true)
  assert.equal(logs[1].prompt.drop,true)
  assert.equal(logs[2].prompt.changed,false)
  assert.equal(logs[3].prompt.policyChanged,true)
  assert.equal(logs[3].prompt.beforeRead,9800)
  assert.doesNotMatch(JSON.stringify(logs),/private-session|secret-|fingerprint|base64|session/i)
})

test('out-of-order replies, failures, missing usage and clear cannot misattribute tokens',async context=>{
  const {begin,end,list,store}=fixture(context)
  const first=await begin(2), second=await begin(2)
  end(second,9000);end(first,100);end(first,45)
  const failed=await begin(2);failed.success=false;end(failed,700)
  finish(store,await begin(2),{usage:{input_tokens:42}})
  end(await begin(2,'other'),120)
  assert.deepEqual(list().map(row=>row.prompt?.read),[100,9000,undefined,undefined,120])
  assert.equal(list()[4].prompt.beforeRead,undefined)
  const late=await begin(3)
  store.prepare({clearBefore:Date.now()},Date.now())
  end(late,2)
  assert.equal(list().length,0)
})

test('changed encoded bytes count, new or replaced source images do not look like rewrites',context=>{
  const {store,end,list}=fixture(context)
  function sample(raw,output,quality){
    const ctx={session:'private',state:{},success:true}
    const event={ts:Date.now(),count:1}
    const pending=prefix(store,ctx,event,[{data:raw,mime:'image/png'}],{quality},'enforce')
    track(store,ctx,event,pending,['r'],new Map([[0,{data:output,mime:'image/webp'}]]))
    end(ctx,9900)
  }
  sample('aaa','def',80)
  sample('aaa','abc',60)
  sample('bbb','abc',60)
  const events=list()
  assert.equal(events[1].prompt.changed,true)
  assert.equal(events[1].prompt.policyChanged,true)
  assert.equal(events[2].prompt.beforeRead,undefined)
})
