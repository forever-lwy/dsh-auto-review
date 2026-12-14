/**
 * Codex-style access control: the sandbox and the approval mechanism are two
 * independent choices.
 *
 * - Sandbox (the native `sandbox/mode` knob): read-only, workspace-write or
 *   full access. A tool may require wider access before execution, or an
 *   agent may request it explicitly, including after a sandbox denial.
 * - Approval: who answers such a request.
 *   - ask:   the user, as before (native policy `ask`).
 *   - model: a reviewer model answers first; it sits at the front of the
 *            `approval/request` answerer chain, so it decides sandbox
 *            escalations and every other approval question. It can ask
 *            the agent to rework a plan, block it or defer to the user.
 *   - never: nothing is asked; requests are rejected (native policy `never`).
 *
 * Full access has nothing to escalate, so by default every tool call that is
 * not on the exempt list goes through the approval mode there (`gateScope`):
 * full access + ask = you approve each call, full access + model = the model
 * reviews each call, full access + never = no checks.
 *
 * The approval mode is recorded as a `permission/preset` selection named
 * `dsh-auto-review:<mode>`; the native policy carries ask/never. Removing the
 * plugin leaves model-mode sessions on `ask`, so they fall back to the user.
 */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-session-projection'
import type {} from '@deepseek-ai/dsh-tools'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-user-approval'
import type {} from '@deepseek-ai/dsh-permission-presets'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import type {} from '@deepseek-ai/dsh-working-directory'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import z from '@deepseek-ai/schemastery'
import { z as zod } from 'zod'
import {
  APPROVAL_MODES, DEFAULT_SETTINGS, EMPTY_STATE, FALLBACKS, GATE_SCOPES, LIMITS, SANDBOX_MODES,
  applyAccessEvent, deriveAccess, gateApplies, isFresh, markerOf, policyFor, readSettings,
  type AccessState, type AccessView, type ApprovalMode, type EscalationContext, type KnobDefaults, type RequestKind,
  type ReviewSettings, type SandboxMode, type Verdict,
} from './policy.js'
import { askReviewer, buildInput, routeFor, type SessionLike } from './reviewer.js'
import { nativeApproval, nativeArguments, type NativeApproval } from './antigravity.js'
import { ReviewAudit } from './audit.js'
import { decide, feedback, instruction, reviewFailure, type Decision } from './decision.js'
import { modelInfoRequestSchema, remoteInfo, SERVICE, type ReviewerModelInfo, type ReviewerModels } from './remote.js'

export * from './policy.js'
export { collectFacts, buildInput, routeFor, askReviewer } from './reviewer.js'

export const name = 'dsh-auto-review'
export const inject = ['sessions', 'sessionProjections', 'approval', 'llm', 'shell', 'permissionPresets', 'typert']

/** Session projection published to the browser (`useProjection`). */
export const PROJECTION_KEY = 'dshAccessReview'
/** Structured error for a final reviewer denial. */
export const DENIED_CODE = 'ACCESS_REVIEW_DENIED'

declare module '@deepseek-ai/dsh-session-projection' {
  interface SessionProjectionStateMap {
    dshAccessReview: AccessState
  }
}

