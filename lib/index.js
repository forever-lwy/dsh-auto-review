var __runInitializers = (this && this.__runInitializers) || function (thisArg, initializers, value) {
    var useValue = arguments.length > 2;
    for (var i = 0; i < initializers.length; i++) {
        value = useValue ? initializers[i].call(thisArg, value) : initializers[i].call(thisArg);
    }
    return useValue ? value : void 0;
};
var __esDecorate = (this && this.__esDecorate) || function (ctor, descriptorIn, decorators, contextIn, initializers, extraInitializers) {
    function accept(f) { if (f !== void 0 && typeof f !== "function") throw new TypeError("Function expected"); return f; }
    var kind = contextIn.kind, key = kind === "getter" ? "get" : kind === "setter" ? "set" : "value";
    var target = !descriptorIn && ctor ? contextIn["static"] ? ctor : ctor.prototype : null;
    var descriptor = descriptorIn || (target ? Object.getOwnPropertyDescriptor(target, contextIn.name) : {});
    var _, done = false;
    for (var i = decorators.length - 1; i >= 0; i--) {
        var context = {};
        for (var p in contextIn) context[p] = p === "access" ? {} : contextIn[p];
        for (var p in contextIn.access) context.access[p] = contextIn.access[p];
        context.addInitializer = function (f) { if (done) throw new TypeError("Cannot add initializers after decoration has completed"); extraInitializers.push(accept(f || null)); };
        var result = (0, decorators[i])(kind === "accessor" ? { get: descriptor.get, set: descriptor.set } : descriptor[key], context);
        if (kind === "accessor") {
            if (result === void 0) continue;
            if (result === null || typeof result !== "object") throw new TypeError("Object expected");
            if (_ = accept(result.get)) descriptor.get = _;
            if (_ = accept(result.set)) descriptor.set = _;
            if (_ = accept(result.init)) initializers.unshift(_);
        }
        else if (_ = accept(result)) {
            if (kind === "field") initializers.unshift(_);
            else descriptor[key] = _;
        }
    }
    if (target) Object.defineProperty(target, contextIn.name, descriptor);
    done = true;
};
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol';
import z from '@deepseek-ai/schemastery';
import { z as zod } from 'zod';
import { APPROVAL_MODES, DEFAULT_SETTINGS, EMPTY_STATE, FALLBACKS, GATE_SCOPES, LIMITS, SANDBOX_MODES, applyAccessEvent, deriveAccess, gateApplies, isFresh, markerOf, policyFor, readSettings, } from './policy.js';
import { askReviewer, buildInput, routeFor } from './reviewer.js';
import { nativeApproval, nativeArguments } from './antigravity.js';
import { ReviewAudit } from './audit.js';
import { decide, feedback, instruction, reviewFailure } from './decision.js';
import { modelInfoRequestSchema, remoteInfo, SERVICE } from './remote.js';
export * from './policy.js';
export { collectFacts, buildInput, routeFor, askReviewer } from './reviewer.js';
export const name = 'dsh-auto-review';
export const inject = ['sessions', 'sessionProjections', 'approval', 'llm', 'shell', 'permissionPresets', 'typert'];
/** Session projection published to the browser (`useProjection`). */
export const PROJECTION_KEY = 'dshAccessReview';
/** Structured error for a final reviewer denial. */
export const DENIED_CODE = 'ACCESS_REVIEW_DENIED';
const d = DEFAULT_SETTINGS;
const sandboxSchema = z.union(SANDBOX_MODES);
/** Every field is volatile: settings edits apply to the next request without a remount. */
export const Config = z.object({
    defaultSandbox: sandboxSchema.default(d.defaultSandbox).volatile().description('新会话的沙箱：read-only / workspace-write / danger-full-access'),
    defaultApproval: z.union(APPROVAL_MODES).default(d.defaultApproval).volatile().description('新会话的审批方式：ask（每次问我）/ model（模型审批）/ never（从不审批）'),
    reviewerProvider: z.string().default(d.reviewerProvider).volatile().description('审批模型的提供方；留空则使用会话当前模型'),
    reviewerModel: z.string().default(d.reviewerModel).volatile().description('审批模型 ID；与提供方一起设置'),
    reviewerReasoning: z.string().default(d.reviewerReasoning).volatile().description('审批模型的推理强度 ID；留空用模型默认值'),
    gateScope: z.union(GATE_SCOPES).default(d.gateScope).volatile().description('逐次把关：off（只审批沙箱提权）/ full-access（完全权限下每次工具调用）/ always（任何沙箱下每次工具调用）'),
    exemptTools: z.array(z.string()).default([...d.exemptTools]).volatile().description('不做逐次把关的只读工具'),
    onDeny: z.union(FALLBACKS).default(d.onDeny).volatile().description('模型拿不准或触发熔断时：ask-user（转给我决定）/ reject（直接拒绝）'),
    denialThreshold: z.natural().min(LIMITS.denialThreshold[0]).max(LIMITS.denialThreshold[1]).default(d.denialThreshold).volatile().description('同一轮连续打回几次后触发熔断'),
    onError: z.union(FALLBACKS).default(d.onError).volatile().description('模型出错或超时时：ask-user / reject'),
    timeoutSeconds: z.natural().min(LIMITS.timeoutSeconds[0]).max(LIMITS.timeoutSeconds[1]).default(d.timeoutSeconds).volatile().description('单次审查超时（秒）'),
    historyMessages: z.natural().max(LIMITS.historyMessages[1]).default(d.historyMessages).volatile().description('提供给审批模型的最近用户消息条数'),
    recentActions: z.natural().max(LIMITS.recentActions[1]).default(d.recentActions).volatile().description('提供给审批模型的最近工具调用条数'),
    maxTextChars: z.natural().min(LIMITS.maxTextChars[0]).max(LIMITS.maxTextChars[1]).default(d.maxTextChars).volatile().description('单段上下文最大字符数，待审命令和脚本完整保留'),
    extraPolicy: z.string().default(d.extraPolicy).volatile().description('附加审查规则（追加到审批模型的系统提示）'),
    logDecisions: z.boolean().default(d.logDecisions).volatile().description('在宿主日志中记录每次审查结论'),
});
const stateSchema = zod.object({
    preset: zod.string().nullable(),
    marker: zod.enum(['ask', 'model', 'never']).nullable(),
    sandbox: zod.enum(['read-only', 'workspace-write', 'danger-full-access']).nullable(),
    policy: zod.enum(['ask', 'never']).nullable(),
    seeded: zod.boolean(),
    started: zod.boolean(),
}).strict();
const viewSchema = zod.object({
    sandbox: zod.enum(['read-only', 'workspace-write', 'danger-full-access']),
    approval: zod.enum(['ask', 'model', 'never']),
    builtinAuto: zod.boolean(),
});
/** Compare the original parsed arguments, never clipped text or a model's justification. */
function operationKey(exec) {
    const args = exec.arguments;
    if (!args || typeof args !== 'object' || Array.isArray(args))
        return;
    const entries = Object.entries(args).filter(([key]) => key !== 'sandbox_permissions' && key !== 'justification');
    entries.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
    return JSON.stringify([exec.host?.id, exec.host?.cwd, entries]);
}
function escalationContext(exec, denied) {
    const args = exec.arguments;
    if (!args || typeof args !== 'object' || Array.isArray(args))
        return;
    if (!Object.hasOwn(args, 'sandbox_permissions'))
        return 'tool-required';
    const previous = denied.get(exec.name);
    return previous !== undefined && previous === operationKey(exec) ? 'retry' : 'explicit';
}
/** Shell denials arrive as structured successful tool results. Never parse stdout. */
function shellDenied(name, value) {
    if (name !== 'bash' && name !== 'pwsh')
        return false;
    const sandbox = value?.sandbox;
    return sandbox?.denied === true && !sandbox.runnerFailed;
}
const SANDBOX_ALIASES = {
    'read-only': 'read-only', readonly: 'read-only', ro: 'read-only', read: 'read-only', 只读: 'read-only',
    'workspace-write': 'workspace-write', workspace: 'workspace-write', ws: 'workspace-write', write: 'workspace-write', 工作区: 'workspace-write',
    'danger-full-access': 'danger-full-access', full: 'danger-full-access', 'full-access': 'danger-full-access', 完全: 'danger-full-access',
};
const APPROVAL_ALIASES = {
    ask: 'ask', user: 'ask', 询问: 'ask',
    model: 'model', auto: 'model', review: 'model', 模型: 'model',
    never: 'never', none: 'never', off: 'never', 不审批: 'never',
};
/** Parse `/access` arguments: any order, any subset. */
/**
 * The two knob write paths, inlined (their rc.5 implementations are exactly
 * one append each) so the Host half only imports packages other installed
 * plugins already load from the running DSH.
 */
