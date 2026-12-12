import { clip } from './policy.js';
function record(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}
/** Only the provider can associate the exact live request with its metadata.
 * A tool name or a reason copied into an ordinary ask proves nothing. */
export function nativeApproval(request, lookup) {
    if (request.callId !== undefined || !request.reason || /^escalate sandbox to /.test(request.reason))
        return;
    try {
        const meta = lookup()?.get(request);
        if (!record(meta) || !Object.isFrozen(meta) || meta.toolName !== request.toolName
            || typeof meta.details !== 'string' || !request.reason.endsWith(meta.details)
            || typeof meta.showReview !== 'function'
            || (meta.cwd !== undefined && typeof meta.cwd !== 'string')
            || (meta.workspaceRoot !== undefined && typeof meta.workspaceRoot !== 'string'))
            return;
        const details = JSON.parse(meta.details);
        if (!record(details) || !record(details.rawInput) || !Object.keys(details.rawInput).length
            || Object.keys(details).some(key => key !== 'rawInput' && key !== 'locations')
            || (details.locations !== undefined && (!Array.isArray(details.locations) || !details.locations.every(record))))
            return;
        return {
            details: { rawInput: details.rawInput, locations: details.locations },
            cwd: meta.cwd, workspaceRoot: meta.workspaceRoot,
            showReview: meta.showReview,
            reportDenial: typeof meta.reportDenial === 'function' ? meta.reportDenial : undefined,
        };
    }
    catch {
        // Provider absent, reloading or incompatible: use the ordinary approval path.
        return;
    }
}
/** Preserve structured arguments. Show the command and target before any
 * large file content, and mark omissions instead of silently dropping them. */
export function nativeArguments(details, limit) {
    if (JSON.stringify(details).length <= limit)
        return details;
    const priority = (key) => /^(?:command(?:_?line)?|cwd|.*path|target_?file|.*directory)$/i.test(key) ? 0 : 1;
    const entries = Object.entries(details.rawInput).sort(([a], [b]) => priority(a) - priority(b));
    const rawInput = Object.create(null);
    let budget = limit;
    for (const [key, value] of entries) {
        budget -= key.length + 4;
        if (budget <= 0)
            break;
        const text = typeof value === 'string' ? value : JSON.stringify(value);
        rawInput[key] = text.length <= budget ? value : clip(text, budget);
        budget -= text.length;
    }
    const encoded = JSON.stringify(details.locations);
    const locations = encoded?.length > limit ? clip(encoded, limit) : details.locations;
    return { rawInput, locations, truncated: true };
}