const d = DEFAULT_SETTINGS
const sandboxSchema = z.union(SANDBOX_MODES as SandboxMode[])
/** Every field is volatile: settings edits apply to the next request without a remount. */
export const Config = z.object({
  defaultSandbox: sandboxSchema.default(d.defaultSandbox).volatile().description('新会话的沙箱：read-only / workspace-write / danger-full-access'),
  defaultApproval: z.union(APPROVAL_MODES as ApprovalMode[]).default(d.defaultApproval).volatile().description('新会话的审批方式：ask（每次问我）/ model（模型审批）/ never（从不审批）'),
  reviewerProvider: z.string().default(d.reviewerProvider).volatile().description('审批模型的提供方；留空则使用会话当前模型'),
  reviewerModel: z.string().default(d.reviewerModel).volatile().description('审批模型 ID；与提供方一起设置'),
  reviewerReasoning: z.string().default(d.reviewerReasoning).volatile().description('审批模型的推理强度 ID；留空用模型默认值'),
  gateScope: z.union(GATE_SCOPES as string[]).default(d.gateScope).volatile().description('逐次把关：off（只审批沙箱提权）/ full-access（完全权限下每次工具调用）/ always（任何沙箱下每次工具调用）'),
  exemptTools: z.array(z.string()).default([...d.exemptTools]).volatile().description('不做逐次把关的只读工具'),
  onDeny: z.union(FALLBACKS as string[]).default(d.onDeny).volatile().description('模型拿不准或触发熔断时：ask-user（转给我决定）/ reject（直接拒绝）'),
  denialThreshold: z.natural().min(LIMITS.denialThreshold[0]).max(LIMITS.denialThreshold[1]).default(d.denialThreshold).volatile().description('同一轮连续打回几次后触发熔断'),
  onError: z.union(FALLBACKS as string[]).default(d.onError).volatile().description('模型出错或超时时：ask-user / reject'),
  timeoutSeconds: z.natural().min(LIMITS.timeoutSeconds[0]).max(LIMITS.timeoutSeconds[1]).default(d.timeoutSeconds).volatile().description('单次审查超时（秒）'),
  historyMessages: z.natural().max(LIMITS.historyMessages[1]).default(d.historyMessages).volatile().description('提供给审批模型的最近用户消息条数'),
  recentActions: z.natural().max(LIMITS.recentActions[1]).default(d.recentActions).volatile().description('提供给审批模型的最近工具调用条数'),
  maxTextChars: z.natural().min(LIMITS.maxTextChars[0]).max(LIMITS.maxTextChars[1]).default(d.maxTextChars).volatile().description('单段上下文最大字符数，待审命令和脚本完整保留'),
  extraPolicy: z.string().default(d.extraPolicy).volatile().description('附加审查规则（追加到审批模型的系统提示）'),
  logDecisions: z.boolean().default(d.logDecisions).volatile().description('在宿主日志中记录每次审查结论'),
})

const stateSchema = zod.object({
  preset: zod.string().nullable(),
  marker: zod.enum(['ask', 'model', 'never']).nullable(),
  sandbox: zod.enum(['read-only', 'workspace-write', 'danger-full-access']).nullable(),
  policy: zod.enum(['ask', 'never']).nullable(),
  seeded: zod.boolean(),
  started: zod.boolean(),
}).strict()
const viewSchema = zod.object({
  sandbox: zod.enum(['read-only', 'workspace-write', 'danger-full-access']),
  approval: zod.enum(['ask', 'model', 'never']),
  builtinAuto: zod.boolean(),
})

interface AgentLike {
  id?: string
  inject?(message: ReturnType<typeof createUserMessage>): void
  session: SessionLike & { append(type: string, data: unknown): unknown }
}
interface ExecLike {
  callId: string
  name: string
  arguments: unknown
  host?: { readonly id: string; readonly cwd?: string }
  agent?: AgentLike
  parent?: unknown
  signal: AbortSignal
}
type PreDecision = { kind: 'allow' } | { kind: 'cancel' } | { kind: 'deny'; reason: string; info?: unknown }
  | { kind: 'ask'; reason?: string; displayReason?: { en: string; [locale: string]: string } }
interface ApprovalRequestLike {
  agent?: AgentLike
  toolName: string
  callId?: string
  reason?: string
  signal?: AbortSignal
}
type Outcome = 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'

/** Compare the original parsed arguments, never clipped text or a model's justification. */
function operationKey(exec: ExecLike): string | undefined {
  const args = exec.arguments
  if (!args || typeof args !== 'object' || Array.isArray(args)) return
  const entries = Object.entries(args).filter(([key]) => key !== 'sandbox_permissions' && key !== 'justification')
  entries.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
  return JSON.stringify([exec.host?.id, exec.host?.cwd, entries])
}

function escalationContext(exec: ExecLike, denied: ReadonlyMap<string, string>): EscalationContext | undefined {
  const args = exec.arguments
  if (!args || typeof args !== 'object' || Array.isArray(args)) return
  if (!Object.hasOwn(args, 'sandbox_permissions')) return 'tool-required'
  const previous = denied.get(exec.name)
  return previous !== undefined && previous === operationKey(exec) ? 'retry' : 'explicit'
}

