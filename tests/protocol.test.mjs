import assert from 'node:assert/strict'
import test from 'node:test'
import { inspect } from '../lib/protocol.mjs'

const data = 'aGVsbG8='
const nextData = 'YWJj'
const uri = 'data:image/png;base64,' + data
const nextUri = 'data:image/webp;base64,' + nextData
const metadataKey = 'internal_chat_message_metadata_passthrough'
const chatImage = () => ({ type: 'image_url', image_url: { url: uri, detail: 'high' } })
const inputImage = () => ({ type: 'input_image', image_url: uri, detail: 'auto' })
const inputText = text => ({ type: 'input_text', text })
const user = content => ({ role: 'user', content })
const anthropicImage = () => ({ type: 'image', source: { type: 'base64', media_type: 'image/png', data } })
const geminiImage = () => ({ inlineData: { mimeType: 'image/png', data } })

function states(images) {
  return images.map(image => [image.source, image.age, image.protected])
}

function codex(turnId, content, kinds) {
  return {
    type: 'message', role: 'user', content,
    [metadataKey]: { turn_id: turnId, content_item_kinds: kinds },
  }
}

test('chat counts real users, protects the root input and every image in the current turn', () => {
  const body = { messages: [
    { role: 'system', content: [chatImage()] },
    { role: 'developer', content: [chatImage()] },
    user([chatImage()]),
    { role: 'assistant', content: [chatImage()] },
    { role: 'tool', tool_call_id: 'old', content: [chatImage()] },
    user([chatImage(), { type: 'text', text: 'Second' }]),
    user('  '),
    user('Third'),
    { role: 'assistant', content: [chatImage()], tool_calls: [{ id: 'run' }] },
    { role: 'tool', tool_call_id: 'run', content: [chatImage(), chatImage()] },
  ] }
  const before = structuredClone(body)
  const { compact, images } = inspect(body, { protocol: 'chat' })
  assert.deepEqual(body, before)
  assert.equal(compact, false)
  assert.deepEqual(states(images), [
    ['user', 2, true], ['assistant', 2, false], ['tool', 2, false], ['user', 1, false],
    ['assistant', 0, true], ['tool', 0, true], ['tool', 0, true],
  ])
  for (const image of images) {
    assert.equal(image.mime, 'image/png')
    assert.equal(image.data, data)
  }
  const { replace } = images[2]
  replace(nextData, 'image/webp')
  before.messages[4].content[0].image_url.url = nextUri
  assert.deepEqual(body, before)
  images[3].omit('omitted')
  before.messages[5].content[0] = { type: 'text', text: 'omitted' }
  assert.deepEqual(body, before)
})

test('Responses preserves call pairing, content indexes, kind prefixes and unrelated metadata', () => {
  const message = codex('two', [inputText('Second'), inputImage(), inputImage()], ['user.text', 'user.image', 'user.local_image'])
  message[metadataKey].content_token_count = [2, 40, 51]
  message.content[1].metadata = { id: 'ref' }
  const body = { input: [
    codex('one', [inputImage()], ['user.image']),
    message,
    { type: 'function_call', call_id: 'run', arguments: JSON.stringify([inputImage()]) },
    { type: 'function_call_output', call_id: 'run', output: [inputText('ok'), inputImage()],
      [metadataKey]: { turn_id: 'two', content_item_kinds: ['tool.text', 'tool.image'] } },
    user('Third'),
  ] }
  const before = structuredClone(body)
  const { images } = inspect(body, { protocol: 'responses' })
  assert.deepEqual(body, before)
  assert.deepEqual(states(images), [['user', 2, true], ['user', 1, false], ['user', 1, false], ['tool', 1, false]])
  images[2].replace(nextData, 'image/webp')
  before.input[1].content[2].image_url = nextUri
  images[1].omit('first')
  before.input[1].content[1] = { ...inputText('first'), metadata: { id: 'ref' } }
  before.input[1][metadataKey].content_item_kinds[1] = 'user.text'
  images[3].omit('second')
  before.input[3].output[1] = inputText('second')
  before.input[3][metadataKey].content_item_kinds[1] = 'tool.text'
  assert.deepEqual(body, before)
  images[3].replace(nextData, 'image/webp')
  before.input[3].output[1] = { ...inputImage(), image_url: nextUri }
  before.input[3][metadataKey].content_item_kinds[1] = 'tool.image'
  assert.deepEqual(body, before)
  assert.equal(inspect(body).images.at(-1).data, nextData)
})

