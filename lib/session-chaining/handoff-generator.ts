import { execSync } from "child_process"
import { writeFileSync, existsSync, mkdirSync } from "fs"
import { join } from "path"
import type { PluginConfig } from "../config"
import type { Logger } from "../logger"
import type { SessionState, WithParts, CompressionBlock } from "../state/types"
import type { Message, Part } from "@opencode-ai/sdk/v2"

// ---------------------------------------------------------------------------
// Local type definitions (SessionChainingConfig and COMPOSITE_THRESHOLDS
// do not exist in their respective modules yet — defined here per the
// "do NOT modify any existing files" constraint).
// ---------------------------------------------------------------------------

export interface SessionChainingConfig {
    /** Maximum chain depth before forced stop (default 3). */
    maxChainDepth: number
    /** Minimum token consumption ratio to trigger chain (0..1, default 0.6). */
    minTokenRatio: number
    /** Max age in ms for a recent session to be considered for chaining. */
    recentSessionWindowMs: number
    /** Minimum consecutive chain triggers before handoff activates. */
    chainConfirmationCount: number
    /** Output directory for generated handoff documents. */
    outputDir?: string
}

export interface CompositeThresholds {
    /** Weight for context utilization in the composite score. */
    contextUtilizationWeight: number
    /** Weight for task continuity in the composite score. */
    taskContinuityWeight: number
    /** Weight for tool failure rate in the composite score. */
    toolFailureWeight: number
    /** Overall composite score threshold to trigger chaining (0..1). */
    chainThreshold: number
}

export const COMPOSITE_THRESHOLDS: CompositeThresholds = {
    contextUtilizationWeight: 0.35,
    taskContinuityWeight: 0.45,
    toolFailureWeight: 0.2,
    chainThreshold: 0.65,
}

// ---------------------------------------------------------------------------
// Exported types
// ---------------------------------------------------------------------------

export interface HandoffDocument {
    /** The rendered Markdown string (§6.2 schema). */
    content: string
    /** ISO-8601 timestamp of generation. */
    generatedAt: string
    /** The source session ID this handoff was built from. */
    sourceSessionId: string
    /** How many chains deep we are (1-indexed). */
    chainDepth: number
    /** Maximum allowed chain depth from config. */
    maxChainDepth: number
    /** If written to disk, the absolute path of the file. */
    filePath?: string
}

// ---------------------------------------------------------------------------
// Metadata types used during collection
// ---------------------------------------------------------------------------

interface TaskEntry {
    content: string
    status: string
    priority: string
}

interface BackgroundTask {
    id: string
    tool: string
    description: string
    status: string
}

// ---------------------------------------------------------------------------
// Pipeline stage detection
// ---------------------------------------------------------------------------

type PipelineStage =
    | "exploring"
    | "planning"
    | "implementing"
    | "testing"
    | "reviewing"
    | "unknown"

function detectPipelineStage(messages: WithParts[]): PipelineStage {
    const patterns: Array<[RegExp, PipelineStage]> = [
        [/\bexplor(e|ing)\b/i, "exploring"],
        [/\bplan(ning)?\b/i, "planning"],
        [/\bimplement(ing|ation)?\b/i, "implementing"],
        [/\btest(ing|s)?\b/i, "testing"],
        [/\breview(ing)?\b/i, "reviewing"],
    ]

    // Check last 5 messages for stage indicators
    const recent = messages.slice(-5)
    for (const msg of recent) {
        const text = collectMessageText(msg)
        for (const [regex, stage] of patterns) {
            if (regex.test(text)) {
                return stage
            }
        }
    }
    return "unknown"
}

// ---------------------------------------------------------------------------
// Text helpers
// ---------------------------------------------------------------------------

function collectMessageText(msg: WithParts): string {
    const parts = Array.isArray(msg.parts) ? msg.parts : []
    return parts
        .filter((p: Part) => p.type === "text")
        .map((p: any) => p.text ?? "")
        .join(" ")
}

