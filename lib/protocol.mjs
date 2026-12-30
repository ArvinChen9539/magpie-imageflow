const imageMime = /^image\/[a-z0-9][a-z0-9.+_-]*$/i
const dataPrefix = /^data:(image\/[a-z0-9][a-z0-9.+_-]*);base64,/i
const imageKind = /^(?:(?:user|assistant|tool|tool_result|function_call_output)\.)?(?:local_|input_|output_)?image$/
const toolKind = /^(?:user\.)?(?:tool|tool_result|function_call_output)(?:\.|$)/
const contextBlock = /^<(environment_context|permissions|system-reminder|user_instructions|subagent_notification|turn_aborted|collaboration_mode)\b[^>]*>[\s\S]*?<\/\1>\s*/i
const instructions = /^# AGENTS\.md instructions for .+\s+<INSTRUCTIONS>[\s\S]*?<\/INSTRUCTIONS>\s*/i
const imageMarker = /^<\/?(?:image|local_image|image_placeholder)(?:\s[^>]*)?>$/i

function turnMetadata(body) {
  const value = body?.client_metadata?.['x-codex-turn-metadata']
  if (typeof value !== 'string') return value
  try {
    return JSON.parse(value)
  } catch {
    return undefined
  }
}

function isCompaction(ctx, metadata, input) {
  const compactKinds = ['compact', 'compaction']
  return /(?:^|\/)responses\/compact\/?(?:[?#]|$)/.test(ctx?.path)
    || compactKinds.includes(ctx?.kind)
    || compactKinds.includes(metadata?.request_kind)
    || metadata?.compaction === true
    || (metadata?.compaction != null && typeof metadata.compaction === 'object')
    || (Array.isArray(input) && input.some(item => item?.type === 'compaction_trigger'))
}

function userText(value) {
  if (typeof value !== 'string') return ''
  let text = value.trim().replace(instructions, '')
  while (contextBlock.test(text)) text = text.replace(contextBlock, '')
  return imageMarker.test(text) ? '' : text
}

function requestsReread(text) {
  return /(?:再(?:仔细)?看|再读|重看|重读|回看|复查|重新(?:查看|看|读取|读|检查|分析|打开)|对比|比较).{0,24}(?:图|照片|截屏)/.test(text)
    || /(?:看|读|检查|参考|使用).{0,8}原图/.test(text)
    || /(?:看|查看|读|检查|参考).{0,10}(?:之前|此前|前面|上面|上张|上一张|第一张|最初|最早|刚才).{0,10}(?:图|照片|截屏)/.test(text)
    || /(?:原图|截图|图片|照片|图像|截屏).{0,16}(?:再看|重看|重读|再读|重新(?:看|查看|读取))/.test(text)
    || /\b(?:re[- ]?(?:read|check|inspect|open|examine|visit|analy[sz]e)|look (?:again|back))\b.{0,60}\b(?:images?|screenshots?|photos?|pictures?)\b/i.test(text)
    || /\b(?:look at|see|check|read|refer to|inspect|review|compare|use)\b.{0,40}\b(?:previous|earlier|original|first|last|prior|above|old)\b.{0,24}\b(?:images?|screenshots?|photos?|pictures?)\b/i.test(text)
    || /\b(?:look at|read|check|inspect|review|examine|open|analy[sz]e)\b.{0,40}\b(?:images?|screenshots?|photos?|pictures?)\b.{0,20}\bagain\b/i.test(text)
}

function base64(value) {
  if (typeof value !== 'string') return
  const data = value.replace(/[ \t\r\n]/g, '')
  if (!data || data.length % 4 === 1 || /[^a-z0-9+/=]/i.test(data)) return
  const padding = data.indexOf('=')
  if (padding >= 0 && (data.length % 4 || !/^={1,2}$/.test(data.slice(padding)))) return
  return data
}

function imagePayload(part, protocol) {
  if (protocol === 'gemini' || protocol === 'anthropic') {
    const gemini = protocol === 'gemini'
    if (!gemini && (part.type !== 'image' || part.source?.type !== 'base64')) return
    const blob = gemini ? part.inlineData ?? part.inline_data : part.source
    if (!blob || typeof blob !== 'object') return
    const field = gemini ? ('mimeType' in blob ? 'mimeType' : 'mime_type') : 'media_type'
    const mime = blob[field]
    if (typeof mime !== 'string' || !imageMime.test(mime)) return
    return {
      mime, data: base64(blob.data),
      write(data, mime) {
        blob.data = data
        blob[field] = mime
      },
    }
  }

  if (part.type !== (protocol === 'responses' ? 'input_image' : 'image_url') || part.file_id != null) return
  const nested = typeof part.image_url === 'object' && part.image_url !== null
  const url = nested ? part.image_url.url : part.image_url
  if (typeof url !== 'string') return
  const prefix = dataPrefix.exec(url)
  if (!prefix) return
  return {
    mime: prefix[1], data: base64(url.slice(prefix[0].length)),
    write(data, mime) {
      const next = 'data:' + mime + ';base64,' + data
      if (nested) part.image_url.url = next
      else part.image_url = next
    },
  }
}

function textPart(part, protocol, text) {
  const placeholder = { ...part, text }
  if (protocol === 'gemini') {
    delete placeholder.inlineData
    delete placeholder.inline_data
  } else {
    placeholder.type = protocol === 'responses' ? 'input_text' : 'text'
    if (part.type === 'image') delete placeholder.source
    else {
      delete placeholder.image_url
      delete placeholder.detail
    }
  }
  return placeholder
}

function imageAt(parts, index, protocol, source, kinds) {
  const part = parts[index]
  if (!part || typeof part !== 'object') return
  const payload = imagePayload(part, protocol)
  if (!payload?.data) return
  const kind = kinds?.[index]
  const paired = typeof kind === 'string' && imageKind.test(kind)
  return {
    data: payload.data,
    mime: payload.mime,
    source,
    age: 0,
    protected: kinds != null && !paired,
    replace(data, mime) {
      payload.write(data, mime)
      parts[index] = part
      if (paired) kinds[index] = kind
    },
    omit(text) {
      parts[index] = textPart(part, protocol, text)
      if (paired) kinds[index] = kind.replace(/(?:local_)?image$/, 'text')
    },
  }
}

function userInput(parts, protocol, kinds) {
  const texts = []
  let attachment = false
  for (const [index, part] of parts.entries()) {
    if (!part || part.thought) continue
    const kind = kinds?.[index]
    if (kind && !/^(?:user\.)?(?:(?:input_|local_)?(?:text|image|file)|document)$/.test(kind)) continue
    if (protocol === 'gemini' || part.type === 'text' || part.type === 'input_text') {
      const text = userText(part.text)
      if (text) texts.push(text)
    }
    if (protocol === 'gemini') {
      if (part.inlineData || part.inline_data || part.fileData || part.file_data) attachment = true
    } else if (['image_url', 'input_image', 'image', 'file', 'input_file', 'document', 'input_audio'].includes(part.type)) {
      attachment = true
    }
  }
  if (attachment || texts.length) return texts.join('\n')
}

function collectImages(parts, protocol, source, kinds) {
  const images = []
  for (const [index, part] of parts.entries()) {
    if (!part || typeof part !== 'object') continue
    let result
    if (protocol === 'gemini') result = (part.functionResponse ?? part.function_response)?.parts
    else if (protocol === 'anthropic' && part.type === 'tool_result') result = part.content
    if (Array.isArray(result)) {
      for (const position of result.keys()) {
        const image = imageAt(result, position, protocol, 'tool')
        if (image) images.push(image)
      }
      continue
    }
    const origin = toolKind.test(kinds?.[index]) ? 'tool' : source
    const image = imageAt(parts, index, protocol, origin, kinds)
    if (image) images.push(image)
  }
  return images
}

function inferProtocol(body) {
  if (Array.isArray(body?.input)) return 'responses'
  if (Array.isArray(body?.contents)) return 'gemini'
  if (Array.isArray(body?.messages) && body.messages.some(message => Array.isArray(message?.content)
    && message.content.some(part => part?.type === 'tool_result' || part?.type === 'image'))) return 'anthropic'
  return 'chat'
}

function sourceOf(message, protocol, parts) {
  if (protocol === 'responses' && message.type === 'function_call_output') return 'tool'
  if (message.role === 'function') return 'tool'
  if (protocol !== 'gemini') return message.role
  if (message.role === 'model') return 'assistant'
  const role = message.role ?? 'user'
  if (role === 'user' && parts.some(part => part?.functionResponse || part?.function_response)
    && !parts.some(part => userText(part?.text))) return 'tool'
  return role
}

export function inspect(body, ctx) {
  const protocol = ctx?.protocol ?? inferProtocol(body)
  const metadata = turnMetadata(body)
  const compact = isCompaction(ctx, metadata, body?.input) || /^You are performing a CONTEXT CHECKPOINT COMPACTION/i.test(userText(ctx?.query))
  const images = []
  const messages = protocol === 'responses' ? body?.input : protocol === 'gemini' ? body?.contents : body?.messages
  if (!Array.isArray(messages)) return { compact, images }

  const turns = new Map()
  let current = 0
  let reread = false
  for (const message of messages) {
    if (!message || typeof message !== 'object') continue
    const output = protocol === 'responses' && message.type === 'function_call_output'
    if (protocol === 'responses' && !output && message.type && message.type !== 'message') continue
    const content = output ? message.output : protocol === 'gemini' ? message.parts : message.content
    const parts = typeof content === 'string' ? [{ type: 'text', text: content }] : content
    if (!Array.isArray(parts)) continue
    const source = sourceOf(message, protocol, parts)
    if (!['user', 'tool', 'assistant'].includes(source)) continue
    const passthrough = message.internal_chat_message_metadata_passthrough
    const turnId = typeof passthrough?.turn_id === 'string' ? passthrough.turn_id : undefined
    const markers = passthrough?.content_item_kinds
    const aligned = Array.isArray(markers) && markers.length === parts.length
    const kinds = aligned ? markers : undefined
    let turn = turnId ? turns.get(turnId) : current
    if (source === 'user') {
      const text = userInput(parts, protocol, kinds)
      if (text !== undefined) {
        const activeContinuation = !turnId && turns.get(metadata?.turn_id) === current
        if (!activeContinuation && (!turnId || !turn)) {
          current++
          turn = current
          if (turnId) turns.set(turnId, current)
          reread = false
        }
        if (turn === current && requestsReread(text)) reread = true
      }
    }
    for (const image of collectImages(parts, protocol, source, kinds)) {
      image.age = turn || 0
      image.originalOnly = image.protected || !turn || (markers != null && !aligned)
      image.protected ||= !turn || (turn === 1 && image.source === 'user') || (markers != null && !aligned)
        || Boolean(turnId && turnId === metadata?.root_turn_id)
      images.push(image)
    }
  }

  const active = turns.get(metadata?.turn_id)
  reread ||= requestsReread(userText(ctx?.query))
  for (const image of images) {
    image.originalOnly ||= compact || reread
    image.protected ||= compact || reread || image.age === current || image.age === active
    image.age = image.age ? current - image.age : 0
  }
  return { compact, images }
}
