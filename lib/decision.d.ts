import type { ReviewSettings, Verdict } from './policy.js';
export type ReviewNote = {
    en: string;
    zh: string;
};
type Refusal = {
    kind: 'ask' | 'block' | 'rework';
    note: ReviewNote;
    failed?: boolean;
    cause?: 'threshold' | 'timeout' | 'invalid-response' | 'error';
};
export type Decision = {
    kind: 'allow';
} | {
    kind: 'cancel';
} | Refusal;
/** Risk limits precede every fallback, including the circuit breaker.
 * Older reviewers can still use deny for a fixable low-risk request or
 * for a medium-risk action lacking clear authorization. */
export declare function decide(verdict: Verdict, priorReworks: number, settings: ReviewSettings): Exclude<Decision, {
    kind: 'cancel';
}>;
/** Never forward provider error text, which can include headers and bodies. */
export declare function reviewFailure(error: unknown, settings: ReviewSettings, timedOut: boolean): Refusal;
/** A rejection never authorizes retrying the same effect via another tool. */
export declare function instruction(kind: 'rework' | 'block'): string;
export declare function feedback(tool: string, decision: Refusal): string;
export {};