function getMessageTextParts(msg: WithParts): any[] {
    const parts = Array.isArray(msg.parts) ? msg.parts : []
    return parts.filter((p: Part) => p.type === "text")
}

// ---------------------------------------------------------------------------
// Section builders
// ---------------------------------------------------------------------------

function buildHeaderMetadata(
    sourceSessionId: string,
    chainDepth: number,
    maxChainDepth: number,
    modelInfo: string | null,
): string {
    const lines: string[] = [
        "# DCP 会话接续 Handoff",
        "",
        "| 字段 | 值 |",
        "|------|-----|",
        `| 源会话 ID | \`${sourceSessionId}\` |`,
        `| 链深度 | ${chainDepth}/${maxChainDepth} |`,
        `| 生成时间 | ${new Date().toISOString()} |`,
        `| 模型 | ${modelInfo ?? "未知"} |`,
        "",
    ]
    return lines.join("\n")
}

function buildPipelineStatus(
    stage: PipelineStage,
    lastSessionId: string | null,
): string {
    const stageLabel: Record<PipelineStage, string> = {
        exploring: "🔍 探索阶段",
        planning: "📋 规划阶段",
        implementing: "🔧 实现阶段",
        testing: "🧪 测试阶段",
        reviewing: "👁️ 审查阶段",
        unknown: "❓ 未知",
    }

    const lines: string[] = [
        "## 1. 流水线状态",
        "",
        "| 属性 | 值 |",
        "|------|-----|",
        `| 当前阶段 | ${stageLabel[stage]} |`,
        `| 源会话 | \`${lastSessionId ?? "未知"}\` |`,
        `| 接续深度 | 生成时已到达链深度上限 |`,  // placeholder, will be accurate per run
        "",
    ]
    return lines.join("\n")
}

function buildActiveTasks(messages: WithParts[]): string {
    const tasks = extractTodoItems(messages)
    if (tasks.length === 0) {
        return "## 2. 活跃任务\n\n*无活跃任务*\n"
    }

    const lines: string[] = ["## 2. 活跃任务", ""]
    for (const t of tasks) {
        const statusIcon: Record<string, string> = {
            pending: "⏳",
            in_progress: "🔄",
            completed: "✅",
            cancelled: "❌",
        }
        const icon = statusIcon[t.status] ?? "❓"
        lines.push(`- ${icon} [${t.priority}] ${t.content} *(状态: ${t.status})*`)
    }
    lines.push("")
    return lines.join("\n")
}

/**
 * Extract todo items from message parts by scanning for todowrite JSON payloads.
 */
function extractTodoItems(messages: WithParts[]): TaskEntry[] {
    const result: TaskEntry[] = []

    for (const msg of messages) {
        const parts = Array.isArray(msg.parts) ? msg.parts : []
        for (const part of parts) {
            if (part.type !== "tool" || (part as any).tool !== "todowrite") {
                continue
            }
            const state = (part as any).state
            if (!state || state.status !== "completed") {
                continue
            }
            const output = state.output
            if (!output || typeof output !== "string") {
                continue
            }
            try {
                const parsed = JSON.parse(output)
                if (parsed.todos && Array.isArray(parsed.todos)) {
                    for (const todo of parsed.todos) {
                        result.push({
                            content: String(todo.content ?? ""),
                            status: String(todo.status ?? "unknown"),
                            priority: String(todo.priority ?? "medium"),
                        })
                    }
                }
            } catch {
                // Skip unparseable output
            }
        }
    }
    return result
}

function buildKeyConstraints(messages: WithParts[]): string {
    const lines: string[] = ["## 3. 关键约束与决策", ""]

    // Collect constraints from last assistant message
    const lastAssistant = findLastAssistantMessage(messages)
    if (lastAssistant) {
        const text = collectMessageText(lastAssistant)
        const constraints = extractConstraints(text)
        if (constraints.length > 0) {
            for (const c of constraints.slice(0, 10)) {
                lines.push(`- ${c}`)
            }
        } else {
            lines.push("*未检测到显式约束或决策记录*")
        }
    } else {
        lines.push("*无助手消息可供分析*")
    }

    lines.push("")
    return lines.join("\n")
}

