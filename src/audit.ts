import { createHash, randomUUID } from 'node:crypto'
import { constants, mkdirSync, lstatSync, openSync, closeSync, fstatSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Decision } from './decision.js'
import type { RequestKind, Verdict } from './policy.js'

// Nothing from the command, model prose, error payload or session title is a
// log field. Even plugin-defined tool names and external ids can contain data.
const knownTools = new Set([
  'bash', 'pwsh', 'read', 'write', 'edit', 'glob', 'grep', 'run_code', 'plugin_manager',
  'read_file', 'write_file', 'edit_file', 'run_command', 'manage_task', 'search_web', 'generate_image',
])
const ref = (id: string) => createHash('sha256').update(id).digest('hex').slice(0, 16)
type Session = { id: string }
type Outcome = 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'
type ReviewRecord = {
  id: string
  time: string
  session: string
  kind: RequestKind
  tool: string
  decision: Exclude<Decision['kind'], 'cancel'>
  source: 'model' | 'threshold' | 'timeout' | 'invalid-response' | 'error'
  risk?: Verdict['risk']
  verdict?: Verdict['decision']
  durationMs: number
  outcome?: Outcome
}

const labels = { allow: '模型放行', rework: '打回', block: '拒绝', ask: '转人工' }
const outcomes = { 'allowed-once': '放行一次', rejected: '拒绝', cancelled: '取消', unavailable: '不可用' }

export class ReviewAudit {
  private readonly directory = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'logs', 'dsh-auto-review')
  private readonly recent = new WeakMap<Session, ReviewRecord[]>()
  private warned = false

  constructor(private readonly warn: () => void) {}

  record(session: Session, kind: RequestKind, name: string, started: number,
    decision: ReviewRecord['decision'], source: ReviewRecord['source'], verdict?: Verdict): ReviewRecord {
    const entry: ReviewRecord = {
      id: randomUUID(), time: new Date().toISOString(), session: ref(session.id),
      kind, tool: knownTools.has(name) ? name : 'other-' + ref(name),
      decision, source, risk: verdict?.risk, verdict: verdict?.decision,
      durationMs: Math.max(0, Date.now() - started),
    }
    const rows = this.recent.get(session) ?? []
    rows.push(entry)
    if (rows.length > 20) rows.shift()
    this.recent.set(session, rows)
    this.append({ event: 'review', ...entry })
    return entry
  }

  async handoff(entry: ReviewRecord, next: () => Promise<Outcome>): Promise<Outcome> {
    try {
      const outcome = await next()
      entry.outcome = Object.hasOwn(outcomes, outcome) ? outcome : 'unavailable'
      return outcome
    } finally {
      this.append({ event: 'handoff', id: entry.id, session: entry.session, time: new Date().toISOString(),
        outcome: entry.outcome ?? 'unavailable' })
    }
  }

  summary(session: Session): string {
    const records = this.recent.get(session) ?? []
    return records.map(r => [
      r.time, r.tool, labels[r.decision], r.risk, r.source, r.durationMs + 'ms',
      r.outcome && '→ ' + outcomes[r.outcome],
    ].filter(Boolean).join(' · ')).join('\n') || '当前会话暂无审查记录。'
  }

  // Small, bounded local journal. Do not let a full disk affect a decision.
  private append(row: object): void {
    try {
      mkdirSync(this.directory, { recursive: true, mode: 0o700 })
      if (!lstatSync(this.directory).isDirectory()) throw new Error()
      const file = join(this.directory, 'decisions.jsonl')
      const prior = lstatSync(file, { throwIfNoEntry: false })
      if (prior && (!prior.isFile() || prior.nlink !== 1)) throw new Error()
      if (prior && prior.size >= 2 * 1024 * 1024) renameSync(file, file + '.1')
      const fd = openSync(file, constants.O_APPEND | constants.O_WRONLY | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0), 0o600)
      try {
        const stat = fstatSync(fd)
        if (!stat.isFile() || stat.nlink !== 1) throw new Error()
        writeFileSync(fd, JSON.stringify({ v: 1, ...row }) + '\n')
      } finally { closeSync(fd) }
      this.warned = false
    } catch {
      if (!this.warned) this.warn()
      this.warned = true
    }
  }
}
