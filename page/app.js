(() => {

  'use strict'

  const byId = id => document.getElementById(id)
  const form = byId('options')
  const controls = form.elements
  const presets = ['code', 'design', 'ocr', 'browser', 'compare', 'low', 'local', 'custom']
  const dimensions = ['agent', 'provider', 'model']
  const sources = ['user', 'tool', 'assistant']
  let language
  let labels
  const localized = keys => keys.map(key => [key, labels[key]])
  const message = (key, ...values) => labels[key].replace(/\{(\d+)\}/g, (_, index) => values[index])
  const displayName = value => value === '未指定' ? labels.unspecified : value
  const fields = {
    batchSize: [1, 100], maxImages: [0, 200], maxMB: [0, 64], width: [256, 4096], quality: [40, 95]
  }
  const defaults = {
    gatewayTimeoutMs: 5000, mode: 'observe', preset: 'code', batchSize: 3, maxImages: 5, maxMB: 2,
    width: 1280, quality: 80, compress: false, compressDesign: false, measure: false, providerRules: {}, clearBefore: 0
  }
  const paths = {
    overview: 'M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z',
    impact: 'M3 12h5l3-8 4 16 3-8h3',
    simulation: 'M3 20h18 M5 16V9 M12 16V4 M19 16v-5',
    settings: 'M3 6h4m4 0h10M3 12h11m4 0h3M3 18h4m4 0h10 M7 4h4v4H7z M14 10h4v4h-4z M7 16h4v4H7z',
    refresh: 'M20 11a8 8 0 1 0-2 6 M20 4v7h-7',
    input: 'M12 3v12m-5-5 5 5 5-5 M4 15v5h16v-5',
    output: 'M12 15V3m-5 5 5-5 5 5 M4 15v5h16v-5',
    size: 'M3 7l9-4 9 4-9 4z M3 7v10l9 4 9-4V7 M12 11v10',
    images: 'M3 4h18v16H3z M3 17l6-6 5 5 3-3 4 4 M15 8h1v1h-1z'
  }
  const icon = name => `<svg aria-hidden="true" class="icon" viewBox="0 0 24 24"><path d="${paths[name]}"/></svg>`
  const escaped = value => String(value ?? '').replace(/[&<>"']/g, character => `&#${character.charCodeAt(0)};`)
  const number = value => Number.isFinite(value) && value >= 0 ? value : 0
  const format = value => value.toLocaleString(language, { maximumFractionDigits: 1 })
  const percent = (value, total) => total ? `${format(value / total * 100)}%` : '—'
  const sum = (rows, key) => rows.reduce((total, row) => total + number(row[key]), 0)
  const time = timestamp => new Date(timestamp).toLocaleString(language, { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })
  const empty = message => `<div class="empty">${icon('images')}<span>${message}</span></div>`
  const options = (entries, selected) => entries.map(([value, title]) => `<option value="${escaped(value)}" ${value === selected ? 'selected' : ''}>${escaped(title)}</option>`).join('')
  function bytes(value) {
    const unit = Math.min(4, Math.floor(Math.log2(Math.max(1, Math.abs(value))) / 10))
    return `${format(value / 1024 ** unit)} ${['B', 'KB', 'MB', 'GB', 'TB'][unit]}`
  }

  function snapshot(data) {
    if (data?.version !== 2 || !Array.isArray(data.events)) return null
    const events = data.events.slice(0, 2000).filter(event => number(event?.ts) && number(event.count)).map(event => ({
      ...event,
      provider: event.provider || '未指定', agent: event.agent || '未指定', model: event.model || '未指定'
    }))
    return { ...data, events }
  }

  let data = snapshot(window.VF_DATA)
  let bridge = null
  let saved = { ...defaults }
  let view = 'overview'
  let days = 7
  let detailedOnly = false
  let dimension = 'agent'
  let filters = {}
  let rows = []
  let period = []
  let rankPage = 0
  let rules = []
  let changed = false
  let writing = false
  let nextWrite = 0
  let toastTimer
  const canWrite = () => Boolean(bridge && !writing)

  function notify(message) {
    clearTimeout(toastTimer)
    byId('toast').textContent = message
    byId('toast').hidden = false
    toastTimer = setTimeout(() => { byId('toast').hidden = true }, 4200)
  }

  function getPeriod() {
    const now = new Date()
    const start = new Date(now)
    start.setHours(0, 0, 0, 0)
    start.setDate(start.getDate() - days + 1)
    const length = days === 1 ? 24 : days
    period = Array.from({ length }, (_, index) => {
      const date = new Date(start)
      if (days === 1) date.setHours(index)
      else date.setDate(start.getDate() + index)
      return { start: date.getTime(), title: days === 1 ? `${index}:00` : `${date.getMonth() + 1}/${date.getDate()}`, input: 0, output: 0, count: 0, omitted: 0, size: 0, requests: 0 }
    })
    return (data?.events || []).filter(event => event.ts >= start && event.ts <= now)
  }

  function updateFilters(events) {
    byId('filters').innerHTML = localized(dimensions).map(([key, title]) => {
      const values = Array.from(new Set(events.map(event => event[key]))).sort().map(value => [value, displayName(value)])
      if (!values.some(([value]) => value === filters[key])) delete filters[key]
      return `<select aria-label="${title}" data-filter="${key}" class="${filters[key] ? 'active' : ''}">${options([['', labels[{ agent: 'allAgent', provider: 'allProvider', model: 'allModel' }[key]]], ...values], filters[key])}</select>`
    }).join('')
    rows = events.filter(event => Object.entries(filters).every(([key, value]) => event[key] === value))
    byId('reset').hidden = !Object.keys(filters).length
    byId('sample').textContent = message('sample', format(rows.length))
    for (const event of rows) {
      const bucket = period.findLast(item => item.start <= event.ts)
      if (!bucket) continue
      for (const key of ['input', 'output', 'count', 'omitted', 'size']) bucket[key] += number(event[key])
      bucket.requests++
    }
  }

  function linePoints(values, width, height, maximum, left = 0, top = 0, minimum = 0) {
    return values.map((value, index) => `${left + index * width / (values.length - 1)},${top + height * (maximum - value) / (maximum - minimum || 1)}`).join(' ')
  }

  function card(title, key, value, detail) {
    const values = period.map(bucket => bucket[key])
    const points = linePoints(values, 90, 26, Math.max(...values, 1), 0, 3, Math.min(...values, 0))
    return `<article class="kpi ${key}"><div class="row"><span class="glyph">${icon(key === 'count' ? 'images' : key)}</span>${title}</div>
      <strong>${value}</strong><div class="muted">${detail}</div>
      <svg class="spark" viewBox="0 0 90 32" aria-hidden="true"><polygon points="0,32 ${points} 90,32" fill="currentColor" opacity=".09"/><polyline points="${points}"/></svg></article>`
  }

  function trend() {
    const width = Math.max(240, byId('plot').clientWidth || 620)
    const span = width - 72
    const maximum = Math.max(...period.map(bucket => Math.max(bucket.input, bucket.output)), 4)
    const grid = Array.from({ length: 5 }, (_, index) => {
      const position = 16 + index * 44
      return `<text x="0" y="${position + 4}">${bytes(maximum * (4 - index) / 4)}</text><line x1="56" x2="${width - 16}" y1="${position}" y2="${position}"/>`
    }).join('')
    const step = span / (period.length - 1)
    const stride = Math.ceil(48 / step)
    const axis = period.map((bucket, index) => {
      const position = 56 + step * index
      const description = message('point', bucket.title, bytes(bucket.input), bytes(bucket.output), format(bucket.count), format(bucket.count - bucket.omitted), format(bucket.requests))
      const show = index === period.length - 1 || (index % stride === 0 && index <= period.length - 1 - stride)
      return `<g data-point="${index}" tabindex="0" aria-label="${description}"><rect x="${position - step / 2}" y="8" width="${step}" height="190" fill="transparent"/>
        <path d="M${position} 12V192"/>${show ? `<text x="${position}" y="215" text-anchor="middle">${bucket.title}</text>` : ''}</g>`
    }).join('')
    const lines = ['input', 'output'].map(key => {
      const points = linePoints(period.map(bucket => bucket[key]), span, 176, maximum, 56, 16)
      return `<g class="${key}"><polygon points="56,192 ${points} ${width - 16},192" fill="currentColor" opacity=".055"/><polyline points="${points}"/></g>`
    }).join('')
    byId('plot').innerHTML = `<svg width="100%" height="224" aria-label="${labels.chart}">${grid}${lines}${axis}</svg>`
  }

  function groups(key) {
    const map = new Map()
    for (const event of rows) {
      const name = event[key]
      if (!map.has(name)) map.set(name, { name, input: 0, output: 0, count: 0, omitted: 0, requests: 0 })
      const group = map.get(name)
      group.requests++
      for (const field of ['input', 'output', 'count', 'omitted']) group[field] += number(event[field])
    }
    return Array.from(map.values())
  }

  function distribution() {
    const counts = sources.map(key => ({ key, count: 0, input: 0 }))
    for (const event of rows) {
      for (const source of counts) {
        const totals = event.sources?.[source.key]
        source.count += number(totals?.count)
        source.input += number(totals?.input)
      }
    }
    const total = sum(counts, 'count')
    let offset = 0
    const arcs = counts.map(({ key, count }) => {
      const length = count * 100 / (total || 1)
      const arc = `<circle class="${key}" cx="68" cy="68" r="57" pathLength="100" stroke-dasharray="${Math.max(0, length - 0.6)} 100" stroke-dashoffset="${-offset}"/>`
      offset += length
      return arc
    }).join('')
    return `<article><h2>${labels.source}</h2><div class="ring"><svg viewBox="0 0 136 136" aria-hidden="true"><circle cx="68" cy="68" r="57"/>${arcs}</svg><div><strong>${format(total)}</strong>${labels.totalImages}</div></div>
      ${counts.map(item => `<div class="sourceRow" title="${message('imageCount', format(item.count))}"><span class="dot ${item.key}">${labels[item.key]}</span><span>${bytes(item.input)}</span><b>${percent(item.count, total)}</b></div>`).join('')}</article>`
  }

  function meter(value, maximum) {
    return `<div class="meterValue"><svg class="meter" viewBox="0 0 100 6" preserveAspectRatio="none" aria-hidden="true"><rect width="100" height="6"/><rect width="${100 * value / (maximum || 1)}" height="6"/></svg><span>${bytes(value)}</span></div>`
  }

  function pager(key, page, total, limit) {
    const pages = Math.ceil(total / limit)
    if (pages <= 1) return ''
    return `<div class="pager row"><button data-page="${key}" data-step="-1" ${page ? '' : 'disabled'}>${labels.previous}</button>${page + 1} / ${pages}<button data-page="${key}" data-step="1" ${page + 1 >= pages ? 'disabled' : ''}>${labels.next}</button></div>`
  }

  function ranking() {
    const list = groups(dimension).sort((first, second) => second.input - first.input)
    rankPage = Math.min(rankPage, Math.max(0, Math.ceil(list.length / 6) - 1))
    const body = list.slice(rankPage * 6, rankPage * 6 + 6).map((group, index) => `<tr>
      <td><span class="position">${rankPage * 6 + index + 1}</span><button class="link name" data-drill="${escaped(group.name)}">${escaped(displayName(group.name))}</button></td>
      <td>${format(group.requests)}</td><td>${format(group.count)} → ${format(group.count - group.omitted)}</td><td>${meter(group.input, list[0].input)}</td><td>${bytes(group.output)}</td><td class="accent">${percent(group.input - group.output, group.input)}</td></tr>`).join('')
    byId('ranking').innerHTML = `<div class="row between"><h2>${labels.ranking}</h2><select id="dimension" aria-label="${labels.rankBy}">${options(localized(dimensions), dimension)}</select></div>
      <div class="scroll"><table><thead><tr><th>${labels[dimension]}</th><th>${labels.requestCount}</th><th>${labels.countChange}</th><th>${labels.input}</th><th>${labels.output}</th><th>${labels.percentSaved}</th></tr></thead><tbody>${body}</tbody></table></div>${pager('rank', rankPage, list.length, 6)}`
  }

  const plotObserver = new ResizeObserver(() => {
    if (view === 'overview' && byId('plot')) trend()
  })

  function savings(events) {
    let omittedBytes = 0
    let compressedBytes = 0
    let unknown = 0
    for (const event of events) {
      const saved = event.input - event.output
      if (Number.isFinite(event.omittedBytes)) {
        omittedBytes += event.omittedBytes
        compressedBytes += saved - event.omittedBytes
      } else if (!event.omitted) compressedBytes += saved
      else if (!event.resized) omittedBytes += saved
      else unknown += saved
    }
    return { omittedBytes, compressedBytes, unknown }
  }

  function overview() {
    const input = sum(rows, 'input')
    const output = sum(rows, 'output')
    const count = sum(rows, 'count')
    const omitted = sum(rows, 'omitted')
    const breakdown = savings(rows)
    const lastCompression = rows.reduce((latest, event) => event.resized ? Math.max(latest, event.ts) : latest, 0)
    const size = sum(rows, 'size')
    const estimated = rows.some(event => event.estimated)
    byId('overview').innerHTML = `<div class="cards">
      ${card(labels.totalImages, 'count', message('imageCount', format(count)), message('perRequest', message('imageCount', format(count / rows.length))))}
      ${card(labels.fileSize, 'size', (estimated ? '≈ ' : '') + bytes(size), message('perImage', bytes(size / count)) + (estimated ? labels.estimated : ''))}
      ${card(labels.input, 'input', bytes(input), message('perRequest', bytes(input / rows.length)))}
      ${card(labels.output, 'output', bytes(output), message('reduced', bytes(input - output)) + ' · ' + percent(input - output, input))}
      </div><article class="summary">
        <div><span>${labels.kept}</span><strong>${message('imageCount', format(count))} → ${message('imageCount', format(count - omitted))}</strong></div>
        <div><span>${message('omitted', format(omitted))}</span><strong>${message('savedBytes', bytes(breakdown.omittedBytes))}</strong></div>
        <div><span>${message('compressed', format(sum(rows, 'resized')))}</span><strong>${message('savedBytes', bytes(breakdown.compressedBytes))}</strong>${lastCompression ? `<small>${message('last', time(lastCompression))}</small>` : ''}</div>
        ${breakdown.unknown ? `<div><span>${labels.legacy}</span><strong>${message('savedBytes', bytes(breakdown.unknown))}</strong></div>` : ''}
      </article><div class="columns charts"><article><div class="row between"><h2>${labels.trend}</h2><div class="row legend"><span class="dot input">${labels.before}</span><span class="dot output">${labels.after}</span></div></div>
      <div id="plot"></div><div class="muted" id="point">${days === 1 ? labels.hourly : labels.daily}</div></article>${distribution()}</div>
      <article id="ranking"></article>`
    ranking()
    plotObserver.observe(byId('plot'))
  }

  function impact() {
    const samples = rows.filter(event => event.prompt?.total > 0)
    if (!samples.length) {
      byId('impact').innerHTML = '<article>' + empty(labels.noCache) + '</article>'
      return
    }
    const tokens = (events, key) => sum(events.map(event => event.prompt), key)
    const read = tokens(samples, 'read')
    const total = tokens(samples, 'total')
    const paired = samples.filter(event => event.prompt.beforeTotal > 0)
    const changed = paired.filter(event => event.prompt.changed)
    const unchanged = paired.filter(event => !event.prompt.changed)
    const switched = paired.filter(event => event.prompt.policyChanged)
    const drops = group => group.filter(event => event.prompt.drop).length
    const modified = samples.filter(event => event.omitted || event.resized)
    const intact = samples.filter(event => !event.omitted && !event.resized)
    const groupRow = (title, group) => {
      const prompt = tokens(group, 'total')
      const hits = tokens(group, 'read')
      const saved = sum(group, 'input') - sum(group, 'output')
      return `<tr><td>${title}</td><td>${format(group.length)}</td><td>${percent(hits,prompt)}</td><td>${format(hits)}</td>
        <td>${format(prompt - hits)}</td><td>${group.length ? format(Math.round((prompt-hits)/group.length)) : '—'}</td><td>${bytes(saved)}</td></tr>`
    }
    const pairRow = (title, group) => {
      const before = tokens(group, 'beforeTotal')
      const after = tokens(group, 'total')
      const previous = tokens(group, 'beforeRead')
      const current = tokens(group, 'read')
      return `<tr><td>${title}</td><td>${format(group.length)}</td><td>${percent(previous,before)}</td><td>${percent(current,after)}</td>
        <td>${format(before-previous)}</td><td>${format(after-current)}</td></tr>`
    }
    byId('impact').innerHTML = `<article class="summary">
      <div><span>${labels.cacheRate}</span><strong>${percent(read,total)}</strong></div>
      <div><span>${labels.cached}</span><strong>${format(read)}</strong></div>
      <div><span>${labels.uncached}</span><strong>${format(total-read)}</strong></div>
      <div><span>${labels.drops}</span><strong>${changed.length ? drops(changed) + ' / ' + changed.length : labels.noPairsYet}</strong></div>
    </article>
    <article><div class="row between"><h2>${labels.cacheComparison}</h2><span class="badge">${message('coverage', format(samples.length), format(rows.length))}</span></div>
      <p>${message('usage', format(tokens(samples,'write')))}</p>
      <div class="scroll"><table><thead><tr><th>${labels.processing}</th><th>${labels.requests}</th><th>${labels.hitRate}</th><th>${labels.read}</th><th>${labels.miss}</th><th>${labels.avgMiss}</th><th>${labels.bytesSaved}</th></tr></thead>
      <tbody>${groupRow(labels.modified, modified)}${groupRow(labels.intact, intact)}</tbody></table></div>
    </article>
    <article><h2>${labels.pairs}</h2>
      <p>${labels.pairsHint}</p>
      ${paired.length ? `<div class="scroll"><table><thead><tr><th>${labels.condition}</th><th>${labels.samples}</th><th>${labels.priorHit}</th><th>${labels.currentHit}</th><th>${labels.priorMiss}</th><th>${labels.currentMiss}</th></tr></thead>
        <tbody>${pairRow(labels.historyChanged,changed)}${pairRow(labels.historySame,unchanged)}${pairRow(labels.policyChanged,switched)}</tbody></table></div>` : `<p>${labels.noPairs}</p>`}
      <details><summary>${labels.dropQuestion}</summary><p>${labels.dropAnswer}</p></details>
    </article>`
  }

  function simulation() {
    const strategies = { last5: labels.lastFive, batch: labels.batch, compressed: labels.compressionOnly, custom: labels.savedPolicy }
    const detailed = rows.filter(event => event.sim?.details?.batch)
    const mixed = detailed.length > 0 && detailed.length < rows.length
    const sample = mixed && detailedOnly ? detailed : rows
    const input = sum(sample, 'input')
    const count = sum(sample, 'count')
    const actual = savings(sample)
    const comparison = (title, output, omitted, omittedBytes, estimate = false) => {
      const badge = estimate ? ` <span class="badge">${labels.estimate}</span>` : ''
      if (output === null) return `<tr><td>${title}</td><td colspan="6">${labels.noSimulation}</td></tr>`
      const saved = input - output
      const retained = omitted === null ? '—' : format(count - omitted)
      const removed = omittedBytes === null ? '—' : bytes(omittedBytes)
      const compressed = omittedBytes === null ? '—' : bytes(saved - omittedBytes)
      return `<tr><td>${title}${badge}</td><td>${retained}</td><td>${meter(output, input)}</td>
        <td>${removed}</td><td>${compressed}</td><td>${bytes(saved)}</td><td class="accent">${percent(saved, input)}</td></tr>`
    }
    const items = [
      comparison(labels.before, input, 0, 0),
      comparison(labels.actual, sum(sample, 'output'), sum(sample, 'omitted'), actual.unknown ? null : actual.omittedBytes)
    ]
    for (const [key, title] of Object.entries(strategies)) {
      const output = sample.every(event => Number.isFinite(event.sim?.[key])) ? sum(sample.map(event => event.sim), key) : null
      const details = sample.map(event => event.sim?.details?.[key])
      const complete = details.every(Boolean)
      items.push(comparison(title, output, complete ? sum(details, 'omitted') : null, complete ? sum(details, 'omittedBytes') : null, true))
    }
    byId('simulation').innerHTML = `<article><div class="row between"><h2>${labels.comparison}</h2>
      ${mixed ? `<label><input id="detailedOnly" type="checkbox" ${detailedOnly ? 'checked' : ''}>${message('detailed', format(detailed.length))}</label>` : ''}</div>
      <p>${message('compareHint', format(sample.length), format(count))}</p>
      <div class="scroll"><table class="compare"><thead><tr><th>${labels.policy}</th><th>${labels.images}</th><th>${labels.traffic}</th><th>${labels.omitSavings}</th><th>${labels.compressionSavings}</th><th>${labels.totalSavings}</th><th>${labels.percentSaved}</th></tr></thead><tbody>${items.join('')}</tbody></table></div>
      ${sample.length > detailed.length || actual.unknown ? `<p>${labels.legacyHint}</p>` : ''}
      <p>${labels.simulationNote}</p></article>`
  }

  function allowsCompression(preset, options) {
    return options.compress === true && preset !== 'compare' && preset !== 'local' &&
      (preset !== 'design' || options.compressDesign === true)
  }

  function updateForm() {
    const preset = controls.preset.value
    const enabled = controls.compress.checked
    const design = preset === 'design' || rules.some(rule => rule.preset === 'design')
    byId('designOption').hidden = controls.compressDesign.disabled = !enabled || !design
    const description = {
      code: labels.codeHint,
      design: labels.designHint,
      browser: labels.browserHint,
      low: labels.lowHint,
      custom: labels.customHint,
      ocr: labels.keepAll, compare: labels.keepAll, local: labels.recordOnly
    }[preset]
    const encoding = {
      code: labels.codeWidth, design: labels.designWidth, browser: labels.browserWidth,
      low: labels.lowWidth, custom: labels.useCustom, ocr: labels.lossless
    }[preset]
    const options = { compress: enabled, compressDesign: controls.compressDesign.checked }
    const compress = allowsCompression(preset, options)
    byId('presetInfo').textContent = [controls.mode.value === 'observe' && labels.simulateOnly, description, compress ? encoding : labels.noCompression].filter(Boolean).join(language === 'zh-CN' ? '' : ' ')
    const custom = controls.preset.value === 'custom' || rules.some(rule => rule.preset === 'custom')
    byId('custom').hidden = !custom
    for (const key of Object.keys(fields)) {
      const compressionOnly = key === 'width' || key === 'quality'
      const inactive = !custom || (compressionOnly && !controls.compress.checked)
      controls[key].disabled = inactive
      controls[key].closest('.field').hidden = inactive
    }
    const canMeasure = compress || rules.some(rule => allowsCompression(rule.preset, options))
    byId('measureOption').hidden = controls.measure.disabled = controls.mode.value !== 'observe' || !canMeasure
    byId('editable').disabled = !canWrite()
    byId('dirty').textContent = writing ? labels.saving : !canWrite() ? labels.readOnly : changed ? labels.unsaved : labels.synced
    byId('save').disabled = byId('discard').disabled = !changed
  }

  function showRules() {
    byId('rules').innerHTML = rules.map(({ key, preset }, index) => `<div class="row rule"><span>${escaped(key)}</span><select data-rule="${index}" aria-label="${labels.override}">${options(localized(presets), preset)}</select><button type="button" class="link" data-remove="${index}">${labels.remove}</button></div>`).join('')
    updateForm()
  }

  function suggestions() {
    const values = new Set((data?.events || []).map(event => event.provider))
    byId('suggestions').innerHTML = Array.from(values, value => `<option value="${escaped(value)}"></option>`).join('')
  }

  function loadForm() {
    controls.mode.value = saved.mode
    controls.preset.value = saved.preset
    controls.compress.checked = saved.compress === true
    controls.compressDesign.checked = saved.compressDesign === true
    controls.measure.checked = saved.measure === true
    for (const key of Object.keys(fields)) controls[key].value = saved[key]
    rules = Object.entries(saved.providerRules).map(([key, preset]) => ({ key, preset }))
    byId('ruleKey').value = ''
    byId('ruleError').textContent = ''
    changed = false
    showRules()
  }

  function render() {
    plotObserver.disconnect()
    const settings = view === 'settings'
    for (const button of document.querySelectorAll('[data-view]')) {
      const active = button.dataset.view === view
      byId(button.dataset.view).hidden = !active
      if (active) button.setAttribute('aria-current', 'page')
      else button.removeAttribute('aria-current')
    }
    for (const button of document.querySelectorAll('[data-days]')) button.setAttribute('aria-pressed', String(Number(button.dataset.days) === days))
    byId('title').textContent = labels[view]
    byId('subtitle').textContent = labels[view + 'Hint']
    const canCompress = [saved.preset, ...Object.values(saved.providerRules)].some(preset => allowsCompression(preset, saved))
    byId('modeBadge').textContent = !bridge ? labels.offline : saved.mode !== 'enforce' ? labels.observe
      : canCompress ? labels.optimizing : labels.omitting
    byId('updated').textContent = data?.generated ? message('updated', time(data.generated)) : ''
    byId('range').hidden = byId('filterBar').hidden = settings
    updateForm()
    if (settings) {
      suggestions()
      return
    }
    updateFilters(getPeriod())
    if (!rows.length) {
      const filtered = Object.keys(filters).length > 0
      const message = filtered ? labels.noMatches : labels.noImages
      byId(view).innerHTML = `<article>${empty(message)}</article>`
      return
    }
    const views = { overview, impact, simulation }
    views[view]()
  }

  function settingsOf(options) {
    const values = { ...defaults, ...options }
    for (const key of ['keepTurns', 'previewTurns', 'pins', 'cache', 'cacheMB', 'previewOriginals', 'sessionRules']) delete values[key]
    return values
  }

  async function writeOptions(transform, message, resetForm = false) {
    if (!canWrite()) return
    writing = true
    updateForm()
    try {
      const wait = nextWrite - Date.now()
      if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait))
      const current = settingsOf(await bridge.options.get())
      const updated = { ...current, ...transform(current) }
      nextWrite = Date.now() + 1050
      await bridge.options.set(updated)
      saved = updated
      if (resetForm || !changed) loadForm()
      notify(message)
      return true
    } catch {
      notify(labels.saveFailed)
      return false
    } finally {
      writing = false
      render()
    }
  }

  function save(event) {
    event.preventDefault()
    if (!changed || !canWrite() || !form.reportValidity()) return
    const values = { mode: controls.mode.value, preset: controls.preset.value, compress: controls.compress.checked, measure: !controls.measure.disabled && controls.measure.checked }
    values.compressDesign = !controls.compressDesign.disabled && controls.compressDesign.checked
    for (const key of Object.keys(fields)) {
      if (!controls[key].disabled) values[key] = controls[key].valueAsNumber
    }
    values.providerRules = Object.fromEntries(rules.map(rule => [rule.key, rule.preset]))
    writeOptions(() => values, labels.saved, true)
  }

  function refresh() {
    const script = document.createElement('script')
    const previous = window.VF_DATA
    byId('refresh').disabled = true
    script.src = `metrics.js?t=${Date.now()}`
    script.onload = script.onerror = event => {
      const fresh = event.type === 'load' && previous !== window.VF_DATA && snapshot(window.VF_DATA)
      if (fresh) data = fresh
      byId('dataWarning').hidden = Boolean(fresh)
      byId('dataWarning').textContent = data ? labels.refreshFailed : labels.notReady
      byId('refresh').disabled = false
      script.remove()
      render()
    }
    document.head.append(script)
  }

  function setLanguage(tag) {
    const next = /^zh(?:-|$)/i.test(tag) ? 'zh-CN' : 'en-US'
    if (next === language) return
    language = next
    labels = window.imageFlowLabels(language)
    document.documentElement.lang = language
    for (const element of document.querySelectorAll('[data-i18n]')) element.textContent = labels[element.dataset.i18n]
    for (const element of document.querySelectorAll('[data-aria-label]')) element.setAttribute('aria-label', labels[element.dataset.ariaLabel])
    for (const element of document.querySelectorAll('[data-placeholder]')) element.placeholder = labels[element.dataset.placeholder]
    const select = byId('rulePreset')
    select.innerHTML = options(localized(presets), select.value)
    if (byId('ruleError').textContent) byId('ruleError').textContent = labels.missingPrefix
    if (byId('clearState').textContent) byId('clearState').textContent = message('cleared', time(saved.clearBefore))
    if (!byId('dataWarning').hidden) byId('dataWarning').textContent = data ? labels.refreshFailed : labels.notReady
    byId('toast').hidden = true
    showRules()
    render()
  }

  async function connect() {
    try {
      const api = window.magpie
      if (!api?.ready) throw new Error()
      await api.ready
      setLanguage(api.theme?.lang || navigator.language)
      api.onTheme?.(theme => setLanguage(theme.lang))
      saved = settingsOf(await api.options.get())
      bridge = api
      byId('connection').hidden = true
      loadForm()
    } catch {
      byId('connection').textContent = labels.disconnected
    }
    render()
  }

  byId('presets').innerHTML = presets.map(value => `<label><input type="radio" name="preset" value="${value}"><span data-i18n="${value}"></span></label>`).join('')
  byId('parameters').innerHTML = Object.entries(fields).map(([key, [min, max]]) => `<label class="field"><span data-i18n="${key}"></span><input type="number" name="${key}" required min="${min}" max="${max}" step="${key === 'maxMB' ? 'any' : 1}"><small>${min} – ${max}</small></label>`).join('')
  setLanguage(window.magpie?.theme?.lang || navigator.language)
  for (const button of document.querySelectorAll('[data-view], #refresh')) button.insertAdjacentHTML('afterbegin', icon(button.dataset.view || button.id))
  byId('refresh').onclick = refresh
  byId('discard').onclick = loadForm
  byId('addRule').onclick = () => {
    const key = byId('ruleKey').value.trim()
    const preset = byId('rulePreset').value
    if (!key) {
      byId('ruleError').textContent = labels.missingPrefix
      return
    }
    const existing = rules.find(rule => rule.key === key)
    if (existing) existing.preset = preset
    else rules.push({ key, preset })
    byId('ruleError').textContent = ''
    byId('ruleKey').value = ''
    changed = true
    showRules()
  }
  byId('clear').onclick = () => {
    byId('clear').hidden = true
    byId('clearPrompt').hidden = false
  }
  byId('cancelClear').onclick = () => {
    byId('clear').hidden = false
    byId('clearPrompt').hidden = true
  }
  byId('doClear').onclick = async () => {
    if (await writeOptions(() => ({ clearBefore: Date.now() }), labels.clearPending)) {
      byId('cancelClear').click()
      byId('clearState').textContent = message('cleared', time(saved.clearBefore))
    }
  }
  byId('save').onclick = save
  form.addEventListener('submit', save)
  form.addEventListener('input', event => {
    const target = event.target
    if (target.hasAttribute('data-rule')) rules[Number(target.dataset.rule)].preset = target.value
    else if (!target.name) return
    changed = true
    updateForm()
  })
  document.addEventListener('change', event => {
    const target = event.target
    if (target.id === 'detailedOnly') {
      detailedOnly = target.checked
      simulation()
      byId('detailedOnly')?.focus()
    } else if (target.id === 'dimension') {
      dimension = target.value
      rankPage = 0
      ranking()
    } else if (target.dataset.filter) {
      if (target.value) filters[target.dataset.filter] = target.value
      else delete filters[target.dataset.filter]
      rankPage = 0
      render()
    }
  })
  document.addEventListener('click', event => {
    const button = event.target.closest('button')
    if (!button || button.disabled) return
    const action = button.dataset
    if (action.view) view = action.view
    else if (action.days) {
      days = Number(action.days)
      rankPage = 0
    } else if (button.id === 'reset') {
      filters = {}
      rankPage = 0
    } else if (action.drill) {
      filters[dimension] = action.drill
      rankPage = 0
    } else if (action.page === 'rank') {
      rankPage += Number(action.step)
      return ranking()
    } else if (action.remove !== undefined) {
      rules.splice(Number(action.remove), 1)
      changed = true
      return showRules()
    } else return
    render()
    window.scrollTo(0, 0)
  })
  function inspectPoint(event) {
    const point = event.target.closest('[data-point]')
    if (point) byId('point').textContent = point.getAttribute('aria-label')
  }
  byId('overview').addEventListener('pointerover', inspectPoint)
  byId('overview').addEventListener('focusin', inspectPoint)
  loadForm()
  connect()

})()