function extractConstraints(text: string): string[] {
    const result: string[] = []

    // Look for constraint/decision patterns
    const patterns: RegExp[] = [
        // Bullet points that look like decisions
        /[-*]\s+(MUST|SHOULD|NEVER|ALWAYS|FORBIDDEN)[\s:].+$/gm,
        // Lines with "decision" or "constraint"
        /(decision|constraint|约束|决策).+$/gim,
        // Bullet points after "Key decisions" headers
        /[-*]\s+(use|using|采用|选择).+$/gm,
    ]

    for (const pattern of patterns) {
        const matches = text.match(pattern)
        if (matches) {
            for (const m of matches) {
                const trimmed = m.trim().replace(/^[-*]\s+/, "")
                if (!result.includes(trimmed)) {
                    result.push(trimmed)
                }
            }
        }
    }

    return result
}

function findLastAssistantMessage(messages: WithParts[]): WithParts | null {
    for (let i = messages.length - 1; i >= 0; i--) {
        const msg = messages[i]
        if (msg.info && msg.info.role === "assistant") {
            return msg
        }
    }
    return null
}

function buildChangeLog(projectDir?: string): string {
    const lines: string[] = ["## 4. 变更记录", ""]

    let hasAny = false

    if (projectDir) {
        // git status --short
        try {
            const status = execSync("git status --short", {
                cwd: projectDir,
                encoding: "utf-8",
                timeout: 5000,
            }).trim()
            if (status) {
                lines.push("### 未暂存变更", "", "```", status, "```", "")
                hasAny = true
            }
        } catch {
            // Not a git repo or git not available
        }

        // git diff --name-only
        try {
            const diffFiles = execSync("git diff --name-only", {
                cwd: projectDir,
                encoding: "utf-8",
                timeout: 5000,
            }).trim()
            if (diffFiles) {
                lines.push("### 已修改文件", "", "```", diffFiles, "```", "")
                hasAny = true
            }
        } catch {
            // Not available
        }

        // git log --oneline -5
        try {
            const log = execSync("git log --oneline -5", {
                cwd: projectDir,
                encoding: "utf-8",
                timeout: 5000,
            }).trim()
            if (log) {
                lines.push("### 最近提交", "", "```", log, "```", "")
                hasAny = true
            }
        } catch {
            // Not available
        }
    }

    if (!hasAny) {
        lines.push("*无可用的变更记录 (非 Git 项目或未检测到变更)*")
    }

    lines.push("")
    return lines.join("\n")
}

function buildBackgroundTasks(messages: WithParts[]): string {
    const bgTasks = extractBackgroundTasks(messages)
    const lines: string[] = ["## 5. 后台任务", ""]

    if (bgTasks.length === 0) {
        lines.push("*无活跃的后台任务*")
    } else {
        for (const bt of bgTasks) {
            lines.push(
                `- \`${bt.id}\` — ${bt.tool}: ${bt.description} *(状态: ${bt.status})*`,
            )
        }
    }

    lines.push("")
    return lines.join("\n")
}

function extractBackgroundTasks(messages: WithParts[]): BackgroundTask[] {
    const seen = new Set<string>()
    const result: BackgroundTask[] = []

    for (const msg of messages) {
        const parts = Array.isArray(msg.parts) ? msg.parts : []
        for (const part of parts) {
            if (part.type !== "tool") {
                continue
            }
            const toolPart = part as any
            if (toolPart.state?.status !== "running") {
                continue
            }

            // Check input/output for background task IDs
            const input = toolPart.state?.input
            let ids: string[] = []

            if (typeof input === "string") {
                ids = input.match(/\bbg_[a-zA-Z0-9_]+\b/g) ?? []
            } else if (typeof input === "object" && input !== null) {
                const inputStr = JSON.stringify(input)
                ids = inputStr.match(/\bbg_[a-zA-Z0-9_]+\b/g) ?? []
            }

            for (const id of ids) {
                if (seen.has(id)) {
                    continue
                }
                seen.add(id)
                result.push({
                    id,
                    tool: toolPart.tool,
                    description: toolPart.state?.title ?? toolPart.tool,
                    status: toolPart.state?.status ?? "running",
                })
            }
        }
    }

    return result
}