test('Anthropic result-only messages stay with their tool use, including consecutive results', () => {
  const result = id => ({ type: 'tool_result', tool_use_id: id, is_error: false, content: [
    { type: 'text', text: '重新看截图' }, { ...anthropicImage(), cache_control: { type: 'ephemeral' } },
  ] })
  const body = { messages: [
    user('root'),
    { role: 'assistant', content: [{ type: 'tool_use', id: 'run', input: { content: [anthropicImage()] } }] },
    user([result('run')]),
    user([anthropicImage()]),
    user([result('next')]),
    user([result('last'), { type: 'text', text: '<system-reminder>review previous image</system-reminder>' }]),
  ] }
  const expected = structuredClone(body)
  const { images } = inspect(body)
  assert.deepEqual(body, expected)
  assert.deepEqual(states(images), [['tool', 1, false], ['user', 0, true], ['tool', 0, true], ['tool', 0, true]])
  images[0].omit('skip')
  expected.messages[2].content[0].content[1] = { type: 'text', text: 'skip', cache_control: { type: 'ephemeral' } }
  images[1].replace(nextData, 'image/webp')
  expected.messages[3].content[0].source = { type: 'base64', data: nextData, media_type: 'image/webp' }
  assert.deepEqual(body, expected)
})

test('Gemini supports both spellings and touches only the image payload or its placeholder', () => {
  const body = { contents: [
    { role: 'user', parts: [{ text: 'one' }] },
    { role: 'model', parts: [{ functionCall: { name: 'run', args: geminiImage() } }, geminiImage()] },
    { role: 'user', parts: [{ functionResponse: { id: 'call', name: 'run', response: geminiImage(), parts: [geminiImage()] } }] },
    { role: 'user', parts: [{ inline_data: { mime_type: 'image/jpeg', data, display_name: 'photo' } }] },
    { role: 'model', parts: [{ ...geminiImage(), thoughtSignature: 'signature' }] },
    { role: 'function', parts: [{ function_response: { name: 'run', parts: [geminiImage()] } }] },
  ] }
  const expected = structuredClone(body)
  const { images } = inspect(body, { protocol: 'gemini' })
  assert.deepEqual(body, expected)
  assert.deepEqual(states(images), [
    ['assistant', 1, false], ['tool', 1, false], ['user', 0, true], ['assistant', 0, true], ['tool', 0, true],
  ])
  images[1].replace(nextData, 'image/webp')
  expected.contents[2].parts[0].functionResponse.parts[0].inlineData = { mimeType: 'image/webp', data: nextData }
  images[2].replace(nextData, 'image/png')
  expected.contents[3].parts[0].inline_data = { mime_type: 'image/png', data: nextData, display_name: 'photo' }
  images[3].omit('skip')
  expected.contents[4].parts[0] = { text: 'skip', thoughtSignature: 'signature' }
  assert.deepEqual(body, expected)
})

test('Codex merges a split user turn and excludes environment, tool and marker-only messages', () => {
  const body = {
    client_metadata: { 'x-codex-turn-metadata': JSON.stringify({ turn_id: 'two' }) },
    input: [
      user('<environment_context>cwd</environment_context>'),
      user('# AGENTS.md instructions for /project\n<INSTRUCTIONS>rules</INSTRUCTIONS>'),
      codex('setup', [inputText('instructions')], ['user.instructions']),
      codex('one', [inputImage()], ['user.image']),
      codex('one', [inputText('first')], ['user.text']),
      codex('one', [inputImage()], ['tool.image']),
      codex('two', [inputText('second')], ['user.text']),
      codex('two', [inputText('<image>'), inputImage(), inputText('</image>')], ['user.image_start', 'user.image', 'user.image_end']),
      { type: 'function_call_output', call_id: 'call', output: [inputImage()] },
      codex('notice', [inputText('再看一下原图')], ['user.environment_context']),
      user([inputText('<image>'), inputText('</image>')]),
    ],
  }
  const { images } = inspect(body)
  assert.deepEqual(states(images), [['user', 1, true], ['tool', 1, false], ['user', 0, true], ['tool', 0, true]])
  images[2].omit('gone')
  assert.deepEqual(body.input[7][metadataKey].content_item_kinds, ['user.image_start', 'user.text', 'user.image_end'])
})