/** Shell denials arrive as structured successful tool results. Never parse stdout. */
function shellDenied(name: string, value: unknown): boolean {
  if (name !== 'bash' && name !== 'pwsh') return false
  const sandbox = (value as { sandbox?: { denied?: boolean; runnerFailed?: boolean } } | null)?.sandbox
  return sandbox?.denied === true && !sandbox.runnerFailed
}

const SANDBOX_ALIASES: Record<string, SandboxMode> = {
  'read-only': 'read-only', readonly: 'read-only', ro: 'read-only', read: 'read-only', 只读: 'read-only',
  'workspace-write': 'workspace-write', workspace: 'workspace-write', ws: 'workspace-write', write: 'workspace-write', 工作区: 'workspace-write',
  'danger-full-access': 'danger-full-access', full: 'danger-full-access', 'full-access': 'danger-full-access', 完全: 'danger-full-access',
}
const APPROVAL_ALIASES: Record<string, ApprovalMode> = {
  ask: 'ask', user: 'ask', 询问: 'ask',
  model: 'model', auto: 'model', review: 'model', 模型: 'model',
  never: 'never', none: 'never', off: 'never', 不审批: 'never',
}

/** Parse `/access` arguments: any order, any subset. */
/**
 * The two knob write paths, inlined (their rc.5 implementations are exactly
 * one append each) so the Host half only imports packages other installed
 * plugins already load from the running DSH.
 */
function setSandboxMode(session: { append(type: string, data: unknown): unknown }, mode: SandboxMode): void {
  session.append('sandbox/mode', { mode })
}
function setApprovalPolicy(session: { append(type: string, data: unknown): unknown }, policy: 'ask' | 'never'): void {
  session.append('approval/policy', { policy })
}

