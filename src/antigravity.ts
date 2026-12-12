import { clip, type Verdict } from './policy.js'

interface ReviewNote { en: string; zh: string }

interface NativeDetails {
  rawInput: Record<string, unknown>
  locations?: Record<string, unknown>[]
}

export interface NativeApproval {
  details: NativeDetails
  cwd?: string
  workspaceRoot?: string
  showReview(note: ReviewNote): void
}

interface NativeRegistry {
  get(request: object): unknown
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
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
    }
  } catch {
    // Provider absent, reloading or incompatible: use the ordinary approval path.
    return
  }
}

/** Preserve structured arguments. Show the command and target before any
 * large file content, and mark omissions instead of silently dropping them. */
export function nativeArguments(details: NativeDetails, limit: number): unknown {
  if (JSON.stringify(details).length <= limit) return details
  const priority = (key: string) => /^(?:command(?:_?line)?|cwd|.*path|target_?file|.*directory)$/i.test(key) ? 0 : 1
  const entries = Object.entries(details.rawInput).sort(([a], [b]) => priority(a) - priority(b))
  const rawInput: Record<string, unknown> = Object.create(null)
  let budget = limit
  for (const [key, value] of entries) {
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

// Reviewer text is untrusted. Suppress the whole sentence if it appears to
// quote credentials, a provider payload or multiline output.
function explanation(text?: string): string {
  if (!text || /[\p{Cc}\p{Cf}]|-----BEGIN|https?:\/\/|[a-z0-9+/_=-]{30,}/iu.test(text)) return ''
  if (/(?:sk|ghp|github_pat|xox[baprs])[-_]|(?:bearer|basic)\s+\S+|(?:password|passwd|secret|token|api[ _-]?key|credential|authorization|cookie|signature|密码|密钥|令牌)["']?(?:\s|[:=：为])/iu.test(text)) return ''
  return Array.from(text.trim()).slice(0, 200).join('')
}

export function denialNote(verdict: Verdict): ReviewNote {
  const risk = { low: '低', medium: '中', high: '高' }[verdict.risk]
  const reason = explanation(verdict.reason)
  return {
    en: 'The reviewer declined this action (' + verdict.risk + ' risk).' + (reason ? ' ' + reason : ''),
    zh: '审批模型拒绝了此调用（' + risk + '风险）。' + reason,
  }
}

/** Never forward provider error text, which can include headers and bodies. */
export function failureNote(error: unknown): ReviewNote {
  const text = error instanceof Error ? error.message : ''
  if (/^reviewer timed out after /.test(text)) return { en: 'The reviewer timed out.', zh: '审批模型响应超时。' }
  if (/^reviewer answer /.test(text)) return { en: 'Invalid review response.', zh: '审批模型返回的结果无法解析。' }
  return { en: 'The reviewer could not complete this review.', zh: '审批模型未能完成审查。' }
}
