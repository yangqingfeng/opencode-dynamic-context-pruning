import { describe, it } from "node:test"
import assert from "node:assert/strict"
import {
    detectPreviousSession,
    mergeState,
    evictExcessBlocks,
    buildResumeContext,
} from "../lib/session-chaining/chain-recovery"
import type {
    SessionState,
    CompressionBlock,
    Nudges,
    PruneMessagesState,
    WithParts,
} from "../lib/state/types"
import type { PersistedSessionState } from "../lib/state/persistence"

// ── Helpers ───────────────────────────────────────────────────────────────────

function stubBlock(blockId: number): CompressionBlock {
    return {
        blockId,
        runId: 1,
        active: true,
        deactivatedByUser: false,
        compressedTokens: 100 * blockId,
        summaryTokens: 50,
        durationMs: 0,
        topic: `block-${blockId}`,
        startId: "",
        endId: "",
        anchorMessageId: "",
        compressMessageId: "",
        includedBlockIds: [],
        consumedBlockIds: [],
        parentBlockIds: [],
        directMessageIds: [],
        directToolIds: [],
        effectiveMessageIds: [],
        effectiveToolIds: [],
        createdAt: blockId * 1000,
        summary: `Summary for block ${blockId}`,
    }
}

function buildPruneMessages(blockCount: number = 0): PruneMessagesState {
    const blocksById = new Map<number, CompressionBlock>()
    for (let i = 0; i < blockCount; i++) {
        blocksById.set(i + 1, stubBlock(i + 1))
    }
    return {
        byMessageId: new Map(),
        blocksById,
        activeBlockIds: new Set(),
        activeByAnchorMessageId: new Map(),
        nextBlockId: blockCount + 1,
        nextRunId: 1,
    }
}

function buildNudges(
    cl: number = 0,
    tn: number = 0,
    it: number = 0,
): Nudges {
    const contextLimitAnchors = new Set<string>()
    for (let i = 0; i < cl; i++) contextLimitAnchors.add(`cl-${i}`)
    const turnNudgeAnchors = new Set<string>()
    for (let i = 0; i < tn; i++) turnNudgeAnchors.add(`tn-${i}`)
    const iterationNudgeAnchors = new Set<string>()
    for (let i = 0; i < it; i++) iterationNudgeAnchors.add(`in-${i}`)
    return { contextLimitAnchors, turnNudgeAnchors, iterationNudgeAnchors }
}

function buildMessageIds(count: number = 0) {
    const byRawId = new Map<string, string>()
    for (let i = 0; i < count; i++) byRawId.set(`raw-${i}`, `ref-${i}`)
    return { byRawId, byRef: new Map<string, string>(), nextRef: count + 1 }
}

function makeDefaultState(overrides: Partial<SessionState> = {}): SessionState {
    return {
        sessionId: "test-session",
        isSubAgent: false,
        manualMode: false,
        compressPermission: undefined,
        pendingManualTrigger: null,
        prune: { tools: new Map(), messages: buildPruneMessages() },
        nudges: buildNudges(),
        stats: { pruneTokenCounter: 0, totalPruneTokens: 0 },
        compressionTiming: {
            startsByCallId: new Map(),
            pendingByCallId: new Map(),
        },
        toolParameters: new Map(),
        subAgentResultCache: new Map(),
        toolIdList: [],
        messageIds: buildMessageIds(),
        lastCompaction: 0,
        currentTurn: 0,
        modelContextLimit: undefined,
        systemPromptTokens: undefined,
        parentSessionId: null,
        chainDepth: 0,
        handoffGenerated: false,
        handoffFilePath: null,
        ...overrides,
    }
}

// ── Message helper ────────────────────────────────────────────────────────────

function makeMessage(role: string, text: string): WithParts {
    return {
        info: { role, time: { created: Date.now() } },
        parts: [{ type: "text", text }],
    } as unknown as WithParts
}

// ═══════════════════════════════════════════════════════════════════════════════
// detectPreviousSession
// ═══════════════════════════════════════════════════════════════════════════════

