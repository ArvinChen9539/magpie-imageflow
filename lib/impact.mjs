import {createHash} from 'node:crypto'

const valid = value => Number.isSafeInteger(value) && value >= 0
const horizon = 5 * 60 * 1000

export function promptUsage(reply) {
  const usage = reply?.usage ?? reply?.usageMetadata
  if (!usage || typeof usage !== 'object' || usage.magpie_cache_unknown || reply.magpie_cache_unknown) return
  let total, read, write = 0
  if ('cache_read_input_tokens' in usage) {
    read = usage.cache_read_input_tokens
    write = usage.cache_creation_input_tokens ?? 0
    if (!valid(usage.input_tokens)) return
    total = usage.input_tokens + read + write
  } else if ('promptTokenCount' in usage) {
    total = usage.promptTokenCount
    read = usage.cachedContentTokenCount
  } else {
    total = usage.input_tokens ?? usage.prompt_tokens
    read = usage.input_tokens_details?.cached_tokens ?? usage.prompt_tokens_details?.cached_tokens ?? usage.prompt_cache_hit_tokens
  }
  if (valid(total) && total > 0 && valid(read) && valid(write) && read + write <= total) return {total,read,write}
}

function digest(text) {
  return createHash('sha256').update(text).digest('hex')
}

export function prefix(store, ctx, event, items, rule, mode) {
  for (const [key,entry] of store.recent) {
    if (event.ts-entry.ts > horizon) store.recent.delete(key)
  }
  if (!ctx.state || !ctx.session || event.status === 'compact') return
  const key = digest(JSON.stringify([event.agent,event.model,ctx.protocol,ctx.session,ctx.kind]))
  const last = store.recent.get(key)
  const hash = createHash('sha256')
  let previous
  for (const [index,item] of items.entries()) {
    hash.update(item.mime+':'+item.data.length+':').update(item.data)
    if (last && index+1 === last.count && last.ts <= event.ts && event.ts-last.ts <= horizon && hash.copy().digest('hex') === last.digest) previous = last
  }
  return {key,previous,digest:hash.digest('hex'),policy:JSON.stringify([mode,rule]),ts:event.ts,count:items.length}
}

export function track(store, ctx, event, pending, actions, encoded) {
  const id = store.record(event)
  if (!id || !ctx.state) return
  ctx.state.row = {id,ts:event.ts,generation:store.generation}
  if (!pending) return
  const {key,previous,...current} = pending
  const output = createHash('sha256')
  let priorOutput
  for (const [index,action] of actions.entries()) {
    output.update(action)
    if (action === 'r') {
      const image = encoded.get(index)
      output.update(image.mime+':'+image.data.length+':').update(image.data)
    }
    if (index+1 === previous?.count) priorOutput = output.copy().digest('hex')
  }
  current.output = output.digest('hex')
  current.id = id
  if (previous) {
    ctx.state.baseline = {
      changed:priorOutput !== previous.output,
      policyChanged:previous.policy !== current.policy,
      prior:previous.usage,
      model:previous.model
    }
  }
  ctx.state.key = key
  if (store.recent.get(key)?.ts > event.ts) return
  store.recent.delete(key)
  store.recent.set(key,current)
  if (store.recent.size > 128) store.recent.delete(store.recent.keys().next().value)
}

export function finish(store, ctx, reply) {
  const state = ctx.state
  const row = state?.row
  if (!row || !store || row.generation !== store.generation) return
  delete state.row
  if (!ctx.success || ctx.signal?.aborted) return
  const usage = promptUsage(reply)
  if (!usage) return
  const model = typeof reply.model === 'string' ? digest(reply.model) : ''
  const baseline = state.baseline
  const prompt = {...usage}
  if (baseline?.prior && baseline.model === model) {
    const {total,read} = baseline.prior
    prompt.beforeTotal = total
    prompt.beforeRead = read
    prompt.changed = baseline.changed
    prompt.policyChanged = baseline.policyChanged
    prompt.drop = baseline.changed && total >= 1024 && read / total >= 0.8 && usage.total >= total * 0.8 && usage.read < read * 0.5 && usage.read / usage.total < 0.5
  }
  if (!store.attach(row,prompt)) return
  const latest = store.recent.get(state.key)
  if (latest?.id === row.id) {
    latest.usage = usage
    latest.model = model
  }
}
