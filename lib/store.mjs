import {randomUUID} from 'node:crypto'
import {lstatSync, mkdirSync, readdirSync, renameSync, writeFileSync, unlinkSync} from 'node:fs'
import {join} from 'node:path'
import {clamp} from './policy.mjs'

const Engine = globalThis.Bun ? (await import('bun:sqlite')).Database : (await import('node:sqlite')).DatabaseSync
const day = 86400000
const mib = 1048576

function summarizeLegacy(event) {
  const {ts,agent,provider,model,input,output,count,omitted,resized,sim} = event
  const sources = {}
  for (const image of event.images) {
    if (!['user','assistant','tool'].includes(image.source)) continue
    const source = sources[image.source] ??= {count:0,input:0}
    source.count++
    source.input += image.bytes
  }
  return {ts,agent,provider,model,input,output,count,omitted,resized,sim,sources,
    size:Math.floor(input * 3 / 4),estimated:true}
}

function removeLegacyPreviews(page) {
  const folder = join(page,'originals')
  const stat = lstatSync(folder,{throwIfNoEntry:false})
  if (!stat?.isDirectory() || stat.isSymbolicLink()) return
  for (const file of readdirSync(folder,{withFileTypes:true})) {
    if (file.isFile() && /^[0-9a-f]{16}\.(png|jpg|webp)$/.test(file.name)) unlinkSync(join(folder,file.name))
  }
}

export class Store {
  constructor(root, page) {
    mkdirSync(root, {recursive: true, mode: 0o700})
    this.page = page
    this.recent = new Map()
    this.generation = 0
    this.statements = new Map()
    this.db = new Engine(join(root, 'visionflow.sqlite'))
    this.db.exec(`
      PRAGMA busy_timeout=120;
      PRAGMA auto_vacuum=INCREMENTAL;
      PRAGMA journal_mode=WAL;
      PRAGMA secure_delete=ON;
      PRAGMA synchronous=NORMAL;
      CREATE TABLE IF NOT EXISTS info (name TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY, ts INTEGER, event TEXT NOT NULL);
    `)
    if (this.statement("SELECT 1 FROM sqlite_master WHERE type='table' AND name IN ('seen','cache')").get()) this.migrate()
    this.clearAt = Number(this.statement('SELECT value FROM info WHERE name=?').get('cleared')?.value || 0)
    this.lastCleanup = 0
  }

  migrate() {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const update = this.statement('UPDATE events SET event=? WHERE id=?')
      for (const row of this.statement('SELECT id,event FROM events').all()) {
        const event = JSON.parse(row.event)
        if (Array.isArray(event.images)) update.run(JSON.stringify(summarizeLegacy(event)),row.id)
      }
      removeLegacyPreviews(this.page)
      this.db.exec("DROP TABLE IF EXISTS cache; DROP TABLE IF EXISTS seen; DELETE FROM info WHERE name='salt'; COMMIT")
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  prepare(options, now) {
    const clear = options.clearBefore <= now ? clamp(options.clearBefore, 0, now, 0) : 0
    const reset = clear > this.clearAt
    if (reset || now - this.lastCleanup > 3600000) {
      const cutoff = now - 30 * day
      if (reset) {
        this.recent.clear()
        this.generation++
        this.db.exec('DELETE FROM events')
        this.statement('INSERT OR REPLACE INTO info VALUES (?,?)').run('cleared',String(clear))
        this.clearAt = clear
      }
      this.statement('DELETE FROM events WHERE ts < ?').run(cutoff)
      this.lastCleanup = now
      this.db.exec('PRAGMA incremental_vacuum(1024); PRAGMA wal_checkpoint(PASSIVE);')
      this.snapshot()
    }
  }

  record(event) {
    if (event.ts <= this.clearAt) return
    let id
    this.db.exec('BEGIN IMMEDIATE')
    try {
      id = Number(this.statement('INSERT INTO events(ts,event) VALUES (?,?)').run(event.ts,JSON.stringify(event)).lastInsertRowid)
      this.db.exec('DELETE FROM events WHERE id <= (SELECT MAX(id)-2000 FROM events)')
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
    this.schedule()
    return id
  }

  attach(row,prompt) {
    const result = this.statement("UPDATE events SET event=json_set(event,'$.prompt',json(?)) WHERE id=? AND ts=? AND json_type(event,'$.prompt') IS NULL").run(JSON.stringify(prompt),row.id,row.ts)
    if (!result.changes) return false
    this.schedule()
    return true
  }

  schedule() {
    if (this.pending) return
    this.pending = setTimeout(() => {
      this.pending = null
      try { this.snapshot() } catch {}
    }, 650)
    this.pending.unref?.()
  }

  snapshot() {
    const events = []
    let length = 0
    for (const row of this.statement('SELECT event FROM events ORDER BY id DESC LIMIT 2000').iterate()) {
      length += Buffer.byteLength(row.event)
      if (length > 4 * mib) break
      events.push(JSON.parse(row.event))
    }
    const data = {version:2, generated:Date.now(), events}
    const temporary = join(this.page,randomUUID()+'.tmp')
    try {
      writeFileSync(temporary, 'window.VF_DATA = '+JSON.stringify(data).replaceAll('<','\\u003c')+';\n', {flag:'wx',mode:0o600})
      renameSync(temporary,join(this.page,'metrics.js'))
    } finally {
      try { unlinkSync(temporary) } catch {}
    }
  }

  statement(sql) {
    if (!this.statements.has(sql)) this.statements.set(sql,this.db.prepare(sql))
    return this.statements.get(sql)
  }

  close() {
    clearTimeout(this.pending)
    for (const statement of this.statements.values()) statement.finalize?.()
    this.statements.clear()
    this.db.close()
  }
}