describe("detectPreviousSession", () => {
    it("detects auto-continue marker with chain depth and session ID", () => {
        const messages: WithParts[] = [
            makeMessage(
                "user",
                "[DCP 自动接续 — 链深度 5] Previous session was ses_abc123def456 — resuming context.",
            ),
        ]

        const result = detectPreviousSession(messages)

        // The regex captures the text after literal "ses_" prefix
        assert.strictEqual(result.previousSessionId, "abc123def456")
        assert.strictEqual(result.chainDepth, 5)
    })

    it("detects auto-continue marker in any message position", () => {
        const messages: WithParts[] = [
            makeMessage("user", "Hello, continue working"),
            makeMessage(
                "assistant",
                "I'll look at the handoff from [DCP 自动接续 — 链深度 2] ses_xyz789.",
            ),
        ]

        const result = detectPreviousSession(messages)

        // Regex captures text after literal "ses_" prefix
        assert.strictEqual(result.previousSessionId, "xyz789")
        assert.strictEqual(result.chainDepth, 2)
    })

    it("detects manual handoff header in first message", () => {
        const messages: WithParts[] = [
            makeMessage(
                "user",
                [
                    "# DCP 会话接续 Handoff",
                    "",
                    "| 字段 | 值 |",
                    "|------|-----|",
                    "> **源会话**: ses_manual001",
                    "",
                    "## 1. 流水线状态",
                ].join("\n"),
            ),
        ]

        const result = detectPreviousSession(messages)

        assert.strictEqual(result.previousSessionId, "ses_manual001")
        assert.strictEqual(result.chainDepth, 1)
    })

    it("returns null session ID and zero depth for empty messages", () => {
        const messages: WithParts[] = []
        const result = detectPreviousSession(messages)

        assert.strictEqual(result.previousSessionId, null)
        assert.strictEqual(result.chainDepth, 0)
    })

    it("returns null session ID for messages without chaining patterns", () => {
        const messages: WithParts[] = [
            makeMessage("user", "What is the weather?"),
            makeMessage("assistant", "The weather is sunny today."),
        ]

        const result = detectPreviousSession(messages)

        assert.strictEqual(result.previousSessionId, null)
        assert.strictEqual(result.chainDepth, 0)
    })

    it("ignores auto-continue-like text without proper format", () => {
        const messages: WithParts[] = [
            makeMessage(
                "user",
                "DCP auto continue chain depth 1 ses_test but missing brackets",
            ),
        ]

        const result = detectPreviousSession(messages)

        assert.strictEqual(result.previousSessionId, null)
        assert.strictEqual(result.chainDepth, 0)
    })

    it("prefers auto-continue over manual handoff when both present", () => {
        const messages: WithParts[] = [
            makeMessage(
                "user",
                [
                    "# DCP 会话接续 Handoff",
                    "> **源会话**: ses_manualOnly",
                ].join("\n"),
            ),
            makeMessage(
                "assistant",
                // Auto-continue marker in second message — detected first since
                // scan loops over all messages, not just first
                "Processing [DCP 自动接续 — 链深度 3] ses_autofirst — resuming.",
            ),
        ]

        const result = detectPreviousSession(messages)

        // Regex captures text after literal "ses_" prefix
        assert.strictEqual(result.previousSessionId, "autofirst")
        assert.strictEqual(result.chainDepth, 3)
    })
})

// ═══════════════════════════════════════════════════════════════════════════════
// mergeState
// ═══════════════════════════════════════════════════════════════════════════════

