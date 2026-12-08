// @ts-nocheck
// The command catalog (contracts/commands.json, the same file in the app's repository): what the
// app can do, with its words and arguments. Help reads it when the app is not running, and a
// command reads its arguments from it instead of asking the app. The app's own answer
// (`control.list`) wins whenever the app is there: it knows what is enabled now.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Beside the binary in the app's bundle (package-macos.sh copies it there), or the repository's
// contracts/ when run from a checkout (src/app-control or dist/app-control).
export function catalogPaths() {
  return [
    process.env.AGENTS_COMMAND_CATALOG,
    path.join(path.dirname(process.execPath), "commands.json"),
    fileURLToPath(new URL("../../contracts/commands.json", import.meta.url)),
  ].filter(Boolean);
}

let cached;

export function catalogCommands() {
  if (cached !== undefined) return cached;
  cached = null;
  for (const candidate of catalogPaths()) {
    try {
      cached = JSON.parse(fs.readFileSync(candidate, "utf8")).commands ?? null;
      if (cached) break;
    } catch {
      // Not there, or not readable: the next place.
    }
  }
  return cached;
}

export function catalogCommand(id) {
  return catalogCommands()?.find(command => command.id === id);
}

// A catalog entry in the shape the app's `control.list` answers, so help prints both alike.
export function asDescriptor(command) {
  return {
    id: command.id,
    title: command.title,
    summary: command.summary,
    isEnabled: true,
    arguments: (command.args || []).map(argument => ({
      name: argument.name,
      isRequired: argument.required === true,
      allowedValues: argument.values || [],
      summary: argument.summary,
    })),
  };
}

// The app's commands from the catalog: everything but the settings, which `help settings` lists,
// and the commands only a menu item in the app runs so far (handler "menu"): no agent can run those.
export function catalogDescriptors() {
  return (catalogCommands() || [])
    .filter(command => !command.id.startsWith("setting.") && command.handler !== "menu")
    .map(asDescriptor);
}