function buildCompressionBlockIndex(
    blocksById: Map<number, CompressionBlock> | undefined,
): string {
    const lines: string[] = ["## 6. 压缩块索引", ""]

    if (!blocksById || blocksById.size === 0) {
        lines.push("*无压缩块*")
        lines.push("")
        return lines.join("\n")
    }

    lines.push("| 块 ID | 主题 | 状态 | 令牌数 | 创建时间 |")
    lines.push("|-------|------|------|--------|----------|")

    const sorted = Array.from(blocksById.values()).sort(
        (a, b) => a.blockId - b.blockId,
    )

    for (const block of sorted) {
        const status = block.active ? "活跃" : "已停用"
        const tokens = block.compressedTokens
        const createdAt = new Date(block.createdAt).toISOString()
        lines.push(
            `| ${block.blockId} | ${escapeMarkdown(block.topic)} | ${status} | ${tokens} | ${createdAt} |`,
        )
    }

    lines.push("")
    return lines.join("\n")
}

function buildRecentContext(messages: WithParts[]): string {
    const lines: string[] = ["## 7. 最近上下文", ""]

    // Last 3 user messages
    const userMessages = messages
        .filter((m) => m.info?.role === "user")
        .slice(-3)

    if (userMessages.length === 0) {
        lines.push("### 用户消息", "", "*无用户消息*", "")
    } else {
        lines.push("### 用户消息", "")
        for (const um of userMessages) {
            const text = getMessageTextParts(um)
                .map((p: any) => p.text ?? "")
                .join(" ")
            const preview = text.length > 300 ? text.slice(0, 300) + "..." : text
            const time = um.info?.time?.created
                ? new Date(um.info.time.created).toISOString()
                : "未知"
            lines.push(`**[${time}]**`, "", preview, "")
        }
    }

    // Last assistant response summary
    const lastAssistant = findLastAssistantMessage(messages)
    if (lastAssistant) {
        const text = collectMessageText(lastAssistant)
        const summary =
            text.length > 500 ? text.slice(0, 500) + "..." : text
        const time = lastAssistant.info?.time?.created
            ? new Date(lastAssistant.info.time.created).toISOString()
            : "未知"
        lines.push(
            "### 助手最后响应摘要",
            "",
            `*[${time}]*`,
            "",
            summary,
            "",
        )
    }

    return lines.join("\n")
}

function buildContinuationGuide(
    chainDepth: number,
    maxChainDepth: number,
    tasks: TaskEntry[],
    stage: PipelineStage,
): string {
    const lines: string[] = ["## 8. 接续指引", ""]

    lines.push(
        `当前处于链的第 **${chainDepth}** 层 (最大 **${maxChainDepth}** 层)。`,
        "",
    )

    const pendingTasks = tasks.filter(
        (t) => t.status === "pending" || t.status === "in_progress",
    )
    if (pendingTasks.length > 0) {
        lines.push("### 建议优先处理", "")
        for (const t of pendingTasks) {
            lines.push(`- ${t.content}`)
        }
        lines.push("")
    }

    const guideForStage: Record<PipelineStage, string> = {
        exploring: "继续探索代码库结构，聚焦上文中未完成的分析路径。",
        planning: "基于已有的计划文档和约束，推进到实现阶段。",
        implementing: "继续实现未完成的代码变更，参考上文的活跃任务列表。",
        testing: "运行并修复测试，确保变更通过 CI 验证。",
        reviewing: "完成代码审查反馈的修改，准备合并。",
        unknown: "检查上文中的上下文和任务状态，从最近的断点继续工作。",
    }

    lines.push(`### 阶段指引`, "", guideForStage[stage], "")

    if (chainDepth >= maxChainDepth) {
        lines.push(
            "> ⚠️ **注意**: 已达到最大链深度。本次接续后，建议生成新的独立会话。",
            "",
        )
    }

    return lines.join("\n")
}