test('unknown turns and mismatched metadata are protected and never rewrite a neighboring kind', () => {
  const body = { input: [
    { role: 'assistant', content: [inputImage()] },
    { type: 'function_call_output', output: [inputImage()] },
    user('first'),
    codex('second', [inputText('second'), inputImage()], ['user.image']),
    { type: 'function_call_output', output: [inputImage()], [metadataKey]: { turn_id: 'unknown' } },
    user('third'),
  ] }
  const { images } = inspect(body)
  assert.equal(images.length, 4)
  assert.ok(images.every(image => image.protected && Number.isInteger(image.age)))
  images[2].omit('safe')
  assert.deepEqual(body.input[3][metadataKey].content_item_kinds, ['user.image'])
  assert.deepEqual(states(inspect({ messages: [{ role: 'tool', content: [chatImage()] }] }).images), [['tool', 0, true]])
})

test('current Codex turn id protects its tools even with a later untagged user message', () => {
  const body = {
    client_metadata: { 'x-codex-turn-metadata': { turn_id: 'active' } },
    input: [user('one'), codex('active', [inputText('task')], ['user.text']),
      { type: 'function_call_output', output: [inputImage()] }, user('follow-up')],
  }
  assert.deepEqual(states(inspect(body).images), [['tool', 0, true]])
})

test('adjacent Codex notices are not tasks but text following them is real input', () => {
  const notice = '# AGENTS.md instructions for /app\n<INSTRUCTIONS>rules</INSTRUCTIONS>\n<environment_context>cwd</environment_context>'
  const body = { input: [
    user(notice), user([inputImage()]), user(notice + '\ncontinue'),
    { type: 'function_call_output', output: [inputImage()] },
    { ...user('context only'), [metadataKey]: { content_item_kinds: ['user.environment_context'] } },
  ] }
  assert.deepEqual(states(inspect(body).images), [['user', 1, true], ['tool', 0, true]])
})

test('compaction is detected only on the request, not from history, settings, prompts or tool arguments', () => {
  const input = [user('one'), user([inputImage()]), user('describe compaction_trigger and /responses/compact')]
  for (const [body, ctx] of [
    [{ input }, { path: '/v1/responses/compact?mode=test' }],
    [{ input: [...input, { type: 'compaction_trigger' }] }],
    [{ input, client_metadata: { 'x-codex-turn-metadata': { compaction: { implementation: 'responses' } } } }],
    [{ input, client_metadata: { 'x-codex-turn-metadata': '{"request_kind":"compaction"}' } }],
  ]) {
    const result = inspect(body, ctx)
    assert.equal(result.compact, true)
    assert.deepEqual(states(result.images), [['user', 1, true]])
  }
  const normal = inspect({
    client_metadata: { 'x-codex-turn-metadata': '{"compaction":null,"turn_id":"normal"}' },
    context_management: [{ type: 'compaction', compact_threshold: 500 }],
    input: [...input, { type: 'compaction', encrypted_content: 'summary' },
      { type: 'function_call', arguments: { type: 'compaction_trigger' } }],
  }, { path: '/v1/responses' })
  assert.equal(normal.compact, false)
  assert.deepEqual(states(normal.images), [['user', 1, false]])
})

test('explicit rereading is scoped to the current real user request', () => {
  const messages = [user('root'), user([chatImage()]), { role: 'tool', content: [chatImage()] }]
  for (const text of ['请再看一下之前的截图', '重新读取原图', '回看上一张图', 'Re-read the original image', 'Look at the screenshot again']) {
    const body = { messages: [...messages, user(text), { role: 'assistant', content: 'working' }] }
    assert.deepEqual(states(inspect(body).images), [['user', 1, true], ['tool', 1, true]], text)
  }
  const body = { messages: [...messages, user('重新查看之前的截图'), user('继续写代码'),
    { role: 'tool', content: 'look at the previous screenshot' }, { role: 'assistant', content: '再读原图' }] }
  assert.deepEqual(states(inspect(body).images), [['user', 2, false], ['tool', 2, false]])
})

