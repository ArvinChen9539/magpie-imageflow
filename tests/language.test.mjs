import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import '../page/i18n.js'

const read = file => readFileSync(new URL('../' + file, import.meta.url), 'utf8')
const english = globalThis.imageFlowLabels('en-US')
const chinese = globalThis.imageFlowLabels('zh-CN')

test('Magpie Discover has a matching icon and searchable summaries in both languages', () => {
  const { magpie } = JSON.parse(read('package.json'))
  const terms = {
    zh: [magpie.page.titles.zh, '图片流量', '图片压缩', '提示词缓存'],
    en: ['image traffic', 'image compression', 'prompt cache']
  }
  for (const [language, keywords] of Object.entries(terms)) {
    const summary = magpie.summary[language]
    assert.ok(Buffer.byteLength(summary) <= 300)
    assert.doesNotMatch(summary, /[\p{Cc}\p{Cf}]/u)
    for (const keyword of keywords) assert.ok(summary.toLowerCase().includes(keyword), keyword)
  }
  const svg = read(magpie.page.icon).replaceAll('\r\n', '\n')
  assert.equal(magpie.icon, 'data:image/svg+xml;base64,' + Buffer.from(svg).toString('base64'))
})

test('both languages cover dashboard labels and use the same placeholders', () => {
  const placeholders = value => (value.match(/\{\d+\}/g) || []).sort()
  for (const [key, value] of Object.entries(english)) {
    assert.ok(value && chinese[key], key)
    assert.doesNotMatch(value, /\p{Script=Han}/u, key)
    assert.deepEqual(placeholders(value), placeholders(chinese[key]), key)
  }
  const html = read('page/index.html')
  const script = read('page/app.js')
  const references = [
    ...html.matchAll(/data-(?:i18n|aria-label|placeholder)="(\w+)"/g),
    ...script.matchAll(/(?:labels\.|message\(')(\w+)/g)
  ]
  for (const [, key] of references) assert.ok(Object.hasOwn(english, key), key)
  for (const [, view] of html.matchAll(/data-view="(\w+)"/g)) {
    assert.ok(english[view] && english[view + 'Hint'], view)
  }
})

test('each README links to screenshots in the matching language', () => {
  for (const [file, suffix] of [['README.md', '-en'], ['README.zh-CN.md', '']]) {
    const markdown = read(file)
    for (const view of ['overview', 'impact', 'simulation']) {
      const path = 'docs/screenshots/' + view + suffix + '.png'
      assert.ok(markdown.includes('](' + path + ')'), path)
      assert.equal(readFileSync(new URL('../' + path, import.meta.url)).readUInt32BE(), 0x89504e47)
    }
  }
})
