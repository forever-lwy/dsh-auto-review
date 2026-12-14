import { clip, isActionBody, type RecentAction } from './policy.js'
import type { ReviewNote } from './decision.js'

interface NativeDetails {
  rawInput: Record<string, unknown>
  locations?: Record<string, unknown>[]
}

export interface NativeApproval {
  details: NativeDetails
  cwd?: string
  workspaceRoot?: string
  showReview(note: ReviewNote): void
  /** Antigravity 0.9.2+ can distinguish a safer alternative from a hard stop. */
  reportDenial?(kind: 'rework' | 'block'): void
}

interface NativeRegistry {
  get(request: object): unknown
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

const nativeNames = new Set(['read_file', 'write_file', 'edit_file', 'run_command', 'manage_task', 'search_web', 'generate_image'])
const statuses = new Set(['pending', 'in_progress', 'approved', 'denied', 'completed', 'failed', 'refused', 'cancelled'])
const operations = new Set(['read', 'write', 'edit', 'copy', 'copy-with-metadata', 'move', 'delete', 'chmod'])
const issues = new Set(['permission-denied', 'read-only', 'not-found', 'already-exists'])

function safePath(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 240
    && /^(?:[a-z]:[\\/])?[\p{L}\p{N}._() +/\\-]+$/iu.test(value) && /[\\/.]/.test(value)
    && !/(?:^|[/\\])\.(?![/\\]|\.[/\\])|[/\\]{2}|^[- ]| $/.test(value)
    && !/(?:^|[/\\_.-])(?:ssh|auth|key|env|shadow)(?:[/\\_.-]|$)/i.test(value)
    && !/password|passwd|secret|credential|token|api[_-]?key|authorization|cookie|signature|private|bearer|密钥|密码|令牌|凭据|(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|AIza)|[a-z0-9_]{40,}|\.(?:pem|p12|pfx|key|kdbx)$/i.test(value)
}

/**
 * Read only the provider's bounded metadata. The notice body can include document
 * contents, shell output, or even forged "approval:" lines. Never parse it.
 * Older notices have only the tool and lifecycle status in their display label.
 */
export function nativeHistory(source: unknown): RecentAction | undefined {
  if (!record(source) || source.kind !== 'agy-native-tool' || source.form !== 'notice'
    || typeof source.summary !== 'string' || source.summary.length > 100) return
  const [name, status, ...extra] = source.summary.split(' · ')
  if (extra.length || !nativeNames.has(name) || !statuses.has(status)) return
  const action: RecentAction = { name, origin: 'antigravity-native', status }
  const detail = source.review
  if (!record(detail) || detail.v !== 1 || detail.tool !== name || detail.status !== status) return action
  const { approval, exitCode, issue, paths, uploadName, operations: hints } = detail
  if (approval === 'approved' || approval === 'denied' || approval === 'cancelled') action.approval = approval
  if (safePath(uploadName) && !/[/\\]/.test(uploadName)) action.uploadName = uploadName
  if (Array.isArray(paths)) {
    const accepted = paths.slice(0, 4).filter(safePath)
    if (accepted.length) action.paths = accepted
  }
  if (Array.isArray(hints)) {
    const accepted = hints.slice(0, 8).filter(item => typeof item === 'string' && operations.has(item))
    if (accepted.length) action.operations = accepted
  }
  if (approval !== 'denied' && approval !== 'cancelled' && status !== 'denied' && status !== 'refused' && status !== 'cancelled') {
    if (name === 'run_command' && approval === 'approved' && typeof exitCode === 'number' && Number.isSafeInteger(exitCode)) action.exitCode = exitCode
    if (typeof issue === 'string' && issues.has(issue)) action.issue = issue
  }
  return action
}

/** Only the provider can associate the exact live request with its metadata.
 * A tool name or a reason copied into an ordinary ask proves nothing. */
export function nativeApproval(
  request: { toolName: string; callId?: string; reason?: string },
  lookup: () => NativeRegistry | undefined,
): NativeApproval | undefined {
  if (request.callId !== undefined || !request.reason || /^escalate sandbox to /.test(request.reason)) return
  try {
    const meta = lookup()?.get(request)
    if (!record(meta) || !Object.isFrozen(meta) || meta.toolName !== request.toolName
      || typeof meta.details !== 'string' || !request.reason.endsWith(meta.details)
      || typeof meta.showReview !== 'function'
      || (meta.cwd !== undefined && typeof meta.cwd !== 'string')
      || (meta.workspaceRoot !== undefined && typeof meta.workspaceRoot !== 'string')) return
    const details: unknown = JSON.parse(meta.details)
    if (!record(details) || !record(details.rawInput) || !Object.keys(details.rawInput).length
      || Object.keys(details).some(key => key !== 'rawInput' && key !== 'locations')
      || (details.locations !== undefined && (!Array.isArray(details.locations) || !details.locations.every(record)))) return
    return {
      details: { rawInput: details.rawInput, locations: details.locations },
      cwd: meta.cwd, workspaceRoot: meta.workspaceRoot,
      showReview: meta.showReview as NativeApproval['showReview'],
      reportDenial: typeof meta.reportDenial === 'function' ? meta.reportDenial as NativeApproval['reportDenial'] : undefined,
    }
  } catch {
    // Provider absent, reloading or incompatible: use the ordinary approval path.
    return
  }
}

/** The entire current command or script gets its own budget. In particular,
 * neither a long preceding description nor JSON escaping may consume it. */
export function nativeArguments(details: NativeDetails, limit: number): unknown {
  const entries = Object.entries(details.rawInput)
  const context = entries.filter(([key]) => !isActionBody(key))
  if (JSON.stringify({ rawInput: Object.fromEntries(context), locations: details.locations }).length <= limit) return details
  const priority = (key: string) => /^(?:command(?:_?line)?|cwd|.*path|target_?file|.*directory)$/i.test(key) ? 0 : 1
  const rawInput: Record<string, unknown> = Object.create(null)
  for (const [key, value] of entries) if (isActionBody(key)) rawInput[key] = value
  let budget = limit
  for (const [key, value] of context.sort(([a], [b]) => priority(a) - priority(b))) {
    budget -= key.length + 4
    if (budget <= 0) break
    const text = typeof value === 'string' ? value : JSON.stringify(value)
    rawInput[key] = text.length <= budget ? value : clip(text, budget)
    budget -= text.length
  }
  const encoded = JSON.stringify(details.locations)
  const locations = encoded?.length > limit ? clip(encoded, limit) : details.locations
  return { rawInput, locations, truncated: true }
}
