/**
 * 【仅限早期版本坏档】修复：给 plugin:ctx-editor/op 记录补上 ignorable: true
 *
 * 注意：当前版本（>= 0.3）已不再向会话日志写入 plugin:ctx-editor/op 事件，
 * 正常会话无需运行本工具。仅用于修复早期 0.1/0.2 版本因缺 ignorable 标记
 * 而被 DSH 拒绝加载的历史日志文件。运行前请自行备份原文件。
 *
 * 背景：插件误用了 session.append()，写出的自定义事件缺少 ignorable 标记，
 * 导致 DSH 加载时以 "unknown event type" 拒绝整个会话。
 *
 * 本脚本只做一件事：给这些事件的信封补 `ignorable: true`。
 * 不改 data、不改 seq、不改任何其他事件的字节。
 *
 * 用法：
 *   node repair_ignorable.mjs <session.v4.jsonl.zstd> [--apply]
 */
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'

const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
const PLUGIN_PREFIX = 'plugin:ctx-editor'

const file = process.argv[2]
const apply = process.argv.includes('--apply')

// ---------- 1. 切帧 ----------
const buf = fs.readFileSync(file)
const offsets = []
for (let i = buf.indexOf(MAGIC, 0); i !== -1; i = buf.indexOf(MAGIC, i + 4)) offsets.push(i)

const frames = []
for (let k = 0; k < offsets.length; k++) {
  const start = offsets[k]
  const end = k + 1 < offsets.length ? offsets[k + 1] : buf.length
  const text = zlib.zstdDecompressSync(buf.subarray(start, end)).toString('utf8')
  const rows = text.split('\n')
  const trailing = rows.at(-1) === ''
  if (trailing) rows.pop()
  frames.push({ index: k, rows, trailing })
}

console.log(`帧数=${frames.length}  首帧行数=${frames[0].rows.length}`)

// ---------- 2. 解析并统计 ----------
let total = 0
let needRepair = 0
const repaired = []

for (const frame of frames) {
  frame.rows = frame.rows.map(row => {
    if (!row) return row
    let event
    try { event = JSON.parse(row) } catch { return row }
    if (event.type === 'session') return row
    total += 1

    if (typeof event.type !== 'string' || !event.type.startsWith(PLUGIN_PREFIX)) return row
    if (event.ignorable === true) return row

    needRepair += 1
    repaired.push({ seq: event.seq, type: event.type })
    // 只补信封字段，data 原样
    const next = { ...event, ignorable: true }
    return JSON.stringify(next)
  })
}

console.log(`事件数=${total}`)
console.log(`需要修复的 plugin 记录=${needRepair}`)
for (const r of repaired) console.log(`  seq=${r.seq}  ${r.type}`)

if (needRepair === 0) {
  console.log('\n没有需要修复的记录。')
  process.exit(0)
}

// ---------- 3. 重建 ----------
const rebuilt = frames.map(f => {
  const body = f.rows.join('\n') + (f.trailing ? '\n' : '')
  return zlib.zstdCompressSync(Buffer.from(body, 'utf8'))
})
const out = Buffer.concat(rebuilt)
console.log(`\n重建：${buf.length}B -> ${out.length}B，${rebuilt.length} 帧`)

// ---------- 4. 写临时文件 + 复验 ----------
const dir = path.dirname(file)
const tmp = path.join(dir, `.repair-${Date.now()}.zstd`)
fs.writeFileSync(tmp, out)

try {
  const check = fs.readFileSync(tmp)
  const checkOffsets = []
  for (let i = check.indexOf(MAGIC, 0); i !== -1; i = check.indexOf(MAGIC, i + 4)) checkOffsets.push(i)
  if (checkOffsets.length !== frames.length) throw new Error(`帧数不匹配 ${checkOffsets.length} vs ${frames.length}`)

  let c = 0
  let firstRows = -1
  let stillMissing = 0
  for (let k = 0; k < checkOffsets.length; k++) {
    const start = checkOffsets[k]
    const end = k + 1 < checkOffsets.length ? checkOffsets[k + 1] : check.length
    const rows = zlib.zstdDecompressSync(check.subarray(start, end)).toString('utf8').split('\n')
    if (rows.at(-1) === '') rows.pop()
    if (k === 0) firstRows = rows.length
    for (const row of rows) {
      if (!row) continue
      const ev = JSON.parse(row)
      if (ev.type === 'session') continue
      if (ev.seq !== c) throw new Error(`seq 不连续：期望 ${c} 得到 ${ev.seq}`)
      c += 1
      if (typeof ev.type === 'string' && ev.type.startsWith(PLUGIN_PREFIX) && ev.ignorable !== true) stillMissing += 1
    }
  }
  if (firstRows !== 1) throw new Error(`首帧有 ${firstRows} 行，必须是 1`)
  if (c !== total) throw new Error(`事件数不符：${c} vs ${total}`)
  if (stillMissing > 0) throw new Error(`仍有 ${stillMissing} 条缺标记`)
  console.log(`✓ 复验通过：${c} 条事件连续、首帧 1 行、所有 plugin 记录都有 ignorable`)

  if (!apply) {
    console.log('\n[dry-run] 未替换原文件')
  } else {
    fs.renameSync(tmp, file)
    console.log(`\n✓ 已替换：${file}`)
  }
} finally {
  if (fs.existsSync(tmp)) fs.unlinkSync(tmp)
}
