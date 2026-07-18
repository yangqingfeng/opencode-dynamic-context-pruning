import type { SessionState, Nudges, WithParts } from "../state/types"
import type { PluginConfig } from "../config"
import { COMPOSITE_THRESHOLDS } from "./thresholds"

/**
 * Count the number of active nudge anchors.
 * Includes contextLimitAnchors and turnNudgeAnchors.
 * Does NOT include iterationNudgeAnchors — those are per-iteration nudges,
 * not accumulated session-overload signals.
 */
export function countNudgeAnchors(nudges: Nudges): number {
    return nudges.contextLimitAnchors.size + nudges.turnNudgeAnchors.size
}

/**
 * Returns the number of compression blocks stored in the session prune state.
 */
export function getCompressionBlockCount(state: SessionState): number {
    return state.prune.messages.blocksById.size
}

/**
 * Returns the total number of messages in the session.
 * Uses byRawId as the canonical message-id registry.
 */
export function getMessageCount(state: SessionState): number {
    return state.messageIds.byRawId.size
}

/**
 * Returns the cumulative total of pruned tokens across all compression runs.
 */
export function getTotalPruneTokens(state: SessionState): number {
    return state.stats.totalPruneTokens
}

/**
 * Determines whether a session should trigger chain handoff.
 *
 * Four-level gate, evaluated in order:
 *
 * Level 1 — Preconditions (ALL must pass):
 *   - sessionChaining is enabled in config
 *   - session is NOT a sub-agent, OR sub-agent chaining is allowed
 *   - no handoff has been generated yet for this session
 *   - chain depth has not reached the configured maximum
 *
 * Level 2 — Context pressure:
 *   - overMaxLimit must be true (as computed by DCP's isContextOverLimits)
 *
 * Level 3 — Composite signals (at least minSignals of 3 must pass):
 *   - totalPruneTokens >= minPruneTokens
 *   - compressionBlockCount >= minBlocks
 *   - nudgeCount >= minNudges
 *
 * Level 4 — Message volume:
 *   - messageCount >= config.sessionChaining.minMessages
 *
 * @returns true if the session should be chained (handoff should be generated)
 */
export function shouldChain(
    state: SessionState,
    config: PluginConfig,
    messages: WithParts[],
    overMaxLimit: boolean,
): boolean {
    const sc = config.sessionChaining

    // ── Level 1: Preconditions ──────────────────────────────────────────
    if (!sc.enabled) {
        return false
    }

    if (state.isSubAgent && !sc.allowSubAgentChaining) {
        return false
    }

    if (state.handoffGenerated) {
        return false
    }

    if (state.chainDepth >= sc.maxChainDepth) {
        return false
    }

    // ── Level 2: Context pressure ───────────────────────────────────────
    if (!overMaxLimit) {
        return false
    }

    // ── Level 3: Composite signals ──────────────────────────────────────
    const prunePassed =
        getTotalPruneTokens(state) >= COMPOSITE_THRESHOLDS.minPruneTokens
    const blocksPassed =
        getCompressionBlockCount(state) >= COMPOSITE_THRESHOLDS.minBlocks
    const nudgesPassed =
        countNudgeAnchors(state.nudges) >= COMPOSITE_THRESHOLDS.minNudges

    const signalCount = [prunePassed, blocksPassed, nudgesPassed].filter(
        Boolean,
    ).length

    if (signalCount < COMPOSITE_THRESHOLDS.minSignals) {
        return false
    }

    // ── Level 4: Message volume ─────────────────────────────────────────
    if (getMessageCount(state) < sc.minMessages) {
        return false
    }

    return true
}
