import type { SessionState, WithParts } from '../state/types'
import type { PluginConfig } from '../config'
import type { Logger } from '../logger'
import { generateHandoffDocument, type HandoffDocument } from './handoff-generator'
import * as fs from 'fs'
import * as path from 'path'

export interface ChainExecuteOptions {
    client: any
    state: SessionState
    config: PluginConfig
    messages: WithParts[]
    logger: Logger
    projectDir?: string
    /** Override config.sessionChaining.autoContinue for this invocation */
    autoContinue?: boolean
}

export interface ChainExecuteResult {
    handoff: HandoffDocument | null
    error?: string
    newSessionId?: string
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function showToast(client: any, title: string, message: string, variant: 'info' | 'warning' | 'error' = 'info'): void {
    try {
        if (client?.tui?.showToast) {
            client.tui.showToast({ body: { title, message, variant, duration: 5000 } })
        }
    } catch { /* toast is best-effort */ }
}

/**
 * Build the handoff filename:
 *   {handoffDirectory}/session-chaining-{sessionId}-{YYYYMMDD-HHmmss}.md
 */
function buildHandoffFilename(
    sessionId: string,
    handoffDirectory: string,
): string {
    const now = new Date()
    const pad = (n: number): string => String(n).padStart(2, '0')

    const datePart = [
        now.getFullYear(),
        pad(now.getMonth() + 1),
        pad(now.getDate()),
    ].join('')

    const timePart = [
        pad(now.getHours()),
        pad(now.getMinutes()),
        pad(now.getSeconds()),
    ].join('')

    const timestamp = datePart + '-' + timePart
    const filename = 'session-chaining-' + sessionId + '-' + timestamp + '.md'

    return path.join(handoffDirectory, filename)
}

/**
 * Atomic file write: content →  .tmp.{pid}  → rename to target.
 * Creates parent directories as needed.
 */
async function atomicWriteFile(
    filePath: string,
    content: string,
    logger: Logger,
): Promise<void> {
    const tmpPath = filePath + '.tmp.' + process.pid

    // Ensure the parent directory tree exists
    const dir = path.dirname(filePath)
    if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true })
    }

    await fs.promises.writeFile(tmpPath, content, 'utf-8')
    await fs.promises.rename(tmpPath, filePath)

    logger.info('Handoff file written atomically', { filePath })
}

// ---------------------------------------------------------------------------
// Main export
// ---------------------------------------------------------------------------

/**
 * Orchestrates the DCP session-chaining handoff flow:
 *   1. Generate the handoff document
 *   2. Atomically write it to disk
 *   3. Update session state (handoffGenerated, handoffFilePath)
 *   4. Optionally auto-continue into a new chained session
 *
 * Every top-level operation is wrapped in try/catch; errors are returned
 * in result.error rather than thrown.
 */
export async function executeChain(
    options: ChainExecuteOptions,
): Promise<ChainExecuteResult> {
    const { client, state, config, messages, logger, projectDir, autoContinue } = options
    const shouldAutoContinue = autoContinue ?? config.sessionChaining.autoContinue
    const sessionId = state.sessionId ?? 'unknown'

    // ── 1. Generate the handoff document ────────────────────────────────
    let handoff: HandoffDocument
    try {
        handoff = await generateHandoffDocument(
            client,
            state,
            config,
            messages,
            logger,
            projectDir,
        )
    } catch (err: any) {
        const errorMsg = 'Failed to generate handoff document: ' + (err.message ?? String(err))
        logger.error(errorMsg, { sessionId })
        return {
            handoff: null,
            error: errorMsg,
        }
    }

    // ── 2. Write the handoff file atomically ────────────────────────────
    const handoffDir = config.sessionChaining.handoffDirectory
    const filePath = buildHandoffFilename(sessionId, handoffDir)

    try {
        await atomicWriteFile(filePath, handoff.content, logger)
        handoff.filePath = filePath
    } catch (err: any) {
        const errorMsg = 'Failed to write handoff file: ' + (err.message ?? String(err))
        logger.error(errorMsg, { sessionId, filePath })
        // Still surface the handoff document even when disk write fails
        return {
            handoff,
            error: errorMsg,
        }
    }

    // ── 3. Update session state ─────────────────────────────────────────
    state.handoffGenerated = true
    state.handoffFilePath = filePath

    showToast(client, 'Handoff 文件已生成', filePath)

    // ── 4. Auto-continue into a new chained session (if configured) ─────
    let newSessionId: string | undefined

    if (shouldAutoContinue) {
        try {
            // Create a new session whose parent is the current session
            const createResult = await client.session.create({
                body: { parentID: sessionId },
            })
            newSessionId = createResult?.id

            if (newSessionId) {
                logger.info('Created new chained session', {
                    parentSessionId: sessionId,
                    newSessionId,
                })

                // In the event that prompt delivery fails we simply log —
                // the new session still exists and the handoff doc is on disk.
                try {
                    await client.session.prompt({
                        path: { id: newSessionId },
                        body: {
                            parts: [
                                {
                                    type: 'text',
                                    text: handoff.content,
                                },
                            ],
                            noReply: true,
                        },
                    })
                    logger.info('Handoff prompt delivered to new session', {
                        newSessionId,
                    })
                    showToast(client, '新会话已创建', newSessionId)
                } catch (promptErr: any) {
                    logger.warn('Failed to deliver handoff prompt to new session', {
                        newSessionId,
                        error: promptErr.message ?? String(promptErr),
                    })
                }
            }
        } catch (createErr: any) {
            const errorMsg =
                'Failed to auto-continue session: ' + (createErr.message ?? String(createErr))
            logger.error(errorMsg, { sessionId })
            return {
                handoff,
                newSessionId,
                error: errorMsg,
            }
        }
    }

    return {
        handoff,
        newSessionId,
    }
}