export function parseAccessArgs(raw: string): { sandbox?: SandboxMode; approval?: ApprovalMode; unknown: string[] } {
  const result: { sandbox?: SandboxMode; approval?: ApprovalMode; unknown: string[] } = { unknown: [] }
  for (const token of raw.trim().toLowerCase().split(/[\s,，/+·]+/).filter(Boolean)) {
    if (SANDBOX_ALIASES[token]) result.sandbox = SANDBOX_ALIASES[token]
    else if (APPROVAL_ALIASES[token]) result.approval = APPROVAL_ALIASES[token]
    else result.unknown.push(token)
  }
  return result
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Remote used by the settings page to offer reviewer models. */
export class AccessReviewService extends TypertRemoteService {
  constructor(ctx: Context) {
    super(ctx, SERVICE)
  }

  @Remote
  async models(request: unknown, signal: AbortSignal): Promise<ReviewerModels> {
    void request // the gateway matches wire fields to these parameter names; keep it "request"
    const llm = (this.ctx as any).llm
    const providers = (llm.listProviders?.() ?? []) as { id: string; name: string }[]
    return {
      providers: await Promise.all(providers.map(async provider => {
        try {
          signal.throwIfAborted()
          const models = await llm.listModels(provider.id) as { id: string; name?: string }[]
          return { provider: provider.id, name: provider.name || provider.id, models: models.map(model => ({ id: model.id, name: model.name || model.id })) }
        } catch (error) {
          return { provider: provider.id, name: provider.name || provider.id, models: [], error: errorText(error) }
        }
      })),
    }
  }

  @Remote
  async modelInfo(request: unknown, signal: AbortSignal): Promise<ReviewerModelInfo> {
    const parsed = modelInfoRequestSchema.safeParse(request)
    if (!parsed.success) throw new RemoteError('gateway/bad-request', '参数无效。', {})
    try {
      const info = await (this.ctx as any).llm.resolveModelInfo(parsed.data.provider, parsed.data.model, signal)
      const efforts = (info?.reasoning?.efforts ?? []) as { id: string; name: string }[]
      return { efforts: efforts.map(effort => ({ id: String(effort.id), name: effort.name || String(effort.id) })), defaultEffort: info?.reasoning?.defaultEffort ?? null }
    } catch {
      return { efforts: [], defaultEffort: null }
    }
  }
}

export interface Internals {
  /** Replace the reviewer call (tests). */
  review?: (input: ReturnType<typeof buildInput>, settings: ReviewSettings, signal: AbortSignal) => Promise<Verdict>
}

export async function apply(ctx: Context, config: Record<string, unknown> = {}, internals: Internals = {}): Promise<void> {
  const c = ctx as any
  const audit = new ReviewAudit(() => ctx.logger.warn('access-review: unable to append redacted audit log'))
  type RecordEntry = ReturnType<ReviewAudit['record']>
  const settings = () => readSettings(config)
  const defaults = (): KnobDefaults => ({
    sandbox: (c.shell?.sandboxMode as SandboxMode | undefined) ?? 'workspace-write',
    policy: c.approval?.config?.policy === 'never' ? 'never' : 'ask',
  })

  // 0.2.2 registration is asynchronous; its handle is the supported reader
  // (the registry-level stateOf(session, key) is deprecated and untyped).
  const accessProjection = await c.sessionProjections.register({
    key: PROJECTION_KEY,
    stateVersion: 1,
    stateSchema,
    init: () => EMPTY_STATE,
    apply: applyAccessEvent,
    wire: { viewSchema, view: (state: AccessState) => deriveAccess(state, defaults()) },
  })

  const stateOf = (session: SessionLike): AccessState =>
    (accessProjection.stateOf(session) as AccessState | undefined) ?? EMPTY_STATE

  /** Effective access; a delegated child without its own choice follows its parent's model review. */
  const accessOf = (session: SessionLike): AccessView => {
    const state = stateOf(session)
    const view = deriveAccess(state, defaults())
    if (view.approval === 'ask' && state.marker === null && session.header.origin === 'subagent' && session.header.parentSession) {
      const parent = c.sessions.get?.(session.header.parentSession) as SessionLike | undefined
      if (parent !== undefined && deriveAccess(stateOf(parent), defaults()).approval === 'model') return { ...view, approval: 'model' }
    }
    return view
  }

  /** Switch one live session. Returns what is in effect afterwards. */
  const switchAccess = (agent: AgentLike, sandbox: SandboxMode, approval: ApprovalMode): AccessView => {
    const session = agent.session
    const state = stateOf(session)
    const view = deriveAccess(state, defaults())
    if (sandbox !== view.sandbox) setSandboxMode(session, sandbox)
    if (approval !== view.approval || view.builtinAuto) session.append('permission/preset', { preset: markerOf(approval) })
    const policy = policyFor(approval)
    if (policy !== (state.policy ?? defaults().policy)) c.approval.setPolicy(agent, policy)
    return deriveAccess(stateOf(session), defaults())
  }

  // New top-level sessions start with the configured defaults. 0.2.2 rejects
  // appends during session/created; the built-in preset service pins its
  // default on agent/created (prepended), and this listener runs after it.
  ctx.on('agent/created' as never, (({ agent }: { agent: AgentLike }) => {
    const session = agent.session
    if (session.header.origin === 'subagent') return
    const state = stateOf(session)
    if (!isFresh(state)) return
    const wanted = settings()
    try {
      if (wanted.defaultSandbox !== (state.sandbox ?? defaults().sandbox)) setSandboxMode(session, wanted.defaultSandbox)
      const policy = policyFor(wanted.defaultApproval)
      if (policy !== (state.policy ?? defaults().policy)) setApprovalPolicy(session, policy)
      session.append('permission/preset', { preset: markerOf(wanted.defaultApproval) })
    } catch (error) {
      ctx.logger.warn('access-review: could not apply new-session defaults: %s', errorText(error))
    }
  }) as never)

  // ---------------------------------------------------------------------
  // Review plumbing

  const lifecycle = new AbortController()
  let closing = false
  const active = new Set<Promise<unknown>>()
  // The same call id can appear in independent sessions. Keep arguments,
  // handoffs and corrective feedback only for the live execution.
  interface LiveCall {
    exec: ExecLike
    denied: Map<string, string>
    handoff?: { reason: string; entry: RecordEntry }
    feedback?: string
  }
  interface Turn {
    reworks: number
    calls: Map<string, LiveCall>
    pendingReset?: LiveCall
    /** Last sandbox-denied operation per tool, for reviewer context only. */
    denied: Map<string, string>
  }
  const turns = new WeakMap<SessionLike, Turn>()
  const turnOf = (session: SessionLike): Turn => {
    let turn = turns.get(session)
    if (!turn) {
      turn = { reworks: 0, calls: new Map(), denied: new Map() }
      turns.set(session, turn)
    }
    return turn
  }
  ctx.on('session/event', (session, event) => {
    if (event.type === 'turn/start' || event.type === 'turn/end') turns.delete(session)
    const turn = turns.get(session)
    if (!turn) return
    const accessChanged = event.type === 'permission/preset' || event.type === 'approval/policy' || event.type === 'sandbox/mode'
    if (accessChanged) turn.reworks = 0
    if (accessChanged || event.type === 'working-directory/change' || event.type === 'workspace-root/change') {
      // In-flight calls keep their original map, so late results cannot cross scopes.
      turn.denied = new Map()
    }
  })

  async function review(kind: RequestKind, agent: AgentLike, access: AccessView, current: ReviewSettings, detail: {
    reason?: string; tool?: { name: string; arguments: unknown }; callId?: string; signal?: AbortSignal; native?: NativeApproval
    escalation?: EscalationContext
  }): Promise<Exclude<Decision, { kind: 'cancel' }> & { entry: RecordEntry } | { kind: 'cancel' }> {
    const started = Date.now()
    const turn = turnOf(agent.session)
    const timeout = AbortSignal.timeout(current.timeoutSeconds * 1000)
    const signal = AbortSignal.any([lifecycle.signal, timeout, ...(detail.signal ? [detail.signal] : [])])
    const run = (async () => {
      let cwd = detail.native ? detail.native.cwd : agent.session.header.cwd
      const workingDirectory = detail.native ? undefined : c.get?.('workingDirectory')
      if (workingDirectory?.ensure) {
        try { cwd = await workingDirectory.ensure(agent, signal) } catch { /* keep the header cwd */ }
      }
      signal.throwIfAborted()
      const input = buildInput({
        kind, session: agent.session, sandbox: access.sandbox, cwd,
        reason: detail.reason, tool: detail.tool, callId: detail.callId,
      }, current)
      if (detail.native) input.workspaceRoot = detail.native.workspaceRoot
      if (detail.escalation) input.escalation = detail.escalation
      if (internals.review) return internals.review(input, current, signal)
      return askReviewer(c.llm, routeFor(agent.session, current), current, input, signal)
    })()
    const tracked = run.finally(() => active.delete(tracked))
    active.add(tracked)
    const cancelled = () => lifecycle.signal.aborted || detail.signal?.aborted || turns.get(agent.session) !== turn
    const tool = detail.tool?.name ?? ''
    try {
      const verdict = await tracked
      if (cancelled()) return { kind: 'cancel' }
      timeout.throwIfAborted()
      const result = decide(verdict, turn.reworks, current)
      const source = result.kind === 'allow' ? 'model' : result.cause ?? 'model'
      const entry = audit.record(agent.session, kind, tool, started, result.kind, source, verdict)
      // A tool admitted at the first gate can still request an escalation.
      // Defer the reset until it finishes, unless a newer verdict supersedes it.
      if (kind === 'tool-call' && result.kind === 'allow' && detail.callId !== undefined) {
        turn.pendingReset = turn.calls.get(detail.callId)
      } else {
        delete turn.pendingReset
        turn.reworks = result.kind === 'rework' ? turn.reworks + 1 : 0
      }
      if (current.logDecisions || result.kind !== 'allow') {
        ctx.logger.info('access-review: %s %s %s (%s, %s) %s', result.kind, kind, entry.tool, verdict.risk, verdict.decision, entry.id)
      }
      return { ...result, entry }
    } catch (error) {
      if (cancelled()) return { kind: 'cancel' }
      const failure = reviewFailure(error, current, timeout.aborted)
      delete turn.pendingReset
      turn.reworks = 0
      const source = failure.cause ?? 'error'
      const entry = audit.record(agent.session, kind, tool, started, failure.kind, source)
      ctx.logger.warn('access-review: reviewer failed for %s: %s', entry.tool, source)
      return { ...failure, entry }
    }
  }

  const display = (zh: string, en: string) => ({ en, zh })

  // Per-call gate. Let other policies veto first.
  const disposeGate = ctx.on('tools/pre-execute' as never, (async (exec: ExecLike, next: () => Promise<PreDecision>): Promise<PreDecision> => {
    const agent = exec.agent
    if (agent === undefined || closing) return next()
    const turn = turnOf(agent.session)
    const call: LiveCall = { exec, denied: turn.denied }
    turn.calls.set(exec.callId, call)
    const current = settings()
    const access = accessOf(agent.session)
    if (!gateApplies(access, current, { name: exec.name, inner: exec.parent !== undefined })) return next()
    const downstream = await next()
    if (downstream.kind !== 'allow') return downstream
    if (access.approval === 'ask') {
      return {
        kind: 'ask',
        reason: `access-review: tool "${exec.name}" requires approval under ${access.sandbox}`,
        displayReason: display(`调用 ${exec.name} 需要你的批准。`, `Calling ${exec.name} needs your approval.`),
      }
    }
    const decision = await review('tool-call', agent, access, current, {
      tool: { name: exec.name, arguments: exec.arguments }, callId: exec.callId, signal: exec.signal,
    })
    if (exec.signal.aborted || lifecycle.signal.aborted || decision.kind === 'cancel') return { kind: 'cancel' }
    if (decision.kind === 'allow') return downstream
    if (decision.kind === 'ask') {
      const reason = `access-review: "${exec.name}" ${decision.note.en}`
      call.handoff = { reason, entry: decision.entry }
      return { kind: 'ask', reason, displayReason: decision.note }
    }
    return {
      kind: 'deny', reason: feedback(exec.name, decision),
      info: { name: 'AccessReviewDeniedError', code: DENIED_CODE, reason: decision.note.en },
    }
  }) as never, { prepend: true } as never)

  // Model answerer for every approval question (sandbox escalations, other
  // plugins' asks). Prepended ahead of the user's own answerer.
  const disposeAnswerer = ctx.on('approval/request' as never, (async (req: ApprovalRequestLike, next: () => Promise<Outcome>): Promise<Outcome> => {
    const agent = req.agent
    if (agent === undefined || closing) return next()
    const live = req.callId === undefined ? undefined : turns.get(agent.session)?.calls.get(req.callId)
    const call = live?.exec.name === req.toolName ? live : undefined
    if (call?.handoff !== undefined && call.handoff.reason === req.reason) {
      const { entry } = call.handoff
      delete call.handoff
      return audit.handoff(entry, next)
    }
    const access = accessOf(agent.session)
    if (access.builtinAuto || access.approval !== 'model') return next()
    const current = settings()
    const native = nativeApproval(req, () => c.get?.('antigravityNativeApprovals'))
    const kind: RequestKind = native ? 'antigravity-native'
      : /^escalate sandbox to /.test(req.reason ?? '') ? 'sandbox-escalation' : 'approval-request'
    if (call) delete call.feedback
    const decision = await review(kind, agent, access, current, {
      ...(native ? { native } : { reason: req.reason }),
      escalation: kind === 'sandbox-escalation' && call ? escalationContext(call.exec, call.denied) : undefined,
      tool: { name: req.toolName, arguments: native ? nativeArguments(native.details, current.maxTextChars) : call?.exec.arguments },
      callId: req.callId, signal: req.signal,
    })
    if (req.signal?.aborted || lifecycle.signal.aborted || decision.kind === 'cancel') return 'cancelled'
    if (decision.kind === 'allow') return 'allowed-once'
    if (decision.kind === 'ask') {
      // The provider owns the localized displayReason. Keep the original
      // request, audit pair and cancellation signal on the same waterfall.
      try { native?.showReview(decision.note) } catch { /* presentation cannot change the decision */ }
      return audit.handoff(decision.entry, next)
    }
    if (call) call.feedback = feedback(req.toolName, decision)
    else if (native) {
      try { native.reportDenial?.(decision.kind) } catch { /* older providers just see rejected */ }
    } else {
      // Standalone questions have no tool result to annotate. This source
      // is excluded from USER_MESSAGES and cannot authorize future actions.
      try {
        agent.inject?.(createUserMessage({
          source: { kind: 'user-approval' },
          content: [{ type: 'text', text: 'Automatic review rejected the requested action. ' + instruction(decision.kind) }],
        }))
      } catch { /* a closing agent cannot receive further instructions */ }
    }
    return 'rejected'
  }) as never, { prepend: true } as never)

  // rc.5 attributes all rejected approvals to the user. Correct both model
  // content and nested tool errors, only for our own rejected execution.
  ctx.on('tools/post-execute', async (exec, result, next) => {
    const downstream = await next()
    const call = exec.agent && turns.get(exec.agent.session)?.calls.get(exec.callId)
    if (!call?.feedback || call.exec !== exec || exec.signal.aborted || !result.isError
      || downstream.kind !== 'accept' || downstream.content !== undefined || downstream.value !== undefined) return downstream
    const info = result.error.info
    if (info?.code !== 'APPROVAL_REJECTED' && info?.code !== 'SANDBOX_ESCALATION_REJECTED') return downstream
    return {
      kind: 'block', info, feedback: [{ type: 'text', text: call.feedback }],
      additionalContexts: [...result.additionalContexts ?? [], ...downstream.additionalContexts ?? []],
    }
  }, { prepend: true })

  ctx.on('tools/result', (exec, result) => {
    const turn = exec.agent && turns.get(exec.agent.session)
    const call = turn?.calls.get(exec.callId)
    if (!turn || call?.exec !== exec) return
    if (turn.pendingReset === call) {
      delete turn.pendingReset
      if (!exec.signal.aborted) turn.reworks = 0
    }
    turn.calls.delete(exec.callId)
    const denied = result.isError
      ? result.error.info?.code === 'FS_SANDBOX_DENIED' || result.error.info?.code === 'SANDBOX_DENIED'
      : shellDenied(exec.name, result.value)
    if (denied || call.denied.has(exec.name)) {
      const key = operationKey(exec)
      if (key !== undefined && denied && !exec.signal.aborted) call.denied.set(exec.name, key)
      else if (key === call.denied.get(exec.name)) call.denied.delete(exec.name)
    }
  })

  // `/access [sandbox] [approval]`: the composer control's write path, also typed by hand.
  ctx.inject(['commands'], (scoped: Context) => {
    scoped.effect(() => (scoped as any).commands.register({
      definitionId: 'dsh-auto-review',
      name: 'access',
      description: 'Switch the sandbox (read-only / workspace-write / full) and the approval mode (ask / model / never) independently',
      input: { hint: '<read-only|workspace-write|full> <ask|model|never> | log' },
      handler: ({ agent, rawInput }: { agent: AgentLike; rawInput: string }) => {
        if (rawInput.trim() === 'log') return { kind: 'success', text: audit.summary(agent.session) }
        const view = accessOf(agent.session)
        const args = parseAccessArgs(rawInput)
        if (args.unknown.length > 0) return { kind: 'error', text: `unknown option "${args.unknown.join(' ')}" (sandbox: read-only, workspace-write, full; approval: ask, model, never)` }
        if (args.sandbox === undefined && args.approval === undefined) {
          return { kind: 'success', text: `sandbox ${view.sandbox}, approval ${view.builtinAuto ? 'built-in auto review' : view.approval}` }
        }
        const next = switchAccess(agent, args.sandbox ?? view.sandbox, args.approval ?? (view.builtinAuto ? 'model' : view.approval))
        return { kind: 'success', text: `sandbox ${next.sandbox}, approval ${next.approval}` }
      },
    }), 'access-review: /access command')
  })

  ctx.typert.remotes.register(remoteInfo)
  new AccessReviewService(ctx)

  ctx.effect(() => async () => {
    closing = true
    disposeGate()
    disposeAnswerer()
    lifecycle.abort(new Error('dsh-auto-review disposed'))
    await Promise.allSettled([...active])
  }, 'access-review: stop reviews')
}