test('skips files, URLs, non-image data, malformed base64 and unrelated nesting', () => {
  const inputs = [
    { messages: [user(['https://example.invalid/a.png', 'file:///test', 'data:text/plain;base64,YWJj',
      'data:image/png,raw', 'data:image/png;base64,', 'data:image/png;base64,a=b=', 'data:image/png;base64,abc?']
      .map(url => ({ type: 'image_url', image_url: { url } })))] },
    { input: [user([{ type: 'input_image', file_id: 'file' }, { type: 'input_file', file_data: uri }]),
      { type: 'function_call', role: 'user', content: [inputImage()], arguments: [inputImage()] },
      { type: 'function_call_output', output: JSON.stringify([inputImage()]) },
      { type: 'message', role: 'developer', content: [inputImage()] }] },
    { system: [anthropicImage()], messages: [user([{ type: 'image', source: { type: 'url', url: uri } },
      { type: 'document', source: anthropicImage().source }, { type: 'tool_use', input: [anthropicImage()] }])] },
    { systemInstruction: { parts: [geminiImage()] }, contents: [{ role: 'user', parts: [
      { fileData: { fileUri: uri } }, { inlineData: { mimeType: 'audio/wav', data } },
      { functionCall: { args: { parts: [geminiImage()] } } }, { functionResponse: { response: { parts: [geminiImage()] } } },
    ] }] },
    undefined, null, { input: 'hi' }, { messages: [null, {}, user([null, 'text'])] },
    { contents: [{ parts: [{ inlineData: 5 }] }], client_metadata: { 'x-codex-turn-metadata': '{bad' } },
  ]
  for (const body of inputs) {
    const before = structuredClone(body)
    assert.deepEqual(inspect(body), { compact: false, images: [] })
    assert.deepEqual(body, before)
  }
})

test('plain chat data URLs expose only base64 and keep the original URL shape on replacement', () => {
  const body = { messages: [user([{ type: 'image_url', image_url: 'data:image/jpeg;base64,YW\nJj' }])] }
  const [image] = inspect(body).images
  assert.equal(image.data, 'YWJj')
  assert.equal(image.mime, 'image/jpeg')
  image.replace(data, 'image/png')
  assert.equal(body.messages[0].content[0].image_url, uri)
})

test('Gemini media accompanying a function response stays in the tool turn', () => {
  const body = { contents: [
    { role: 'user', parts: [geminiImage()] },
    { role: 'user', parts: [{ functionResponse: { name: 'screen', response: { ok: true } } }, geminiImage()] },
    { role: 'user', parts: [{ text: 'next' }] },
  ] }
  assert.deepEqual(states(inspect(body).images), [['user', 1, true], ['tool', 1, false]])
})

test('a real message beside an Anthropic tool result still starts a turn', () => {
  const body = { messages: [
    user([anthropicImage()]),
    user([{ type: 'tool_result', tool_use_id: 'one', content: [anthropicImage()] },
      { type: 'text', text: 'next' }, anthropicImage()]),
  ] }
  assert.deepEqual(states(inspect(body).images), [['user', 1, true], ['tool', 0, true], ['user', 0, true]])
})

test('Codex paired kinds preserve their vocabulary and unknown markers stay untouched', () => {
  const body = { input: [user('root'),
    codex('middle', [inputImage(), inputImage(), inputImage()], ['image', 'input_image', 'unknown.image']),
    user('latest'),
  ] }
  const { images } = inspect(body)
  assert.deepEqual(states(images), [['user', 1, false], ['user', 1, false], ['user', 1, true]])
  for (const image of images) image.omit('skip')
  assert.deepEqual(body.input[1][metadataKey].content_item_kinds, ['text', 'input_text', 'unknown.image'])
})

test('host query and actual user requests can ask for originals without treating generation as rereading', () => {
  const body = { input: [user('first'), user([inputImage()]), user('continue')] }
  assert.equal(inspect(body, { query: '请查看原图再回答' }).images[0].protected, true)
  for (const text of ['Generate an image again', '重新生成一张图', 'update the screenshot path', '检查图片上传逻辑']) {
    body.input[2] = user(text)
    assert.equal(inspect(body).images[0].protected, false, text)
  }
})