describe("mergeState", () => {
    it("merges prune.tools with Math.max per tool key", () => {
        const state = makeDefaultState()
        state.prune.tools.set("compress", 5)
        state.prune.tools.set("task", 10)
        state.prune.tools.set("skill", 3)

        const predecessor: PersistedSessionState = {
            prune: {
                tools: {
                    compress: 3,
                    task: 15,
                    todowrite: 8,
                },
                messages: {
                    byMessageId: {},
                    blocksById: {},
                    activeBlockIds: [],
                    activeByAnchorMessageId: {},
                    nextBlockId: 1,
                    nextRunId: 1,
                },
            },
            nudges: {
                contextLimitAnchors: [],
                turnNudgeAnchors: [],
                iterationNudgeAnchors: [],
            },
            stats: { pruneTokenCounter: 0, totalPruneTokens: 1000 },
            lastUpdated: "2025-01-01T00:00:00.000Z",
        }

        mergeState(state, predecessor)

        // compress: Math.max(5, 3) = 5
        assert.strictEqual(state.prune.tools.get("compress"), 5)
        // task: Math.max(10, 15) = 15
        assert.strictEqual(state.prune.tools.get("task"), 15)
        // skill: current only (3)
        assert.strictEqual(state.prune.tools.get("skill"), 3)
        // todowrite: predecessor only (8)
        assert.strictEqual(state.prune.tools.get("todowrite"), 8)
    })

    it("appends predecessor blocks as inactive", () => {
        const state = makeDefaultState()
        // Add one existing block
        state.prune.messages.blocksById.set(100, { ...stubBlock(100), active: true })

        const predecessor: PersistedSessionState = {
            prune: {
                tools: {},
                messages: {
                    byMessageId: {},
                    blocksById: {
                        "1": { ...stubBlock(1), active: true },
                        "2": { ...stubBlock(2), active: true },
                    },
                    activeBlockIds: [],
                    activeByAnchorMessageId: {},
                    nextBlockId: 3,
                    nextRunId: 1,
                },
            },
            nudges: {
                contextLimitAnchors: [],
                turnNudgeAnchors: [],
                iterationNudgeAnchors: [],
            },
            stats: { pruneTokenCounter: 0, totalPruneTokens: 0 },
            lastUpdated: "2025-01-01T00:00:00.000Z",
        }

        mergeState(state, predecessor)

        assert.strictEqual(state.prune.messages.blocksById.size, 3)
        // Existing block unchanged
        assert.strictEqual(state.prune.messages.blocksById.get(100)?.active, true)
        // New blocks appended and marked inactive
        const block1 = state.prune.messages.blocksById.get(1)
        assert.ok(block1, "block 1 should be merged")
        assert.strictEqual(block1!.active, false)
        const block2 = state.prune.messages.blocksById.get(2)
        assert.ok(block2, "block 2 should be merged")
        assert.strictEqual(block2!.active, false)
    })

    it("accumulates stats.totalPruneTokens", () => {
        const state = makeDefaultState({
            stats: { pruneTokenCounter: 500, totalPruneTokens: 100_000 },
        })

        const predecessor: PersistedSessionState = {
            prune: {
                tools: {},
                messages: {
                    byMessageId: {},
                    blocksById: {},
                    activeBlockIds: [],
                    activeByAnchorMessageId: {},
                    nextBlockId: 1,
                    nextRunId: 1,
                },
            },
            nudges: {
                contextLimitAnchors: [],
                turnNudgeAnchors: [],
                iterationNudgeAnchors: [],
            },
            stats: { pruneTokenCounter: 200, totalPruneTokens: 50_000 },
            lastUpdated: "2025-01-01T00:00:00.000Z",
        }

        mergeState(state, predecessor)

        // totalPruneTokens accumulates: 100_000 + 50_000 = 150_000
        assert.strictEqual(state.stats.totalPruneTokens, 150_000)
    })

    it("resets pruneTokenCounter to 0 and currentTurn to 1", () => {
        const state = makeDefaultState({
            stats: { pruneTokenCounter: 999, totalPruneTokens: 10_000 },
            currentTurn: 42,
        })

        const predecessor: PersistedSessionState = {
            prune: {
                tools: {},
                messages: {
                    byMessageId: {},
                    blocksById: {},
                    activeBlockIds: [],
                    activeByAnchorMessageId: {},
                    nextBlockId: 1,
                    nextRunId: 1,
                },
            },
            nudges: {
                contextLimitAnchors: [],
                turnNudgeAnchors: [],
                iterationNudgeAnchors: [],
            },
            stats: { pruneTokenCounter: 0, totalPruneTokens: 0 },
            lastUpdated: "2025-01-01T00:00:00.000Z",
        }

        mergeState(state, predecessor)

        assert.strictEqual(state.stats.pruneTokenCounter, 0)
        assert.strictEqual(state.currentTurn, 1)
    })

    it("does not inherit any nudges from predecessor", () => {
        const state = makeDefaultState({
            nudges: buildNudges(2, 1, 0),
        })

        const predecessor: PersistedSessionState = {
            prune: {
                tools: {},
                messages: {
                    byMessageId: {},
                    blocksById: {},
                    activeBlockIds: [],
                    activeByAnchorMessageId: {},
                    nextBlockId: 1,
                    nextRunId: 1,
                },
            },
            nudges: {
                contextLimitAnchors: ["nudge-a", "nudge-b", "nudge-c"],
                turnNudgeAnchors: ["soft-1"],
                iterationNudgeAnchors: ["iter-99"],
            },
            stats: { pruneTokenCounter: 0, totalPruneTokens: 0 },
            lastUpdated: "2025-01-01T00:00:00.000Z",
        }

        mergeState(state, predecessor)

        // Nudges should be unchanged — predecessor nudges are NOT inherited
        assert.strictEqual(state.nudges.contextLimitAnchors.size, 2)
        assert.strictEqual(state.nudges.turnNudgeAnchors.size, 1)
        assert.strictEqual(state.nudges.iterationNudgeAnchors.size, 0)
    })

    it("handles undefined predecessor.stats gracefully", () => {
        const state = makeDefaultState({
            stats: { pruneTokenCounter: 100, totalPruneTokens: 5_000 },
        })

        const predecessor = {
            prune: {
                tools: {},
                messages: {
                    byMessageId: {},
                    blocksById: {},
                    activeBlockIds: [],
                    activeByAnchorMessageId: {},
                    nextBlockId: 1,
                    nextRunId: 1,
                },
            },
            nudges: {
                contextLimitAnchors: [],
                turnNudgeAnchors: [],
                iterationNudgeAnchors: [],
            },
            // stats is undefined
            lastUpdated: "2025-01-01T00:00:00.000Z",
        } as unknown as PersistedSessionState

        mergeState(state, predecessor)

        // totalPruneTokens should not change when predecessor.stats is missing
        assert.strictEqual(state.stats.totalPruneTokens, 5_000)
        // per-session counters still reset
        assert.strictEqual(state.stats.pruneTokenCounter, 0)
    })

    it("skips NaN block IDs from predecessor", () => {
        const state = makeDefaultState()

        const predecessor: PersistedSessionState = {
            prune: {
                tools: {},
                messages: {
                    byMessageId: {},
                    blocksById: {
                        "abc": { ...stubBlock(1), blockId: 1 },
                        "2": { ...stubBlock(2), blockId: 2 },
                    },
                    activeBlockIds: [],
                    activeByAnchorMessageId: {},
                    nextBlockId: 3,
                    nextRunId: 1,
                },
            },
            nudges: {
                contextLimitAnchors: [],
                turnNudgeAnchors: [],
                iterationNudgeAnchors: [],
            },
            stats: { pruneTokenCounter: 0, totalPruneTokens: 0 },
            lastUpdated: "2025-01-01T00:00:00.000Z",
        }

        mergeState(state, predecessor)

        // "abc" → NaN → skipped; "2" → 2 → merged
        assert.strictEqual(state.prune.messages.blocksById.size, 1)
        assert.ok(state.prune.messages.blocksById.has(2))
        assert.strictEqual(state.prune.messages.blocksById.get(2)!.active, false)
    })

    it("does not overwrite existing blocks from predecessor", () => {
        const state = makeDefaultState()
        // Existing block 1 with a specific summary
        const existing = { ...stubBlock(1), active: true, summary: "original summary" }
        state.prune.messages.blocksById.set(1, existing)

        const predecessor: PersistedSessionState = {
            prune: {
                tools: {},
                messages: {
                    byMessageId: {},
                    blocksById: {
                        "1": { ...stubBlock(1), active: true, summary: "different summary" },
                    },
                    activeBlockIds: [],
                    activeByAnchorMessageId: {},
                    nextBlockId: 2,
                    nextRunId: 1,
                },
            },
            nudges: {
                contextLimitAnchors: [],
                turnNudgeAnchors: [],
                iterationNudgeAnchors: [],
            },
            stats: { pruneTokenCounter: 0, totalPruneTokens: 0 },
            lastUpdated: "2025-01-01T00:00:00.000Z",
        }

        mergeState(state, predecessor)

        // Existing block should NOT be overwritten
        const block = state.prune.messages.blocksById.get(1)
        assert.ok(block)
        assert.strictEqual(block!.active, true, "existing block stays active")
        assert.strictEqual(block!.summary, "original summary")
    })
})

