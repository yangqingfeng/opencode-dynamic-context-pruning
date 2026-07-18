/**
 * DCP Chain Command
 * Manually triggers session chaining via the /dcp chain command.
 *
 * Supports --auto flag to enable auto-continue for this invocation,
 * overriding config.sessionChaining.autoContinue.
 *
 * Usage: /dcp chain [--auto]
 */

import type { SessionState, WithParts } from "../state"
import type { PluginConfig } from "../config"
import type { Logger } from "../logger"
import { sendIgnoredMessage } from "../ui/notification"
import { getCurrentParams } from "../token-utils"
import type { ChainExecuteResult } from "../session-chaining/chain-executor"

export interface ChainCommandContext {
    client: any
    state: SessionState
    config: PluginConfig
    logger: Logger
    sessionId: string
    messages: WithParts[]
}

export interface ChainResult {
    success: boolean
    newSessionId?: string
    error?: string
}

function formatChainMessage(result: ChainResult): string {
    const lines: string[] = []

    lines.push("╭───────────────────────────────────────────────────────────╮")
    lines.push("│                 DCP Session Chaining                      │")
    lines.push("╰───────────────────────────────────────────────────────────╯")
    lines.push("")

    if (result.success) {
        lines.push("✅ Chain handoff successful")
        if (result.newSessionId) {
            lines.push("")
            lines.push(`   New session: \`${result.newSessionId}\``)
        }
    } else {
        lines.push("❌ Chain handoff failed")
        if (result.error) {
            lines.push("")
            lines.push(`   Error: ${result.error}`)
        }
    }

    lines.push("")
    return lines.join("\n")
}

export async function handleChainCommand(
    ctx: ChainCommandContext,
    args: string[],
): Promise<void> {
    const { client, state, config, logger, sessionId, messages } = ctx

    const autoContinue = args.includes("--auto")

    logger.info("Chain command invoked", {
        sessionId,
        autoContinue,
        chainDepth: state.chainDepth,
        handoffGenerated: state.handoffGenerated,
    })

    try {
        const { executeChain } = await import("../session-chaining/chain-executor")
        const result: ChainExecuteResult = await executeChain({
            client,
            state,
            config,
            messages,
            logger,
            autoContinue,
        })

        const succeeded = !result.error && result.handoff !== null
        const chainResult: ChainResult = {
            success: succeeded,
            newSessionId: result.newSessionId,
            error: result.error,
        }

        const message = formatChainMessage(chainResult)
        const params = getCurrentParams(state, messages, logger)
        await sendIgnoredMessage(client, sessionId, message, params, logger)

        logger.info("Chain command completed", {
            sessionId,
            success: chainResult.success,
            newSessionId: chainResult.newSessionId,
        })
    } catch (err: any) {
        const message = formatChainMessage({
            success: false,
            error: err.message ?? "Unknown error during chain execution",
        })

        const params = getCurrentParams(state, messages, logger)
        await sendIgnoredMessage(client, sessionId, message, params, logger)

        logger.error("Chain command failed", {
            sessionId,
            error: err.message,
        })
    }
}