function setSandboxMode(session, mode) {
    session.append('sandbox/mode', { mode });
}
function setApprovalPolicy(session, policy) {
    session.append('approval/policy', { policy });
}
export function parseAccessArgs(raw) {
    const result = { unknown: [] };
    for (const token of raw.trim().toLowerCase().split(/[\s,，/+·]+/).filter(Boolean)) {
        if (SANDBOX_ALIASES[token])
            result.sandbox = SANDBOX_ALIASES[token];
        else if (APPROVAL_ALIASES[token])
            result.approval = APPROVAL_ALIASES[token];
        else
            result.unknown.push(token);
    }
    return result;
}
function errorText(error) {
    return error instanceof Error ? error.message : String(error);
}
/** Remote used by the settings page to offer reviewer models. */
let AccessReviewService = (() => {
    let _classSuper = TypertRemoteService;
    let _instanceExtraInitializers = [];
    let _models_decorators;
    let _modelInfo_decorators;
    return class AccessReviewService extends _classSuper {
        static {
            const _metadata = typeof Symbol === "function" && Symbol.metadata ? Object.create(_classSuper[Symbol.metadata] ?? null) : void 0;
            _models_decorators = [Remote];
            _modelInfo_decorators = [Remote];
            __esDecorate(this, null, _models_decorators, { kind: "method", name: "models", static: false, private: false, access: { has: obj => "models" in obj, get: obj => obj.models }, metadata: _metadata }, null, _instanceExtraInitializers);
            __esDecorate(this, null, _modelInfo_decorators, { kind: "method", name: "modelInfo", static: false, private: false, access: { has: obj => "modelInfo" in obj, get: obj => obj.modelInfo }, metadata: _metadata }, null, _instanceExtraInitializers);
            if (_metadata) Object.defineProperty(this, Symbol.metadata, { enumerable: true, configurable: true, writable: true, value: _metadata });
        }
        constructor(ctx) {
            super(ctx, SERVICE);
            __runInitializers(this, _instanceExtraInitializers);
        }
        async models(request, signal) {
            void request; // the gateway matches wire fields to these parameter names; keep it "request"
            const llm = this.ctx.llm;
            const providers = (llm.listProviders?.() ?? []);
            return {
                providers: await Promise.all(providers.map(async (provider) => {
                    try {
                        signal.throwIfAborted();
                        const models = await llm.listModels(provider.id);
                        return { provider: provider.id, name: provider.name || provider.id, models: models.map(model => ({ id: model.id, name: model.name || model.id })) };
                    }
                    catch (error) {
                        return { provider: provider.id, name: provider.name || provider.id, models: [], error: errorText(error) };
                    }
                })),
            };
        }
        async modelInfo(request, signal) {
            const parsed = modelInfoRequestSchema.safeParse(request);
            if (!parsed.success)
                throw new RemoteError('gateway/bad-request', '参数无效。', {});
            try {
                const info = await this.ctx.llm.resolveModelInfo(parsed.data.provider, parsed.data.model, signal);
                const efforts = (info?.reasoning?.efforts ?? []);
                return { efforts: efforts.map(effort => ({ id: String(effort.id), name: effort.name || String(effort.id) })), defaultEffort: info?.reasoning?.defaultEffort ?? null };
            }
            catch {
                return { efforts: [], defaultEffort: null };
            }
        }
    };
})();
export { AccessReviewService };
export async function apply(ctx, config = {}, internals = {}) {
    const c = ctx;
    const audit = new ReviewAudit(() => ctx.logger.warn('access-review: unable to append redacted audit log'));
    const settings = () => readSettings(config);
    const defaults = () => ({
        sandbox: c.shell?.sandboxMode ?? 'workspace-write',
        policy: c.approval?.config?.policy === 'never' ? 'never' : 'ask',
    });
    // 0.2.2 registration is asynchronous; its handle is the supported reader
    // (the registry-level stateOf(session, key) is deprecated and untyped).
    const accessProjection = await c.sessionProjections.register({
        key: PROJECTION_KEY,
        stateVersion: 1,
        stateSchema,
        init: () => EMPTY_STATE,
        apply: applyAccessEvent,
        wire: { viewSchema, view: (state) => deriveAccess(state, defaults()) },
    });
    const stateOf = (session) => accessProjection.stateOf(session) ?? EMPTY_STATE;
    /** Effective access; a delegated child without its own choice follows its parent's model review. */
    const accessOf = (session) => {
        const state = stateOf(session);
        const view = deriveAccess(state, defaults());
        if (view.approval === 'ask' && state.marker === null && session.header.origin === 'subagent' && session.header.parentSession) {
            const parent = c.sessions.get?.(session.header.parentSession);
            if (parent !== undefined && deriveAccess(stateOf(parent), defaults()).approval === 'model')
                return { ...view, approval: 'model' };
        }
        return view;
    };
    /** Switch one live session. Returns what is in effect afterwards. */
    const switchAccess = (agent, sandbox, approval) => {
        const session = agent.session;
        const state = stateOf(session);
        const view = deriveAccess(state, defaults());
        if (sandbox !== view.sandbox)
            setSandboxMode(session, sandbox);
        if (approval !== view.approval || view.builtinAuto)
            session.append('permission/preset', { preset: markerOf(approval) });
        const policy = policyFor(approval);
        if (policy !== (state.policy ?? defaults().policy))
            c.approval.setPolicy(agent, policy);
        return deriveAccess(stateOf(session), defaults());
    };
    // New top-level sessions start with the configured defaults. 0.2.2 rejects
    // appends during session/created; the built-in preset service pins its
    // default on agent/created (prepended), and this listener runs after it.
    ctx.on('agent/created', (({ agent }) => {
        const session = agent.session;
        if (session.header.origin === 'subagent')
            return;
        const state = stateOf(session);
        if (!isFresh(state))
            return;
        const wanted = settings();
        try {
            if (wanted.defaultSandbox !== (state.sandbox ?? defaults().sandbox))
                setSandboxMode(session, wanted.defaultSandbox);
            const policy = policyFor(wanted.defaultApproval);
            if (policy !== (state.policy ?? defaults().policy))
                setApprovalPolicy(session, policy);
            session.append('permission/preset', { preset: markerOf(wanted.defaultApproval) });
        }
        catch (error) {
            ctx.logger.warn('access-review: could not apply new-session defaults: %s', errorText(error));
        }
    }));
    // ---------------------------------------------------------------------
    // Review plumbing
    const lifecycle = new AbortController();
    let closing = false;
    const active = new Set();
    const turns = new WeakMap();
    const turnOf = (session) => {
        let turn = turns.get(session);
        if (!turn) {
            turn = { reworks: 0, calls: new Map(), denied: new Map() };
            turns.set(session, turn);
        }
        return turn;
    };
    ctx.on('session/event', (session, event) => {
        if (event.type === 'turn/start' || event.type === 'turn/end')
            turns.delete(session);
        const turn = turns.get(session);
        if (!turn)
            return;
        const accessChanged = event.type === 'permission/preset' || event.type === 'approval/policy' || event.type === 'sandbox/mode';
        if (accessChanged)
            turn.reworks = 0;
        if (accessChanged || event.type === 'working-directory/change' || event.type === 'workspace-root/change') {
            // In-flight calls keep their original map, so late results cannot cross scopes.
            turn.denied = new Map();
        }
    });
    async function review(kind, agent, access, current, detail) {
        const started = Date.now();
        const turn = turnOf(agent.session);
        const timeout = AbortSignal.timeout(current.timeoutSeconds * 1000);
        const signal = AbortSignal.any([lifecycle.signal, timeout, ...(detail.signal ? [detail.signal] : [])]);
        const run = (async () => {
            let cwd = detail.native ? detail.native.cwd : agent.session.header.cwd;
            const workingDirectory = detail.native ? undefined : c.get?.('workingDirectory');
            if (workingDirectory?.ensure) {
                try {
                    cwd = await workingDirectory.ensure(agent, signal);
                }
                catch { /* keep the header cwd */ }
            }
            signal.throwIfAborted();
            const input = buildInput({
                kind, session: agent.session, sandbox: access.sandbox, cwd,
                reason: detail.reason, tool: detail.tool, callId: detail.callId,
            }, current);
            if (detail.native)
                input.workspaceRoot = detail.native.workspaceRoot;
            if (detail.escalation)
                input.escalation = detail.escalation;
            if (internals.review)
                return internals.review(input, current, signal);
            return askReviewer(c.llm, routeFor(agent.session, current), current, input, signal);
        })();
        const tracked = run.finally(() => active.delete(tracked));
        active.add(tracked);
        const cancelled = () => lifecycle.signal.aborted || detail.signal?.aborted || turns.get(agent.session) !== turn;
        const tool = detail.tool?.name ?? '';
        try {
            const verdict = await tracked;
            if (cancelled())
                return { kind: 'cancel' };
            timeout.throwIfAborted();
            const result = decide(verdict, turn.reworks, current);
            const source = result.kind === 'allow' ? 'model' : result.cause ?? 'model';
            const entry = audit.record(agent.session, kind, tool, started, result.kind, source, verdict);
            // A tool admitted at the first gate can still request an escalation.
            // Defer the reset until it finishes, unless a newer verdict supersedes it.
            if (kind === 'tool-call' && result.kind === 'allow' && detail.callId !== undefined) {
                turn.pendingReset = turn.calls.get(detail.callId);
            }
            else {
                delete turn.pendingReset;
                turn.reworks = result.kind === 'rework' ? turn.reworks + 1 : 0;
            }
            if (current.logDecisions || result.kind !== 'allow') {
                ctx.logger.info('access-review: %s %s %s (%s, %s) %s', result.kind, kind, entry.tool, verdict.risk, verdict.decision, entry.id);
            }
            return { ...result, entry };
        }
        catch (error) {
            if (cancelled())
                return { kind: 'cancel' };
            const failure = reviewFailure(error, current, timeout.aborted);
            delete turn.pendingReset;
            turn.reworks = 0;
            const source = failure.cause ?? 'error';
            const entry = audit.record(agent.session, kind, tool, started, failure.kind, source);
            ctx.logger.warn('access-review: reviewer failed for %s: %s', entry.tool, source);
            return { ...failure, entry };
        }
    }
    const display = (zh, en) => ({ en, zh });
    // Per-call gate. Let other policies veto first.
    const disposeGate = ctx.on('tools/pre-execute', (async (exec, next) => {
        const agent = exec.agent;
        if (agent === undefined || closing)
            return next();
        const turn = turnOf(agent.session);
        const call = { exec, denied: turn.denied };
        turn.calls.set(exec.callId, call);
        const current = settings();
        const access = accessOf(agent.session);
        if (!gateApplies(access, current, { name: exec.name, inner: exec.parent !== undefined }))
            return next();
        const downstream = await next();
        if (downstream.kind !== 'allow')
            return downstream;
        if (access.approval === 'ask') {
            return {
                kind: 'ask',
                reason: `access-review: tool "${exec.name}" requires approval under ${access.sandbox}`,
                displayReason: display(`调用 ${exec.name} 需要你的批准。`, `Calling ${exec.name} needs your approval.`),
            };
        }
        const decision = await review('tool-call', agent, access, current, {
            tool: { name: exec.name, arguments: exec.arguments }, callId: exec.callId, signal: exec.signal,
        });
        if (exec.signal.aborted || lifecycle.signal.aborted || decision.kind === 'cancel')
            return { kind: 'cancel' };
        if (decision.kind === 'allow')
            return downstream;
        if (decision.kind === 'ask') {
            const reason = `access-review: "${exec.name}" ${decision.note.en}`;
            call.handoff = { reason, entry: decision.entry };
            return { kind: 'ask', reason, displayReason: decision.note };
        }
        return {
            kind: 'deny', reason: feedback(exec.name, decision),
            info: { name: 'AccessReviewDeniedError', code: DENIED_CODE, reason: decision.note.en },
        };
    }), { prepend: true });
    // Model answerer for every approval question (sandbox escalations, other
    // plugins' asks). Prepended ahead of the user's own answerer.
    const disposeAnswerer = ctx.on('approval/request', (async (req, next) => {
        const agent = req.agent;
        if (agent === undefined || closing)
            return next();
        const live = req.callId === undefined ? undefined : turns.get(agent.session)?.calls.get(req.callId);
        const call = live?.exec.name === req.toolName ? live : undefined;
        if (call?.handoff !== undefined && call.handoff.reason === req.reason) {
            const { entry } = call.handoff;
            delete call.handoff;
            return audit.handoff(entry, next);
        }
        const access = accessOf(agent.session);
        if (access.builtinAuto || access.approval !== 'model')
            return next();
        const current = settings();
        const native = nativeApproval(req, () => c.get?.('antigravityNativeApprovals'));
        const kind = native ? 'antigravity-native'
            : /^escalate sandbox to /.test(req.reason ?? '') ? 'sandbox-escalation' : 'approval-request';
        if (call)
            delete call.feedback;
        const decision = await review(kind, agent, access, current, {
            ...(native ? { native } : { reason: req.reason }),
            escalation: kind === 'sandbox-escalation' && call ? escalationContext(call.exec, call.denied) : undefined,
            tool: { name: req.toolName, arguments: native ? nativeArguments(native.details, current.maxTextChars) : call?.exec.arguments },
            callId: req.callId, signal: req.signal,
        });
        if (req.signal?.aborted || lifecycle.signal.aborted || decision.kind === 'cancel')
            return 'cancelled';
        if (decision.kind === 'allow')
            return 'allowed-once';
        if (decision.kind === 'ask') {
            // The provider owns the localized displayReason. Keep the original
            // request, audit pair and cancellation signal on the same waterfall.
            try {
                native?.showReview(decision.note);
            }
            catch { /* presentation cannot change the decision */ }
            return audit.handoff(decision.entry, next);
        }
        if (call)
            call.feedback = feedback(req.toolName, decision);
        else if (native) {
            try {
                native.reportDenial?.(decision.kind);
            }
            catch { /* older providers just see rejected */ }
        }
        else {
            // Standalone questions have no tool result to annotate. This source
            // is excluded from USER_MESSAGES and cannot authorize future actions.
            try {
                agent.inject?.(createUserMessage({
                    source: { kind: 'user-approval' },
                    content: [{ type: 'text', text: 'Automatic review rejected the requested action. ' + instruction(decision.kind) }],
                }));
            }
            catch { /* a closing agent cannot receive further instructions */ }
        }
        return 'rejected';
    }), { prepend: true });
    // rc.5 attributes all rejected approvals to the user. Correct both model
    // content and nested tool errors, only for our own rejected execution.
    ctx.on('tools/post-execute', async (exec, result, next) => {
        const downstream = await next();
        const call = exec.agent && turns.get(exec.agent.session)?.calls.get(exec.callId);
        if (!call?.feedback || call.exec !== exec || exec.signal.aborted || !result.isError
            || downstream.kind !== 'accept' || downstream.content !== undefined || downstream.value !== undefined)
            return downstream;
        const info = result.error.info;
        if (info?.code !== 'APPROVAL_REJECTED' && info?.code !== 'SANDBOX_ESCALATION_REJECTED')
            return downstream;
        return {
            kind: 'block', info, feedback: [{ type: 'text', text: call.feedback }],
            additionalContexts: [...result.additionalContexts ?? [], ...downstream.additionalContexts ?? []],
        };
    }, { prepend: true });
    ctx.on('tools/result', (exec, result) => {
        const turn = exec.agent && turns.get(exec.agent.session);
        const call = turn?.calls.get(exec.callId);
        if (!turn || call?.exec !== exec)
            return;
        if (turn.pendingReset === call) {
            delete turn.pendingReset;
            if (!exec.signal.aborted)
                turn.reworks = 0;
        }
        turn.calls.delete(exec.callId);
        const denied = result.isError
            ? result.error.info?.code === 'FS_SANDBOX_DENIED' || result.error.info?.code === 'SANDBOX_DENIED'
            : shellDenied(exec.name, result.value);
        if (denied || call.denied.has(exec.name)) {
            const key = operationKey(exec);
            if (key !== undefined && denied && !exec.signal.aborted)
                call.denied.set(exec.name, key);
            else if (key === call.denied.get(exec.name))
                call.denied.delete(exec.name);
        }
    });
    // `/access [sandbox] [approval]`: the composer control's write path, also typed by hand.
    ctx.inject(['commands'], (scoped) => {
        scoped.effect(() => scoped.commands.register({
            definitionId: 'dsh-auto-review',
            name: 'access',
            description: 'Switch the sandbox (read-only / workspace-write / full) and the approval mode (ask / model / never) independently',
            input: { hint: '<read-only|workspace-write|full> <ask|model|never> | log' },
            handler: ({ agent, rawInput }) => {
                if (rawInput.trim() === 'log')
                    return { kind: 'success', text: audit.summary(agent.session) };
                const view = accessOf(agent.session);
                const args = parseAccessArgs(rawInput);
                if (args.unknown.length > 0)
                    return { kind: 'error', text: `unknown option "${args.unknown.join(' ')}" (sandbox: read-only, workspace-write, full; approval: ask, model, never)` };
                if (args.sandbox === undefined && args.approval === undefined) {
                    return { kind: 'success', text: `sandbox ${view.sandbox}, approval ${view.builtinAuto ? 'built-in auto review' : view.approval}` };
                }
                const next = switchAccess(agent, args.sandbox ?? view.sandbox, args.approval ?? (view.builtinAuto ? 'model' : view.approval));
                return { kind: 'success', text: `sandbox ${next.sandbox}, approval ${next.approval}` };
            },
        }), 'access-review: /access command');
    });
    ctx.typert.remotes.register(remoteInfo);
    new AccessReviewService(ctx);
    ctx.effect(() => async () => {
        closing = true;
        disposeGate();
        disposeAnswerer();
        lifecycle.abort(new Error('dsh-auto-review disposed'));
        await Promise.allSettled([...active]);
    }, 'access-review: stop reviews');
}
