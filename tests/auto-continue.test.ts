import { describe, it, after } from "node:test"
import assert from "node:assert/strict"
import * as fs from "fs"
import * as os from "os"
import { executeChain } from "../lib/session-chaining/chain-executor"
import type {
    SessionState,
    WithParts,
    CompressionBlock,
    Nudges,
    PruneMessagesState,
} from "../lib/state/types"
import type { PluginConfig, SessionChainingConfig } from "../lib/config"

// Mimics node:test mock.fn() API when the runtime (Bun) does not support it.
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

// ── State Helpers (mirror patterns from session-chaining.test.ts) ─────────────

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

function makeDefaultState(
    overrides: Partial<SessionState> = {},
): SessionState {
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

// ── Config Helpers ────────────────────────────────────────────────────────────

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

// ── Message Helpers ───────────────────────────────────────────────────────────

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

// ── Test Suite ────────────────────────────────────────────────────────────────

const TEST_HANDOFF_DIR = os.tmpdir() + "/dcp-test-auto-continue"

describe("executeChain - autoContinue behavior", () => {
    after(() => {
        try {
            fs.rmSync(TEST_HANDOFF_DIR, { recursive: true, force: true })
        } catch {
            /* best-effort cleanup */
        }
    })

    it("autoContinue=true creates session and delivers prompt", async () => {
        const sessionId = "test-ses-auto-1"
        const newSessionId = "new-ses-123"

        const mockCreate = makeMock(() => ({ id: newSessionId }))
        const mockPrompt = makeMock()
        const client = {
            session: { create: mockCreate, prompt: mockPrompt },
            tui: { showToast: makeMock() },
        }

        const state = makeDefaultState({ sessionId })
        const config = buildConfig({
            autoContinue: true,
            handoffDirectory: TEST_HANDOFF_DIR,
        })
        const messages: WithParts[] = [
            makeMessage("user", "Implement the login feature"),
            makeMessage("assistant", "Planning login flow. MUST use bcrypt."),
        ]
        const logger = noopLogger()

        const result = await executeChain({
            client,
            state,
            config,
            messages,
            logger,
        })

        assert.ok(result.handoff !== null, "handoff should not be null")
        assert.strictEqual(result.newSessionId, newSessionId)
        assert.strictEqual(result.error, undefined)

        assert.strictEqual(mockCreate.mock.callCount(), 1)
        assert.deepStrictEqual(mockCreate.mock.calls[0].arguments[0], {
            body: { parentID: sessionId },
        })

        assert.strictEqual(mockPrompt.mock.callCount(), 1)
        const promptArg = mockPrompt.mock.calls[0].arguments[0]
        assert.strictEqual(promptArg.path.id, newSessionId)
        assert.strictEqual(promptArg.body.noReply, true)
        assert.ok(Array.isArray(promptArg.body.parts))
        assert.strictEqual(promptArg.body.parts[0].type, "text")
        assert.ok(typeof promptArg.body.parts[0].text === "string")
        assert.ok((promptArg.body.parts[0].text as string).length > 0)
    })

    it("autoContinue=false does not create session", async () => {
        const sessionId = "test-ses-auto-2"

        const mockCreate = makeMock()
        const client = {
            session: { create: mockCreate, prompt: makeMock() },
            tui: { showToast: makeMock() },
        }

        const state = makeDefaultState({ sessionId })
        const config = buildConfig({
            autoContinue: false,
            handoffDirectory: TEST_HANDOFF_DIR,
        })
        const messages: WithParts[] = [
            makeMessage("user", "Test message"),
        ]
        const logger = noopLogger()

        const result = await executeChain({
            client,
            state,
            config,
            messages,
            logger,
        })

        assert.ok(result.handoff !== null, "handoff should not be null")
        assert.strictEqual(result.newSessionId, undefined)
        assert.strictEqual(result.error, undefined)
        assert.strictEqual(
            mockCreate.mock.callCount(),
            0,
            "session.create should NOT be called",
        )
    })

    it("autoContinue handles session.create failure gracefully", async () => {
        const sessionId = "test-ses-auto-3"

        const mockCreate = makeRejectMock(new Error("Network error"))
        const client = {
            session: { create: mockCreate, prompt: makeMock() },
            tui: { showToast: makeMock() },
        }

        const state = makeDefaultState({ sessionId })
        const config = buildConfig({
            autoContinue: true,
            handoffDirectory: TEST_HANDOFF_DIR,
        })
        const messages: WithParts[] = [
            makeMessage("user", "Test message"),
        ]
        const logger = noopLogger()

        const result = await executeChain({
            client,
            state,
            config,
            messages,
            logger,
        })

        assert.ok(
            result.handoff !== null,
            "handoff should not be null — file still written",
        )
        assert.match(result.error ?? "", /Failed to auto-continue/)
        assert.strictEqual(mockCreate.mock.callCount(), 1)

        assert.ok(result.handoff.filePath, "handoff filePath should be set")
        assert.ok(
            fs.existsSync(result.handoff.filePath),
            "handoff file should exist on disk",
        )
    })

    it("autoContinue handles prompt delivery failure as non-fatal", async () => {
        const sessionId = "test-ses-auto-4"
        const newSessionId = "new-ses-456"

        const mockCreate = makeMock(() => ({ id: newSessionId }))
        const mockPrompt = makeRejectMock(
            new Error("Prompt delivery failed"),
        )
        const client = {
            session: { create: mockCreate, prompt: mockPrompt },
            tui: { showToast: makeMock() },
        }

        const state = makeDefaultState({ sessionId })
        const config = buildConfig({
            autoContinue: true,
            handoffDirectory: TEST_HANDOFF_DIR,
        })
        const messages: WithParts[] = [
            makeMessage("user", "Test prompt"),
        ]
        const logger = noopLogger()

        const result = await executeChain({
            client,
            state,
            config,
            messages,
            logger,
        })

        assert.ok(result.handoff !== null, "handoff should not be null")
        assert.strictEqual(
            result.newSessionId,
            newSessionId,
            "newSessionId should still be set",
        )
        assert.strictEqual(
            result.error,
            undefined,
            "prompt failure should be non-fatal",
        )
        assert.strictEqual(mockCreate.mock.callCount(), 1)
        assert.strictEqual(mockPrompt.mock.callCount(), 1)
    })

    it("writes handoff file atomically with expected content", async () => {
        const sessionId = "test-ses-atomic-1"

        const client = {
            session: { create: makeMock(), prompt: makeMock() },
            tui: { showToast: makeMock() },
        }
        const state = makeDefaultState({ sessionId })
        const config = buildConfig({
            autoContinue: false,
            handoffDirectory: TEST_HANDOFF_DIR,
        })
        const messages: WithParts[] = [
            makeMessage("user", "Implement feature Y"),
            makeMessage(
                "assistant",
                "Here is the plan. MUST follow SOLID principles.",
            ),
        ]
        const logger = noopLogger()

        const result = await executeChain({
            client,
            state,
            config,
            messages,
            logger,
        })

        assert.ok(result.handoff !== null)
        assert.ok(
            result.handoff.filePath,
            "handoff filePath should be set",
        )
        assert.ok(
            fs.existsSync(result.handoff.filePath),
            "handoff file should exist on disk",
        )

        const content = fs.readFileSync(result.handoff.filePath, "utf-8")
        assert.ok(content.includes("# DCP"), "should have DCP header")
        assert.ok(
            content.includes("接续"),
            "should mention session chaining",
        )
        assert.ok(
            content.includes("流水线状态"),
            "should have pipeline status section",
        )
        assert.ok(
            content.includes("活跃任务"),
            "should have active tasks section",
        )
        assert.ok(
            content.includes("关键约束"),
            "should have key constraints section",
        )
    })
})