// ═══════════════════════════════════════════════════════════════════════════════
// evictExcessBlocks
// ═══════════════════════════════════════════════════════════════════════════════

describe("evictExcessBlocks", () => {
    it("removes exactly the excess blocks when over max", () => {
        const state = makeDefaultState({
            prune: {
                tools: new Map(),
                messages: buildPruneMessages(510),
            },
        })
        // All blocks 1-510 exist
        assert.strictEqual(state.prune.messages.blocksById.size, 510)

        const removed = evictExcessBlocks(state, 500)

        assert.strictEqual(removed, 10)
        assert.strictEqual(state.prune.messages.blocksById.size, 500)
    })

    it("keeps the newest blocks (highest blockId)", () => {
        const state = makeDefaultState({
            prune: {
                tools: new Map(),
                messages: buildPruneMessages(510),
            },
        })

        evictExcessBlocks(state, 500)

        // Oldest 10 (IDs 1-10) should be removed
        for (let i = 1; i <= 10; i++) {
            assert.strictEqual(
                state.prune.messages.blocksById.has(i),
                false,
                `block ${i} should be evicted`,
            )
        }
        // Newest 500 (IDs 11-510) should remain
        for (let i = 11; i <= 510; i++) {
            assert.strictEqual(
                state.prune.messages.blocksById.has(i),
                true,
                `block ${i} should be kept`,
            )
        }
    })

    it("returns 0 and does nothing when under max", () => {
        const state = makeDefaultState({
            prune: {
                tools: new Map(),
                messages: buildPruneMessages(200),
            },
        })

        const removed = evictExcessBlocks(state, 500)

        assert.strictEqual(removed, 0)
        assert.strictEqual(state.prune.messages.blocksById.size, 200)
    })

    it("returns 0 and does nothing when exactly at max", () => {
        const state = makeDefaultState({
            prune: {
                tools: new Map(),
                messages: buildPruneMessages(500),
            },
        })

        const removed = evictExcessBlocks(state, 500)

        assert.strictEqual(removed, 0)
        assert.strictEqual(state.prune.messages.blocksById.size, 500)
    })

    it("works with custom maxBlocks parameter", () => {
        const state = makeDefaultState({
            prune: {
                tools: new Map(),
                messages: buildPruneMessages(100),
            },
        })

        const removed = evictExcessBlocks(state, 50)

        assert.strictEqual(removed, 50)
        assert.strictEqual(state.prune.messages.blocksById.size, 50)
        // Remaining are IDs 51-100
        assert.strictEqual(state.prune.messages.blocksById.has(50), false)
        assert.strictEqual(state.prune.messages.blocksById.has(51), true)
        assert.strictEqual(state.prune.messages.blocksById.has(100), true)
    })
})

