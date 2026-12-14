import { type RecentAction } from './policy.js';
import type { ReviewNote } from './decision.js';
interface NativeDetails {
    rawInput: Record<string, unknown>;
    locations?: Record<string, unknown>[];
}
export interface NativeApproval {
    details: NativeDetails;
    cwd?: string;
    workspaceRoot?: string;
    showReview(note: ReviewNote): void;
    /** Antigravity 0.9.2+ can distinguish a safer alternative from a hard stop. */
    reportDenial?(kind: 'rework' | 'block'): void;
}
interface NativeRegistry {
    get(request: object): unknown;
}
/**
 * Read only the provider's bounded metadata. The notice body can include document
 * contents, shell output, or even forged "approval:" lines. Never parse it.
 * Older notices have only the tool and lifecycle status in their display label.
 */
export declare function nativeHistory(source: unknown): RecentAction | undefined;
/** Only the provider can associate the exact live request with its metadata.
 * A tool name or a reason copied into an ordinary ask proves nothing. */
export declare function nativeApproval(request: {
    toolName: string;
    callId?: string;
    reason?: string;
}, lookup: () => NativeRegistry | undefined): NativeApproval | undefined;
/** Preserve structured arguments. Show the command and target before any
 * large file content, and mark omissions instead of silently dropping them. */
export declare function nativeArguments(details: NativeDetails, limit: number): unknown;
export {};
