import { describe, it, after } from "node:test"
import assert from "node:assert/strict"
import * as fs from "fs"
import * as os from "os"
import { shouldChain } from "../lib/session-chaining/chain-detector"
import { executeChain } from "../lib/session-chaining/chain-executor"
import { COMPOSITE_THRESHOLDS } from "../lib/session-chaining/thresholds"
import type {
    SessionState,
    WithParts,
    CompressionBlock,
    Nudges,
    PruneMessagesState,
} from "../lib/state/types"
import type { PluginConfig, SessionChainingConfig } from "../lib/config"

// ── Mock helpers (mirror auto-continue.test.ts patterns) ──────────────────────

function makeMock(impl?: (...args: any[]) => any): any {
    const calls: { arguments: any[] }[] = []
    const fn = (...args: any[]) => {
        calls.push({ arguments: [...args] })
        if (impl) return impl(...args)
    }
    fn.mock = { calls, callCount: () => calls.length }
    return fn
}

function makeRejectMock(error: Error): any {
    return makeMock(() => { throw error })
}

// ── State helpers (mirror session-chaining.test.ts patterns) ──────────────────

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

// ── Config helpers ────────────────────────────────────────────────────────────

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

// ── Message helpers ───────────────────────────────────────────────────────────

function makeMessage(role: string, text: string): WithParts {
    return {
        info: { role, time: { created: Date.now() } },
        parts: [{ type: "text", text }],
    } as unknown as WithParts
}

function noopLogger(): any {
    return {
        info: makeMock(),
        warn: makeMock(),
        error: makeMock(),
        debug: makeMock(),
    }
}

// ═══════════════════════════════════════════════════════════════════════════════
// F1–F10 Failure Mode Boundary Tests
// ═══════════════════════════════════════════════════════════════════════════════

const BOUNDARY_HANDOFF_DIR = os.tmpdir() + "/dcp-test-boundary"

describe("F1: session.create failure", () => {
    after(() => {
        try {
            fs.rmSync(BOUNDARY_HANDOFF_DIR, { recursive: true, force: true })
        } catch { /* best-effort */ }
    })

    it("returns handoff without newSessionId on network error", async () => {
        const sessionId = "test-f1-ses"
        const mockCreate = makeRejectMock(new Error("Network error"))
        const client = {
            session: { create: mockCreate, prompt: makeMock() },
            tui: { showToast: makeMock() },
        }
        const state = makeDefaultState({ sessionId })
        const config = buildConfig({
            autoContinue: true,
            handoffDirectory: BOUNDARY_HANDOFF_DIR,
        })
        const messages: WithParts[] = [makeMessage("user", "Test")]
        const logger = noopLogger()

        const result = await executeChain({ client, state, config, messages, logger })

        assert.ok(result.handoff !== null, "handoff should not be null")
        assert.strictEqual(result.newSessionId, undefined)
        assert.match(result.error ?? "", /Failed to auto-continue/)
        assert.strictEqual(mockCreate.mock.callCount(), 1)
    })
})

describe("F2: handoff directory unwritable", () => {
    after(() => {
        try {
            fs.rmSync(BOUNDARY_HANDOFF_DIR, { recursive: true, force: true })
        } catch { /* best-effort */ }
    })

    it("returns handoff with write-failure error on unwritable path", async () => {
        const sessionId = "test-f2-ses"
        const client = {
            session: { create: makeMock(), prompt: makeMock() },
            tui: { showToast: makeMock() },
        }
        const state = makeDefaultState({ sessionId })
        const config = buildConfig({
            autoContinue: false,
            // /dev/null is a character device, not a directory — mkdirSync(recursive) will fail
            handoffDirectory: "/dev/null/nope",
        })
        const messages: WithParts[] = [makeMessage("user", "Test")]
        const logger = noopLogger()

        const result = await executeChain({ client, state, config, messages, logger })

        assert.ok(result.handoff !== null, "handoff should not be null")
        assert.match(result.error ?? "", /Failed to write/)
    })
})

