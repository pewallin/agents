// How long an `agents ask` waits, and how it says that no answer came (ask.ts, peers.ts).

/** Exit status of an ask whose answer did not come in time: not a failure, the answer comes in the
 *  prompt. */
export const ASK_TIMEOUT_STATUS = 4;
export const ASK_DEFAULT_TIMEOUT_MS = 50000;
export const ASK_MAX_TIMEOUT_MS = 10 * 60 * 1000;
