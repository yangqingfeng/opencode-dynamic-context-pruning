import { describe, it } from "node:test"
import assert from "node:assert/strict"

import {
    shouldChain,
    countNudgeAnchors,
    getCompressionBlockCount,
    getMessageCount,
    getTotalPruneTokens,
} from "../lib/session-chaining/chain-detector"
import { COMPOSITE_THRESHOLDS } from "../lib/session-chaining/thresholds"
import type {
    SessionState,
    Nudges,
    CompressionBlock,
    PruneMessagesState,
} from "../lib/state/types"
import type { PluginConfig, SessionChainingConfig } from "../lib/config"

// ── Helpers ───────────────────────────────────────────────────────────────────

/**
 * Build a minimal CompressionBlock stub for populating blocksById.
 * Only `blockId` and `runId` matter for uniqueness; the rest are defaults.
 */
function stubBlock(blockId: number): CompressionBlock {
    return {
        blockId,
        runId: 1,
        active: true,
        deactivatedByUser: false,
        compressedTokens: 0,
        summaryTokens: 0,
        durationMs: 0,
        topic: "",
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
        createdAt: 0,
        summary: "",
    }
}

function buildPruneMessages(
    blockCount: number = 0,
): PruneMessagesState {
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
    contextLimitCount: number = 0,
    turnNudgeCount: number = 0,
    iterationNudgeCount: number = 0,
): Nudges {
    const contextLimitAnchors = new Set<string>()
    for (let i = 0; i < contextLimitCount; i++) {
        contextLimitAnchors.add(`cl-${i}`)
    }
    const turnNudgeAnchors = new Set<string>()
    for (let i = 0; i < turnNudgeCount; i++) {
        turnNudgeAnchors.add(`tn-${i}`)
    }
    const iterationNudgeAnchors = new Set<string>()
    for (let i = 0; i < iterationNudgeCount; i++) {
        iterationNudgeAnchors.add(`in-${i}`)
    }
    return { contextLimitAnchors, turnNudgeAnchors, iterationNudgeAnchors }
}

function buildMessageIds(count: number = 0) {
    const byRawId = new Map<string, string>()
    for (let i = 0; i < count; i++) {
        byRawId.set(`raw-${i}`, `ref-${i}`)
    }
    return {
        byRawId,
        byRef: new Map<string, string>(),
        nextRef: count + 1,
    }
}

/**
 * Build a default SessionState with all required fields set to
 * neutral/zero values. Callers can override via spread.
 */