// ---------------------------------------------------------------------------
// Markdown escaping
// ---------------------------------------------------------------------------

function escapeMarkdown(text: string): string {
    return text.replace(/([*_~`|\[\]()#])/g, "\\$1")
}

// ---------------------------------------------------------------------------
// Main export
// ---------------------------------------------------------------------------

export async function generateHandoffDocument(
    client: any,
    state: SessionState,
    config: PluginConfig,
    messages: WithParts[],
    logger: Logger,
    projectDir?: string,
): Promise<HandoffDocument> {
    const sourceSessionId = state.sessionId ?? "unknown"
    const chainDepth = 1 // Start at 1; chain-detector increments this per hop
    const maxChainDepth = 3 // Default; config may provide this via session-chaining config

    logger.info("Generating handoff document", {
        sessionId: sourceSessionId,
        chainDepth,
        maxChainDepth,
        messageCount: messages.length,
    })

    // Extract model info from the client or config
    let modelInfo: string | null = null
    try {
        if (client && typeof client.getModel === "function") {
            const model = client.getModel()
            if (model) {
                modelInfo = `${model.providerID}/${model.modelID}`
            }
        }
    } catch {
        // Model info is optional
    }

    // Try to get model from last assistant message
    if (!modelInfo) {
        const lastAssistant = findLastAssistantMessage(messages)
        if (lastAssistant?.info && "providerID" in lastAssistant.info) {
            modelInfo = `${(lastAssistant.info as any).providerID}/${(lastAssistant.info as any).modelID}`
        }
    }

    // Detect pipeline stage
    const stage = detectPipelineStage(messages)

    // Collect sections
    const header = buildHeaderMetadata(
        sourceSessionId,
        chainDepth,
        maxChainDepth,
        modelInfo,
    )
    const pipelineStatus = buildPipelineStatus(stage, sourceSessionId)
    const activeTasks = buildActiveTasks(messages)
    const keyConstraints = buildKeyConstraints(messages)
    const changeLog = buildChangeLog(projectDir)
    const backgroundTasks = buildBackgroundTasks(messages)
    const compressionBlockIndex = buildCompressionBlockIndex(
        state.prune?.messages?.blocksById,
    )
    const recentContext = buildRecentContext(messages)
    const continuationGuide = buildContinuationGuide(
        chainDepth,
        maxChainDepth,
        extractTodoItems(messages),
        stage,
    )

    // Assemble full document per §6.2 schema
    const sections = [
        header,
        pipelineStatus,
        activeTasks,
        keyConstraints,
        changeLog,
        backgroundTasks,
        compressionBlockIndex,
        recentContext,
        continuationGuide,
    ]

    const content = sections.join("\n")

    const doc: HandoffDocument = {
        content,
        generatedAt: new Date().toISOString(),
        sourceSessionId,
        chainDepth,
        maxChainDepth,
    }

    // Write to disk if output directory is available
    const outputDir = (config as any).sessionChaining?.outputDir ?? projectDir
    if (outputDir) {
        try {
            const dir = join(outputDir, ".dcp", "handoffs")
            if (!existsSync(dir)) {
                mkdirSync(dir, { recursive: true })
            }
            const filename = `handoff-${sourceSessionId}-${Date.now()}.md`
            const filePath = join(dir, filename)
            writeFileSync(filePath, content, "utf-8")
            doc.filePath = filePath
            logger.info("Handoff document written", { filePath })
        } catch (err: any) {
            logger.warn("Failed to write handoff document to disk", {
                error: err.message,
            })
        }
    }

    logger.info("Handoff document generated", {
        length: content.length,
        sectionCount: sections.length,
    })

    return doc
}
