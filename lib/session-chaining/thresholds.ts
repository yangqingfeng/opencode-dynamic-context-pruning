export const COMPOSITE_THRESHOLDS = {
    /** totalPruneTokens must exceed this for the prune signal to pass */
    minPruneTokens: 400000,
    /** compressionBlockCount must exceed this for the blocks signal to pass */
    minBlocks: 10,
    /** nudgeCount must exceed this for the nudges signal to pass */
    minNudges: 3,
    /** at least this many of the 3 signals (prune, blocks, nudges) must pass */
    minSignals: 2,
    /** messageCount must be at least this (also configurable via sessionChaining.minMessages) */
    minMessages: 300,
} as const
