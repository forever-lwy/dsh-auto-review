import type { Decision } from './decision.js';
import type { RequestKind, Verdict } from './policy.js';
type Session = {
    id: string;
};
type Outcome = 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable';
type ReviewRecord = {
    id: string;
    time: string;
    session: string;
    kind: RequestKind;
    tool: string;
    decision: Exclude<Decision['kind'], 'cancel'>;
    source: 'model' | 'threshold' | 'timeout' | 'invalid-response' | 'error';
    risk?: Verdict['risk'];
    verdict?: Verdict['decision'];
    durationMs: number;
    outcome?: Outcome;
};
export declare class ReviewAudit {
    private readonly warn;
    private readonly directory;
    private readonly recent;
    private warned;
    constructor(warn: () => void);
    record(session: Session, kind: RequestKind, name: string, started: number, decision: ReviewRecord['decision'], source: ReviewRecord['source'], verdict?: Verdict): ReviewRecord;
    handoff(entry: ReviewRecord, next: () => Promise<Outcome>): Promise<Outcome>;
    summary(session: Session): string;
    private append;
}
export {};
