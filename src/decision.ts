import type { ReviewSettings, Verdict } from './policy.js'

export type ReviewNote = { en: string; zh: string }
type Refusal = { kind: 'ask' | 'block' | 'rework'; note: ReviewNote; failed?: boolean; cause?: 'threshold' | 'timeout' | 'invalid-response' | 'error' }
export type Decision =
  | { kind: 'allow' }
  | { kind: 'cancel' }
  | Refusal

// Reviewer text is untrusted. Suppress the whole sentence if it appears to
// quote credentials, a provider payload or multiline output.
function explanation(text?: string): string {
  if (!text || /[\p{Cc}\p{Cf}]|-----BEGIN|https?:\/\/|[a-z0-9+/_=-]{30,}/iu.test(text)) return ''
  if (/(?:sk|ghp|github_pat|xox[baprs])[-_]|(?:bearer|basic)\s+\S+|(?:password|passwd|secret|token|api[ _-]?key|credential|authorization|cookie|signature|密码|密钥|令牌)["']?(?:\s|[:=：为])/iu.test(text)) return ''
  return Array.from(text.trim()).slice(0, 200).join('')
}

/** Risk limits precede every fallback, including the circuit breaker.
 * Older reviewers can still use deny for a fixable low-risk request or
 * for a medium-risk action lacking clear authorization. */
export function decide(verdict: Verdict, priorReworks: number, settings: ReviewSettings): Exclude<Decision, { kind: 'cancel' }> {
  const { risk, decision } = verdict
  const prohibited = risk === 'critical' || (risk === 'high' && decision !== 'ask')
  if (!prohibited && decision === 'allow') return { kind: 'allow' }

  const rework = !prohibited && (decision === 'rework' || (decision === 'deny' && risk === 'low'))
  const limit = rework && priorReworks + 1 >= settings.denialThreshold
  const zhRisk = { low: '低', medium: '中', high: '高', critical: '超高' }[risk]
  const reason = explanation(verdict.reason)
  const zh = prohibited ? '审批模型禁止此操作'
    : limit ? '本轮已连续打回 ' + (priorReworks + 1) + ' 次，触发熔断'
    : rework ? '请改用更安全的方案' : '审批模型无法确定是否可以执行'
  const en = prohibited ? 'The reviewer blocked this action'
    : limit ? 'The reviewer requested a safer approach ' + (priorReworks + 1) + ' times in a row'
    : rework ? 'The reviewer requested a safer approach' : 'The reviewer needs a decision'
  return {
    kind: prohibited ? 'block' : rework && !limit ? 'rework' : settings.onDeny === 'ask-user' ? 'ask' : 'block',
    ...(limit ? { cause: 'threshold' as const } : {}),
    note: {
      en: en + ' (' + risk + ' risk).' + (reason ? ' ' + reason : ''),
      zh: zh + '（' + zhRisk + '风险）。' + reason,
    },
  }
}

/** Never forward provider error text, which can include headers and bodies. */
export function reviewFailure(error: unknown, settings: ReviewSettings, timedOut: boolean): Refusal {
  const text = error instanceof Error ? error.message : ''
  const cause = timedOut ? 'timeout' : /^reviewer answer /.test(text) ? 'invalid-response' : 'error'
  const note = cause === 'timeout'
    ? { en: 'The reviewer timed out after ' + settings.timeoutSeconds + 's.', zh: '审批模型响应超时。' }
    : cause === 'invalid-response'
      ? { en: 'Invalid review response.', zh: '审批模型返回的结果无法解析。' }
      : { en: 'The reviewer could not complete this review.', zh: '审批模型未能完成审查。' }
  return { kind: settings.onError === 'ask-user' ? 'ask' : 'block', note, cause, failed: true }
}

/** A rejection never authorizes retrying the same effect via another tool. */
export function instruction(kind: 'rework' | 'block'): string {
  return kind === 'rework'
    ? 'Use a materially safer approach within the existing authorization, such as narrowing the scope or avoiding sensitive data. Do not retry the same action or bypass this denial.'
    : 'Stop this operation. Do not retry it or work around the denial. Explain the limitation or continue with independent work.'
}

export function feedback(tool: string, decision: Refusal): string {
  const heading = decision.failed ? 'Auto review of tool "' + tool + '" failed.' : 'Auto review rejected tool "' + tool + '".'
  return heading + ' ' + decision.note.en + ' ' + instruction(decision.kind === 'rework' ? 'rework' : 'block')
}