// ── F3–F10: shouldChain boundary tests ────────────────────────────────────────

describe("F3: empty messages list", () => {
    it("shouldChain works correctly based on state alone", () => {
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
        const config = buildConfig({
            enabled: true,
            maxChainDepth: 3,
            minMessages: 300,
        })

        // shouldChain only uses state + overMaxLimit; messages are unused
        const result = shouldChain(state, config, [], true)
        assert.strictEqual(result, true)
    })
})

describe("F4: max chainDepth reached", () => {
    it("returns false when state.chainDepth equals config.maxChainDepth", () => {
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

        const result = shouldChain(state, config, [], true)
        assert.strictEqual(result, false)
    })
})

describe("F5: handoffGenerated already true", () => {
    it("returns false when state.handoffGenerated is true", () => {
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

        const result = shouldChain(state, config, [], true)
        assert.strictEqual(result, false)
    })
})

describe("F6: sub-agent session blocked", () => {
    it("returns false when isSubAgent=true and allowSubAgentChaining=false", () => {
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

        const result = shouldChain(state, config, [], true)
        assert.strictEqual(result, false)
    })
})

describe("F7: config disabled", () => {
    it("returns false when sessionChaining.enabled is false", () => {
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

        const result = shouldChain(state, config, [], true)
        assert.strictEqual(result, false)
    })
})

describe("F8: zero values boundary", () => {
    it("returns false when all counters are zero", () => {
        const state = makeDefaultState({
            chainDepth: 0,
            handoffGenerated: false,
            isSubAgent: false,
            stats: { pruneTokenCounter: 0, totalPruneTokens: 0 },
            prune: {
                tools: new Map(),
                messages: buildPruneMessages(0),
            },
            nudges: buildNudges(0, 0, 0),
            messageIds: buildMessageIds(0),
        })
        const config = buildConfig({
            enabled: true,
            minMessages: 300,
        })

        // 0 tokens < 400000, 0 blocks < 10, 0 nudges < 3 → 0/3 signals
        // Also 0 messages < 300 → fails both level 3 and level 4
        const result = shouldChain(state, config, [], true)
        assert.strictEqual(result, false)
    })
})

describe("F9: exactly 2 of 3 signals pass", () => {
    it("returns true when 2 signals meet threshold", () => {
        const state = makeDefaultState({
            chainDepth: 0,
            handoffGenerated: false,
            isSubAgent: false,
            // Signal 1: prune tokens >= 400000 → PASS
            stats: { pruneTokenCounter: 0, totalPruneTokens: 500_000 },
            prune: {
                tools: new Map(),
                // Signal 2: blocks = 0 < 10 → FAIL
                messages: buildPruneMessages(0),
            },
            // Signal 3: nudges = 5 >= 3 → PASS
            nudges: buildNudges(5, 0, 0),
            messageIds: buildMessageIds(400),
        })
        const config = buildConfig({
            enabled: true,
            minMessages: 300,
            maxChainDepth: 3,
        })

        const result = shouldChain(state, config, [], true)
        assert.strictEqual(result, true)
    })
})

describe("F10: exactly 1 of 3 signals pass", () => {
    it("returns false when only 1 signal meets threshold", () => {
        const state = makeDefaultState({
            chainDepth: 0,
            handoffGenerated: false,
            isSubAgent: false,
            // Signal 1: prune tokens >= 400000 → PASS
            stats: { pruneTokenCounter: 0, totalPruneTokens: 500_000 },
            prune: {
                tools: new Map(),
                // Signal 2: blocks = 0 < 10 → FAIL
                messages: buildPruneMessages(0),
            },
            // Signal 3: nudges = 1 < 3 → FAIL
            nudges: buildNudges(1, 0, 0),
            messageIds: buildMessageIds(400),
        })
        const config = buildConfig({
            enabled: true,
            minMessages: 300,
            maxChainDepth: 3,
        })

        const result = shouldChain(state, config, [], true)
        assert.strictEqual(result, false)
    })
})
