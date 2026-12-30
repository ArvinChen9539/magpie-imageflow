import {fileURLToPath} from 'node:url'
import {homedir} from 'node:os'
import {join} from 'node:path'
import {Store} from './lib/store.mjs'
import {processImages} from './lib/engine.mjs'
import {finish} from './lib/impact.mjs'

let store
export function onResponse(reply,ctx) {
  finish(store,ctx,reply)
}

export async function onRequest(body,ctx) {
  if (!['local','magpie-key'].includes(ctx.origin)) return
  try {
    store ??= new Store(join(homedir(),'.cache','magpie-visionflow'), fileURLToPath(new URL('./page/',import.meta.url)))
    return await processImages(body,ctx,store)
  } catch {
    ctx.report?.('unavailable')
  }
}