// ═══════════════════════════════════════════════════════════════════════════════
// buildResumeContext
// ═══════════════════════════════════════════════════════════════════════════════

describe("buildResumeContext", () => {
    it("builds context with session ID and chain depth", () => {
        const result = buildResumeContext("ses_abc123", 2, "/tmp/handoff.md", 15)

        assert.ok(result.includes("【接续会话】"))
        assert.ok(result.includes("ses_abc123"))
        assert.ok(result.includes("链深度 2"))
        assert.ok(result.includes("15 个上下文块"))
        assert.ok(result.includes("Handoff 文件: /tmp/handoff.md"))
    })

    it("omits handoff file line when path is null", () => {
        const result = buildResumeContext("ses_xyz", 1, null, 5)

        assert.ok(result.includes("【接续会话】"))
        assert.ok(result.includes("ses_xyz"))
        assert.ok(result.includes("链深度 1"))
        assert.ok(result.includes("5 个上下文块"))
        // Should NOT contain "Handoff 文件:" when null
        assert.strictEqual(result.includes("Handoff 文件:"), false)
    })

    it("includes correct blocksCount when zero", () => {
        const result = buildResumeContext("ses_zero", 3, "/tmp/handoff.md", 0)

        assert.ok(result.includes("0 个上下文块"))
    })

    it("produces non-empty output for valid inputs", () => {
        const result = buildResumeContext("ses_test", 1, null, 0)

        assert.ok(result.length > 0)
        assert.ok(result.includes("【接续会话】"))
        assert.ok(result.includes("ses_test"))
    })
})
