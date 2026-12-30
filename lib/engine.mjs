import {inspect} from './protocol.mjs'
import {clamp, plan, policyFor, simulate} from './policy.mjs'
import {prefix, track} from './impact.mjs'
import {resizeBatch} from './codec.mjs'

const mib = 1048576
let processing = 0

function label(value, fallback) {
  return typeof value === 'string' && /^[\p{L}\p{N}_.@:+/-]{1,110}$/u.test(value) && !/(?:sk-|ghp_|github_pat_|https?:)/i.test(value) ? value : fallback
}

async function previews(items, choices, rule, ctx, started, event) {
  const encoded = new Map()
  const jobs = []
  const positions = []
  let total = 0
  for (let index = 0; index < items.length; index++) {
    if (choices[index] !== 'resize') continue
    const item = items[index]
    if (item.data.length < 4096) continue
    if (jobs.length >= 16 || total + item.data.length > 32 * mib || processing >= 2) {
      event.status = 'limited'
      continue
    }
    total += item.data.length
    positions.push(index)
    jobs.push({data:item.data, mime:item.mime, width:rule.width, quality:rule.quality, lossless:!!rule.lossless})
  }
  if (jobs.length) {
    const timeoutMs = clamp(ctx.options?.gatewayTimeoutMs,100,5000,5000) - (performance.now() - started) - 450
    processing++
    try {
      const results = await resizeBatch(jobs,{signal:ctx.signal,timeoutMs})
      for (const [position,value] of results.entries()) {
        if (!value) continue
        const index = positions[position]
        encoded.set(index,value)
      }
    } finally {
      processing--
    }
  }
  return encoded
}

function resetActions(event) {
  event.output = event.input
  event.omitted = 0
  event.omittedBytes = 0
  event.resized = 0
}

export async function processImages(body,ctx,store) {
  if (!['local','magpie-key'].includes(ctx.origin) || ctx.signal?.aborted) return
  const started = performance.now()
  const options = ctx.options || {}
  const now = Date.now()
  store.prepare(options,now)
  const {compact,images:items} = inspect(body,ctx)
  if (!items.length || items.length > 512) return
  const model = label(ctx.model || body.model,'未指定')
  const provider = model.includes('/') ? label(model.split('/')[0],'未指定') : '未指定'
  const agent = label(ctx.caller?.agent || ctx.agent,'unknown')
  const rule = policyFor(options,provider)
  const mode = options.mode === 'enforce' ? 'enforce' : 'observe'
  let input = 0
  let size = 0
  const sources = {}
  for (const item of items) {
    const bytes = item.data.length
    const source = sources[item.source] ??= {count:0,input:0}
    source.count++
    source.input += bytes
    input += bytes
    size += Buffer.byteLength(item.data,'base64')
    item.bytes = bytes
    item.protected ||= item.age <= 0
  }
  if (ctx.signal?.aborted) return
  const event = {ts:now,agent,provider,model,input,output:input,size,count:items.length,sources,
    omitted:0,omittedBytes:0,resized:0,status:compact ? 'compact' : rule.bypass ? 'bypass' : 'ok'}
  const pending = prefix(store,ctx,event,items,rule,mode)
  const applied = items.map(() => 'k')
  let encoded = new Map()
  if ((mode === 'enforce' || (rule.compress && options.measure === true)) && event.status === 'ok') {
    const choices = plan(items,rule)
    encoded = await previews(items,choices,rule,ctx,started,event)
    if (ctx.signal?.aborted || now <= store.clearAt) return
    event.measured = true
    if (mode === 'enforce') applyChanges(body,items,choices,encoded,event,applied)
  }
  event.sim = simulate(items,rule,encoded,event.measured)
  if (ctx.signal?.aborted) return
  track(store,ctx,event,pending,applied,encoded)
  ctx.report?.('ready')
  return event.omitted || event.resized ? body : undefined
}

function applyChanges(body,images,actions,encoded,event,applied) {
  for (const [index,action] of actions.entries()) {
    const image = images[index]
    if (action === 'omit') {
      image.omit('[Historical image omitted by ImageFlow. Not a new attachment.]')
      event.output -= image.bytes
      event.omittedBytes += image.bytes
      event.omitted++
      applied[index] = 'o'
    } else if (action === 'resize' && encoded.has(index)) {
      const value = encoded.get(index)
      image.replace(value.data,value.mime)
      event.output -= image.bytes - value.data.length
      event.resized++
      applied[index] = 'r'
    } else if (action === 'resize' && image.bytes >= 4096) {
      event.status = 'fallback'
    }
  }
  if ((event.omitted || event.resized) && Buffer.byteLength(JSON.stringify(body)) > 30 * mib) {
    resetActions(event)
    applied.fill('k')
    event.status = 'limited'
  }
}