function makeDefaultState(overrides: Partial<SessionState> = {}): SessionState {
    return {
        sessionId: "test-session",
        isSubAgent: false,
        manualMode: false,
        compressPermission: undefined,
        pendingManualTrigger: null,
        prune: {
            tools: new Map(),
            messages: buildPruneMessages(),
        },
        nudges: buildNudges(),
        stats: {
            pruneTokenCounter: 0,
            totalPruneTokens: 0,
        },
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

const scDefaults: SessionChainingConfig = {
    enabled: true,
    autoContinue: false,
    maxChainDepth: 3,
    minMessages: 300,
    handoffDirectory: "document/exports/",
    includeCompressionBlocks: true,
    autoLoadState: true,
    allowSubAgentChaining: false,
}

function buildConfig(
    overrides: Partial<SessionChainingConfig> = {},
): PluginConfig {
    return {
        enabled: true,
        autoUpdate: false,
        debug: false,
        pruneNotification: "detailed",
        pruneNotificationType: "chat",
        commands: { enabled: true, protectedTools: [] },
        manualMode: { enabled: false, automaticStrategies: true },
        turnProtection: { enabled: false, turns: 4 },
        experimental: { allowSubAgents: false, customPrompts: false },
        protectedFilePatterns: [],
        compress: {
            mode: "range",
            permission: "allow",
            showCompression: false,
            summaryBuffer: true,
            maxContextLimit: 150000,
            minContextLimit: 50000,
            nudgeFrequency: 5,
            iterationNudgeThreshold: 15,
            nudgeForce: "soft",
            protectedTools: [],
            protectTags: false,
            protectUserMessages: false,
        },
        strategies: {
            deduplication: { enabled: true, protectedTools: [] },
            purgeErrors: { enabled: true, turns: 4, protectedTools: [] },
        },
        sessionChaining: { ...scDefaults, ...overrides },
    }
}

// ── shouldChain ───────────────────────────────────────────────────────────────

describe("shouldChain", () => {
    it("AC-1.1 returns true when all conditions are met", () => {
        const state = makeDefaultState({
            chainDepth: 0,
            handoffGenerated: false,
            isSubAgent: false,
            stats: { pruneTokenCounter: 0, totalPruneTokens: 500_000 },
            prune: {
                tools: new Map(),
                messages: buildPruneMessages(15),
            },
            nudges: buildNudges(3, 2, 0), // 3 + 2 = 5 total >= 3
            messageIds: buildMessageIds(400),
        })
        const config = buildConfig({
            enabled: true,
            maxChainDepth: 3,
            minMessages: 300,
            allowSubAgentChaining: false,
        })

        assert.equal(shouldChain(state, config, [], true), true)
    })

    it("AC-1.2 returns false when composite signals are insufficient", () => {
        const state = makeDefaultState({
            chainDepth: 0,
            handoffGenerated: false,
            isSubAgent: false,
            stats: { pruneTokenCounter: 0, totalPruneTokens: 200_000 },
            prune: {
                tools: new Map(),
                messages: buildPruneMessages(5),
            },
            nudges: buildNudges(0, 1, 0), // 1 total < 3
            messageIds: buildMessageIds(400),
        })
        const config = buildConfig({ enabled: true, minMessages: 300 })

        assert.equal(shouldChain(state, config, [], true), false)
    })

    it("AC-1.3 returns false when message count is below minMessages", () => {
        const state = makeDefaultState({
            chainDepth: 0,
            handoffGenerated: false,
            isSubAgent: false,
            stats: { pruneTokenCounter: 0, totalPruneTokens: 500_000 },
            prune: {
                tools: new Map(),
                messages: buildPruneMessages(15),
            },
            nudges: buildNudges(3, 2, 0),
            messageIds: buildMessageIds(200),
        })
        const config = buildConfig({ enabled: true, minMessages: 300 })

        assert.equal(shouldChain(state, config, [], true), false)
    })

    it("AC-1.4 returns false when sessionChaining is disabled", () => {
        const state = makeDefaultState({
            chainDepth: 0,
            handoffGenerated: false,
            isSubAgent: false,
            stats: { pruneTokenCounter: 0, totalPruneTokens: 500_000 },
            prune: {
                tools: new Map(),
                messages: buildPruneMessages(15),
            },
            nudges: buildNudges(3, 2, 0),
            messageIds: buildMessageIds(400),
        })
        const config = buildConfig({ enabled: false })

        assert.equal(shouldChain(state, config, [], true), false)
    })

    it("AC-1.5 returns false when sub-agent chaining is not allowed", () => {
        const state = makeDefaultState({
            chainDepth: 0,
            handoffGenerated: false,
            isSubAgent: true,
            stats: { pruneTokenCounter: 0, totalPruneTokens: 500_000 },
            prune: {
                tools: new Map(),
                messages: buildPruneMessages(15),
            },
            nudges: buildNudges(3, 2, 0),
            messageIds: buildMessageIds(400),
        })
        const config = buildConfig({
            enabled: true,
            allowSubAgentChaining: false,
        })

        assert.equal(shouldChain(state, config, [], true), false)
    })

    it("AC-1.6 returns false when handoff has already been generated", () => {
        const state = makeDefaultState({
            chainDepth: 0,
            handoffGenerated: true,
            isSubAgent: false,
            stats: { pruneTokenCounter: 0, totalPruneTokens: 500_000 },
            prune: {
                tools: new Map(),
                messages: buildPruneMessages(15),
            },
            nudges: buildNudges(3, 2, 0),
            messageIds: buildMessageIds(400),
        })
        const config = buildConfig({ enabled: true })

        assert.equal(shouldChain(state, config, [], true), false)
    })

    it("AC-1.7 returns false when chainDepth reaches maxChainDepth", () => {
        const state = makeDefaultState({
            chainDepth: 3,
            handoffGenerated: false,
            isSubAgent: false,
            stats: { pruneTokenCounter: 0, totalPruneTokens: 500_000 },
            prune: {
                tools: new Map(),
                messages: buildPruneMessages(15),
            },
            nudges: buildNudges(3, 2, 0),
            messageIds: buildMessageIds(400),
        })
        const config = buildConfig({
            enabled: true,
            maxChainDepth: 3,
        })

        assert.equal(shouldChain(state, config, [], true), false)
    })

    it("AC-1.8 returns true when all signals are exactly at boundary values", () => {
        const state = makeDefaultState({
            chainDepth: 0,
            handoffGenerated: false,
            isSubAgent: false,
            stats: {
                pruneTokenCounter: 0,
                totalPruneTokens: COMPOSITE_THRESHOLDS.minPruneTokens,
            },
            prune: {
                tools: new Map(),
                messages: buildPruneMessages(COMPOSITE_THRESHOLDS.minBlocks),
            },
            nudges: buildNudges(
                COMPOSITE_THRESHOLDS.minNudges,
                0,
                0,
            ), // nudges exactly at 3
            messageIds: buildMessageIds(COMPOSITE_THRESHOLDS.minMessages),
        })
        const config = buildConfig({
            enabled: true,
            maxChainDepth: 3,
            minMessages: COMPOSITE_THRESHOLDS.minMessages,
        })

        // All >= thresholds: prune=400_000 >= 400_000 ✓, blocks=10 >= 10 ✓,
        // nudges=3 >= 3 ✓ → 3 signals >= 2, messages=300 >= 300 ✓
        assert.equal(shouldChain(state, config, [], true), true)
    })

    it("AC-1.9 returns false when each signal is one unit below boundary", () => {
        const state = makeDefaultState({
            chainDepth: 0,
            handoffGenerated: false,
            isSubAgent: false,
            stats: {
                pruneTokenCounter: 0,
                totalPruneTokens: COMPOSITE_THRESHOLDS.minPruneTokens - 1,
            },
            prune: {
                tools: new Map(),
                messages: buildPruneMessages(COMPOSITE_THRESHOLDS.minBlocks - 1),
            },
            nudges: buildNudges(COMPOSITE_THRESHOLDS.minNudges - 1, 0, 0),
            messageIds: buildMessageIds(COMPOSITE_THRESHOLDS.minMessages - 1),
        })
        const config = buildConfig({
            enabled: true,
            maxChainDepth: 3,
            minMessages: COMPOSITE_THRESHOLDS.minMessages,
        })

        // prune=399_999 < 400_000 ✗, blocks=9 < 10 ✗,
        // nudges=2 < 3 ✗ → 0 signals < 2; also messages=299 < 300
        assert.equal(shouldChain(state, config, [], true), false)
    })
})

// ── countNudgeAnchors ─────────────────────────────────────────────────────────

describe("countNudgeAnchors", () => {
    it("sums contextLimitAnchors and turnNudgeAnchors, ignoring iterationNudgeAnchors", () => {
        const nudges = buildNudges(3, 2, 5) // iteration=5 should NOT be counted
        assert.equal(countNudgeAnchors(nudges), 5) // 3 + 2 = 5
    })

    it("returns zero when there are no anchors", () => {
        const nudges = buildNudges(0, 0, 0)
        assert.equal(countNudgeAnchors(nudges), 0)
    })
})

// ── getCompressionBlockCount ──────────────────────────────────────────────────

describe("getCompressionBlockCount", () => {
    it("returns the number of blocks in blocksById", () => {
        const state = makeDefaultState({
            prune: {
                tools: new Map(),
                messages: buildPruneMessages(7),
            },
        })
        assert.equal(getCompressionBlockCount(state), 7)
    })

    it("returns zero when blocksById is empty", () => {
        const state = makeDefaultState()
        assert.equal(getCompressionBlockCount(state), 0)
    })
})

// ── getMessageCount ───────────────────────────────────────────────────────────

describe("getMessageCount", () => {
    it("returns the size of byRawId", () => {
        const state = makeDefaultState({
            messageIds: buildMessageIds(250),
        })
        assert.equal(getMessageCount(state), 250)
    })

    it("returns zero for an empty byRawId map", () => {
        const state = makeDefaultState()
        assert.equal(getMessageCount(state), 0)
    })
})

// ── getTotalPruneTokens ───────────────────────────────────────────────────────

describe("getTotalPruneTokens", () => {
    it("returns the stored totalPruneTokens value", () => {
        const state = makeDefaultState({
            stats: { pruneTokenCounter: 0, totalPruneTokens: 123_456 },
        })
        assert.equal(getTotalPruneTokens(state), 123_456)
    })

    it("returns zero when no tokens have been pruned", () => {
        const state = makeDefaultState()
        assert.equal(getTotalPruneTokens(state), 0)
    })
})
