import type { SessionState, WithParts } from '../state/types'
import type { PersistedSessionState } from '../state/persistence'
import type { PluginConfig } from '../config'
import type { Logger } from '../logger'
import { loadSessionState } from '../state/persistence'

export interface RecoveryResult {
    detected: boolean
    previousSessionId: string | null
    chainDepth: number
    handoffFilePath: string | null
    /** Number of compression blocks inherited from the predecessor session */
    blocksCount: number
}

// Detection regex patterns
const AUTO_CONTINUE_PATTERN = /\[DCP 自动接续 — 链深度 (\d+)\].*?ses_([a-zA-Z0-9]+)/
const MANUAL_HANDOFF_HEADER = /^# DCP 会话接续 Handoff/m
const MANUAL_SESSION_PATTERN = /> \*\*源会话\*\*: (ses_[a-zA-Z0-9]+)/m

/**
 * Detect previous session ID from message content.
 *
 * Path 1: Auto-continue marker in any message — matches
 *   "[DCP 自动接续 — 链深度 N] ... ses_XXX"
 *
 * Path 2: Manual handoff header in first message — matches
 *   "# DCP 会话接续 Handoff" block with "源会话: ses_XXX"
 */
export function detectPreviousSession(messages: WithParts[]): {
    previousSessionId: string | null
    chainDepth: number
} {
    // Path 1: Auto-continue marker in any message
    for (const msg of messages) {
        for (const part of msg.parts) {
            if (part.type === 'text') {
                const match = AUTO_CONTINUE_PATTERN.exec((part as any).text)
                if (match) {
                    return { previousSessionId: match[2], chainDepth: parseInt(match[1], 10) }
                }
            }
        }
    }

    // Path 2: Manual handoff header in first message
    if (messages.length > 0) {
        const firstMsg = messages[0]
        for (const part of firstMsg.parts) {
            if (part.type === 'text') {
                const text = (part as any).text || ''
                if (MANUAL_HANDOFF_HEADER.test(text)) {
                    const match = MANUAL_SESSION_PATTERN.exec(text)
                    if (match) {
                        return { previousSessionId: match[1], chainDepth: 1 }
                    }
                }
            }
        }
    }

    return { previousSessionId: null, chainDepth: 0 }
}

/**
 * Detect and recover chain state when a new session starts as a continuation.
 *
 * Detection (three paths):
 *  1. Scan messages for "[DCP 自动接续 — 链深度 X]" pattern
 *  2. Scan first user message for "# DCP 会话接续 Handoff" header
 *  3. Fall back to OpenCode parentID via client.session.get()
 *
 * After detection, loads predecessor DCP state and merges into current session state.
 *
 * All errors are caught silently — this function must never throw.
 */
export async function detectAndRecover(
    client: any,
    state: SessionState,
    config: PluginConfig,
    messages: WithParts[],
    logger: Logger,
): Promise<RecoveryResult> {
    if (!config.sessionChaining.enabled || !config.sessionChaining.autoLoadState) {
        return { detected: false, previousSessionId: null, chainDepth: 0, handoffFilePath: null, blocksCount: 0 }
    }

    // Step 1: Detect from message content
    const detected = detectPreviousSession(messages)

    // Step 2: Fall back to OpenCode parentID
    let previousSessionId = detected.previousSessionId
    if (!previousSessionId && client?.session?.get) {
        try {
            const sessionInfo = await client.session.get()
            if (sessionInfo?.parentID) {
                previousSessionId = sessionInfo.parentID
            }
        } catch {
            /* fallback failed — continue with null */
        }
    }

    if (!previousSessionId) {
        return { detected: false, previousSessionId: null, chainDepth: 0, handoffFilePath: null, blocksCount: 0 }
    }

    // Step 3: Load predecessor DCP state
    const predecessor = await loadSessionState(previousSessionId, logger)
    if (!predecessor) {
        logger.warn('Predecessor session state not found', { previousSessionId })
        return {
            detected: true,
            previousSessionId,
            chainDepth: detected.chainDepth || 1,
            handoffFilePath: null,
            blocksCount: 0,
        }
    }

    // Step 4: Merge state
    mergeState(state, predecessor)

    const chainDepth = Math.min(
        detected.chainDepth || 1,
        config.sessionChaining.maxChainDepth,
    )
    state.parentSessionId = previousSessionId
    state.chainDepth = chainDepth

    const blocksCount = predecessor.prune?.messages?.blocksById
        ? Object.keys(predecessor.prune.messages.blocksById).length
        : 0

    return {
        detected: true,
        previousSessionId,
        chainDepth,
        handoffFilePath: state.handoffFilePath ?? null,
        blocksCount,
    }
}

