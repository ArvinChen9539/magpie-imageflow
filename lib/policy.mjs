export const presets = {
  code: {maxImages:6, maxMB:3, batchSize:3, width:1280, quality:80},
  design: {maxImages:16, maxMB:12, batchSize:8, width:2048, quality:90},
  ocr: {lossless:true},
  browser: {maxImages:3, maxMB:2, batchSize:2, width:1024, quality:75},
  compare: {bypass:true},
  low: {maxImages:2, maxMB:1, batchSize:1, width:768, quality:68},
  local: {bypass:true},
  custom: {maxImages:5, maxMB:2, batchSize:3, width:1280, quality:80}
}

export function clamp(value, min, max, fallback) {
  return Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback
}

export function policyFor(options, provider) {
  const candidates = [options.providerRules?.[provider], options.preset]
  const preset = candidates.find(value => typeof value === 'string' && Object.hasOwn(presets, value)) || 'code'
  const compress = options.compress === true && (preset !== 'design' || options.compressDesign === true)
  const policy = {...presets[preset], preset, compress}
  if (preset === 'custom') {
    for (const [key, min, max] of [['batchSize',1,100], ['maxImages',0,200], ['maxMB',0,64], ['width',256,4096], ['quality',40,95]]) {
      const value = clamp(options[key], min, max, policy[key])
      policy[key] = key === 'maxMB' ? value : Math.floor(value)
    }
  }
  return policy
}

export function plan(images, rule) {
  const actions = images.map(image => rule.compress && !rule.bypass && !image.originalOnly ? 'resize' : 'keep')
  if (rule.bypass || (!rule.maxImages && !rule.maxMB)) return actions
  const history = []
  let bytes = 0
  for (const [index,image] of images.entries()) {
    if (image.protected) continue
    history.push(index)
    bytes += image.bytes
  }
  const step = Math.min(rule.batchSize || 1, rule.maxImages || Infinity)
  let removed = 0
  while (removed < history.length && ((rule.maxImages && history.length - removed > rule.maxImages)
      || (rule.maxMB && bytes > rule.maxMB * 1048576))) {
    const boundary = Math.min(removed + step, history.length)
    while (removed < boundary) {
      const index = history[removed++]
      actions[index] = 'omit'
      bytes -= images[index].bytes
    }
  }
  return actions
}

export function simulate(images, policy, encoded = new Map(), measured = false) {
  const sizes = images.map((image, index) => encoded.get(index)?.data.length ?? image.bytes)
  const estimate = images.map(image => image.bytes < 65536 ? image.bytes : Math.round(image.bytes * 0.4))
  const result = {details:{}}
  function summarize(key, actions, lengths) {
    let output = 0
    let omitted = 0
    let omittedBytes = 0
    for (const [index, action] of actions.entries()) {
      if (action === 'omit') {
        omitted++
        omittedBytes += images[index].bytes
      } else {
        output += action === 'resize' ? lengths[index] : images[index].bytes
      }
    }
    result[key] = output
    result.details[key] = {omitted,omittedBytes}
  }
  const projected = measured || policy.lossless ? sizes : estimate
  summarize('last5', plan(images,{maxImages:5}), sizes)
  summarize('batch', plan(images,presets.code), sizes)
  summarize('compressed', plan(images,{compress:true}), estimate)
  summarize('custom', plan(images,policy), projected)
  return result
}
