// The app's control socket: where it is, its token, one request.

import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { controlEndpoint, pipeIsAway } from "./control-endpoint.js";
import { fail } from "./output.js";
import { getAppRuntimeDir } from "../paths.js";
import type { CodedError, CommandParams, CommandResponse } from "./types.js";

export function runtimeDirectory() {
  if (process.env.AGENTS_APP_RUNTIME_DIR) {
    return process.env.AGENTS_APP_RUNTIME_DIR;
  }
  return getAppRuntimeDir();
}

export function socketPath() {
  return process.env.AGENTS_APP_SOCKET_PATH || path.join(runtimeDirectory(), "app-control.sock");
}

export function tokenPath() {
  return process.env.AGENTS_APP_TOKEN_PATH
    || process.env.AGENTS_APP_CONTROL_TOKEN_PATH
    || path.join(runtimeDirectory(), "app-control.token");
}

// While the app restarts (an update, a relaunch) its socket refuses connections for a few
// seconds before the new app listens on it: a command waits that long before it says the app is
// not there. A socket that is not there at all is an app that does not run, and fails at once.
export function socketWaitMs() {
  const value = Number(process.env.AGENTS_APP_SOCKET_WAIT_MS);
  return Number.isFinite(value) && value >= 0 ? value : 8000;
}

const SOCKET_RETRY_MS = 250;

// How long a command waits for the app's answer once the app took its request. The app answers on
// its main thread, which a question it shows (runModal: "tmux stopped", "Restore tmux
// sessions?") holds until the user answers it; without a limit an agent's call hung for as long
// (seen 2026-12-07). No handler of the app takes more than a few seconds.
export function answerWaitMs() {
  const value = Number(process.env.AGENTS_APP_ANSWER_WAIT_MS);
  return Number.isFinite(value) && value > 0 ? value : 120_000;
}

// A connection the socket refused (or, once it refused, a socket that is gone while the app comes
// back): nothing of the request reached the app, so it can be sent again.
export function appIsAway(error: CodedError | undefined, refusedBefore = false) {
  if (error?.connected) return false;
  return error?.code === "ECONNREFUSED" || (refusedBefore && error?.code === "ENOENT");
}

export function readToken(currentSocketPath: string) {
  if (process.env.AGENTS_APP_TOKEN) {
    return process.env.AGENTS_APP_TOKEN;
  }
  if (!fs.existsSync(currentSocketPath)) {
    fail(
      2,
      "socketUnavailable",
      `Agents app control socket not found at ${currentSocketPath}. Start AgentsNext, and check that Settings › Agents › Let agents control the app is on.`
    );
  }
  const currentTokenPath = tokenPath();
  try {
    return fs.readFileSync(currentTokenPath, "utf8").trim();
  } catch (error) {
    fail(
      2,
      "tokenUnavailable",
      `Agents app control token not found at ${currentTokenPath}. Start AgentsNext before running this command.`
    );
  }
}
// Who asks the app to run a command (agent-control spec, M5): the pane this command runs in, and
// the user act a command the app ran for the user carries (AGENTS_USER_ACT), which makes it theirs.
// The app takes any other call for an agent's, also one from outside every pane; the user's own
// scripts and terminal outside the app say it is them with AGENTS_APP_AS_USER=1. Inside one of the
// app's panes it is ignored, so a shell profile that sets it does not make agents there the user.
export async function invocationActor() {
  const { ownPane } = await import("./app-commands.js");
  const pane = ownPane();
  const act = process.env.AGENTS_USER_ACT;
  const asUser = !pane && ["1", "true", "yes"].includes((process.env.AGENTS_APP_AS_USER ?? "").trim().toLowerCase());
  return { ...(pane ? { actor: pane } : {}), ...(act ? { act } : {}), ...(asUser ? { as: "you" } : {}) };
}

export function requestID(prefix: string) {
  return `${prefix}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

/** One line to the app. */
export interface AppRequest { id: string; method: string; params: CommandParams }

export function sendRequest(currentSocketPath: string, request: AppRequest, waitMs = answerWaitMs()): Promise<string> {
  return new Promise((resolve, reject) => {
    const client = net.createConnection({ path: controlEndpoint(currentSocketPath) });
    let data = "";
    let connected = false;
    let timer: NodeJS.Timeout | undefined;

    client.setEncoding("utf8");
    client.on("connect", () => {
      connected = true;
      client.write(`${JSON.stringify(request)}\n`);
      timer = setTimeout(() => {
        const error = Object.assign(new Error(`the app took the request but gave no answer within ${Math.round(waitMs / 1000)} s`), { code: "ANSWER_TIMEOUT", connected: true });
        client.destroy();
        reject(error);
      }, waitMs);
    });
    client.on("data", chunk => {
      data += chunk;
      const newline = data.indexOf("\n");
      if (newline >= 0) {
        const line = data.slice(0, newline);
        clearTimeout(timer);
        client.end();
        resolve(line);
      }
    });
    client.on("error", (error: CodedError) => {
      clearTimeout(timer);
      error.connected = connected;
      // Windows: the app's pipe is gone while its socket file stays, as a socket refuses.
      if (!connected && pipeIsAway(error, currentSocketPath)) error.code = "ECONNREFUSED";
      reject(error);
    });
    client.on("end", () => {
      clearTimeout(timer);
      if (!data.includes("\n")) {
        reject(new Error("socket closed before a newline response"));
      }
    });
  });
}

// The methods that act for someone: the app holds an agent's to its consent tier (M5).
const ACTED_METHODS = new Set(["control.invoke", "settings.set"]);

export async function requestAppControl(currentSocketPath: string, token: string, method: string, params: CommandParams, prefix = "cli"): Promise<CommandResponse> {
  const request: AppRequest = {
    id: requestID(prefix),
    method,
    params: { ...params, ...(ACTED_METHODS.has(method) ? await invocationActor() : {}), token },
  };

  let line: string;
  const deadline = Date.now() + socketWaitMs();
  let refused = false;
  for (;;) {
    try {
      line = await sendRequest(currentSocketPath, request);
      break;
    } catch (caught) {
      const error = caught as CodedError;
      if (appIsAway(error, refused) && Date.now() < deadline) {
        refused = true;
        await new Promise(resolve => setTimeout(resolve, SOCKET_RETRY_MS));
        // An app that started again wrote a new token.
        if (!process.env.AGENTS_APP_TOKEN) {
          try {
            request.params.token = fs.readFileSync(tokenPath(), "utf8").trim() || request.params.token;
          } catch {
            // Not written yet: the next try reads it again.
          }
        }
        continue;
      }
      if (error?.code === "ANSWER_TIMEOUT") {
        fail(
          2,
          "appNotAnswering",
          `Agents Next took the request but has not answered (${error.message}). It may be showing a question that waits for the user, or be busy. The request may still be carried out once it answers: check with \`agents app ls\` before sending it again.`
        );
      }
      fail(
        2,
        "socketUnavailable",
        `Could not connect to Agents app control socket at ${currentSocketPath}: ${error.message}` +
          // A sandbox (Codex's) denies the socket: the agents MCP server's tools reach the app.
          (error?.code === "EPERM" || error?.code === "EACCES"
            ? ". Your sandbox does not let this shell reach the app: use the agents MCP server's app_ls, app_help and app_run tools, which run the same commands."
            : "")
      );
    }
  }

  try {
    return JSON.parse(line);
  } catch (error) {
    fail(1, "invalidResponse", `App control socket returned invalid JSON: ${(error as Error).message}`);
  }
}