/**
 * Merge predecessor persisted state into current session state.
 *
 * Per §4.6.1 strategy table:
 * | Field               | Strategy                                  |
 * |---------------------|-------------------------------------------|
 * | prune.tools         | Map merge, Math.max(predecessor, current) |
 * | blocksById          | Append all predecessor blocks, active=false |
 * | activeBlockIds      | Don't inherit                             |
 * | stats.pruneTokenCounter | Reset to 0                             |
 * | stats.totalPruneTokens  | Accumulate                             |
 * | nudges.*            | Don't inherit ANY                         |
 * | lastCompaction      | Keep predecessor value (from lastUpdated) |
 * | currentTurn         | Reset to 1                                |
 * | modelContextLimit   | Not touched (handled separately)          |
 */
export function mergeState(state: SessionState, predecessor: PersistedSessionState): void {
    // ── Merge prune.tools: Math.max per tool key ──────────────────────
    if (predecessor.prune?.tools) {
        for (const [tool, count] of Object.entries(predecessor.prune.tools)) {
            const current = state.prune.tools.get(tool) ?? 0
            state.prune.tools.set(tool, Math.max(current, count))
        }
    }

    // ── Append blocksById from predecessor (mark inactive) ────────────
    // Persisted blocksById uses Record<string, CompressionBlock>;
    // in-memory uses Map<number, CompressionBlock>. Parse keys as int.
    if (predecessor.prune?.messages?.blocksById) {
        for (const [id, block] of Object.entries(predecessor.prune.messages.blocksById)) {
            const blockId = parseInt(id, 10)
            if (Number.isNaN(blockId)) {
                continue
            }
            if (!state.prune.messages.blocksById.has(blockId)) {
                state.prune.messages.blocksById.set(blockId, { ...block, active: false })
            }
        }
    }

    // ── Accumulate stats ─────────────────────────────────────────────
    if (predecessor.stats) {
        state.stats.totalPruneTokens += predecessor.stats.totalPruneTokens ?? 0
    }

    // ── Reset per-session counters ────────────────────────────────────
    state.stats.pruneTokenCounter = 0
    state.currentTurn = 1

    // ── Keep predecessor lastCompaction for timeline reference ────────
    if (predecessor.lastUpdated) {
        const predecessorTs = new Date(predecessor.lastUpdated).getTime()
        if (!Number.isNaN(predecessorTs)) {
            state.lastCompaction = Math.max(state.lastCompaction, predecessorTs)
        }
    }

    // ── FIFO eviction: cap at 500 blocks ──────────────────────────────
    evictExcessBlocks(state, 500)
}

/**
 * Remove oldest blocks (by blockId order) until total ≤ maxBlocks.
 * Returns the number of blocks evicted.
 */
export function evictExcessBlocks(state: SessionState, maxBlocks: number = 500): number {
    const blocks = state.prune.messages.blocksById
    if (blocks.size <= maxBlocks) {
        return 0
    }

    // Sort by blockId ascending and remove oldest (lowest IDs first)
    const sortedIds = [...blocks.keys()].sort((a, b) => a - b)
    const toRemove = sortedIds.slice(0, sortedIds.length - maxBlocks)
    for (const id of toRemove) {
        blocks.delete(id)
    }
    return toRemove.length
}

/**
 * Build the system prompt injection text for resumed sessions.
 *
 * Appended to system prompt:
 *   "【接续会话】本会话是会话 {previousSessionId} 的接续。
 *   前任会话在链深度 {chainDepth} 时触发接续，压缩了 {blocksCount} 个上下文块。
 *   关键决策和压缩块摘要可通过 DCP 内部索引查阅。
 *   Handoff 文件: {handoffFilePath}"
 */
export function buildResumeContext(
    previousSessionId: string,
    chainDepth: number,
    handoffFilePath: string | null,
    blocksCount: number = 0,
): string {
    const lines = ['【接续会话】']
    lines.push(`本会话是会话 ${previousSessionId} 的接续。`)
    lines.push(`前任会话在链深度 ${chainDepth} 时触发接续，压缩了 ${blocksCount} 个上下文块。`)
    lines.push('关键决策和压缩块摘要可通过 DCP 内部索引查阅。')
    if (handoffFilePath) {
        lines.push(`Handoff 文件: ${handoffFilePath}`)
    }
    return lines.join('\n')
}
