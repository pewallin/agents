// What the user does in an agent's pane, as the app and the pane's ACP host saw it, and when lines
// last reached its agent: the commands and the supervisor both ask.

import fs from "node:fs";
import { acpHostMetadataPath, acpHostPromptPath, acpHostRuntimeTempDir } from "../acp-host-paths.js";
import { readAgentStateForPane } from "./agent-state.js";
import { requestID, sendRequest, socketPath, tokenPath } from "./app-socket.js";
import { deliveryFile, type DeliveryNote } from "./delivery.js";
import { localPaneRef } from "./panes.js";
import { readJSON } from "./program.js";
import type { CommandParams, PaneRecord } from "./types.js";

// Typing into a prompt the user is writing in would mix the line into their draft and send both.
// The app knows when the user last typed into a pane and whether that may still sit unsent.
export const USER_QUIET_MS = 8000;
export const DRAFT_HOLD_MS = 10 * 60 * 1000;

// An app-control request whose failure changes nothing: no app, an older app, or a slow one
// answer undefined.
export async function appRequestIfRunning(method: string, params: CommandParams, timeoutMs = 3000) {
  const currentSocketPath = socketPath();
  if (!fs.existsSync(currentSocketPath)) return undefined;
  let timer: NodeJS.Timeout | undefined;
  try {
    const token = process.env.AGENTS_APP_TOKEN || fs.readFileSync(tokenPath(), "utf8").trim();
    const line = await Promise.race([
      sendRequest(currentSocketPath, { id: requestID("cli"), method, params: { ...params, token } }),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("timed out")), timeoutMs); }),
    ]);
    const response = JSON.parse(line);
    return response.ok === false ? undefined : (response.result ?? {});
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

// Without an answer the screen check alone decides.
export function appInputState(paneID: string) {
  return appRequestIfRunning("surface.input_state", { pane: localPaneRef(paneID) });
}

/** What the app knows of the user's typing in a pane. */
interface AppInput { secondsSinceInput?: number; mayHaveDraft?: boolean }

export function userIsWriting(input: AppInput | undefined) {
  if (typeof input?.secondsSinceInput !== "number") return false;
  const quietMs = input.secondsSinceInput * 1000;
  return quietMs < USER_QUIET_MS || (input.mayHaveDraft === true && quietMs < DRAFT_HOLD_MS);
}

// When lines last reached the agent with this @agents_uuid.
export function deliveredAt(program: string, uuid: string) {
  if (!uuid) return 0;
  return Date.parse(readJSON<Partial<DeliveryNote>>(deliveryFile(program, uuid), {}).deliveredAt || "") || 0;
}

// When the user's own words last went in alone (a thread's reply field), as the last delivery.
export function userDeliveredAt(program: string, uuid: string) {
  if (!uuid) return 0;
  const record = readJSON<Partial<DeliveryNote>>(deliveryFile(program, uuid), {});
  return record.byUser ? Date.parse(record.deliveredAt || "") || 0 : 0;
}

// When the user last sent a prompt from a pane's ACP view, as its host noted it.
export function viewPromptAt(paneID: string) {
  const file = acpHostPromptPath(acpHostMetadataPath(acpHostRuntimeTempDir(), paneID));
  return Date.parse(readJSON<{ at?: string }>(file, {}).at || "") || 0;
}

// When the user last gave a worker input: typing in its pane (as the app saw it) or a prompt from
// its ACP view. Typing on iOS or in a tmux client of one's own is not seen. `submitted`: only input
// that was sent (the last key sent the prompt), not a draft still being written.
export async function userInputAt(record: PaneRecord, { submitted = false } = {}) {
  const input = await appInputState(record.paneID);
  const sent = !submitted || input?.mayHaveDraft !== true;
  const typed = sent && typeof input?.secondsSinceInput === "number" ? Date.now() - input.secondsSinceInput * 1000 : 0;
  return Math.max(typed, viewPromptAt(record.paneID));
}

// The user answered their open questions of a worker when they sent it input after asking and its
// agent took it: it works, or its hooks reported since (a turn too short for a tick to see).
export async function userAnswerAt(record: PaneRecord, status: string | undefined) {
  const userAt = await userInputAt(record, { submitted: true });
  if (!userAt) return 0;
  const reportedAt = (Number(readAgentStateForPane(record.paneID)?.ts) || 0) * 1000;
  return status === "working" || reportedAt >= userAt - 1000 ? userAt : 0;
}
