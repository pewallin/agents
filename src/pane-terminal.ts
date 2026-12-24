// The end of a process that belongs to a pane's terminal (an ACP view host): it ends when the
// terminal does, whether or not a signal says so, and it ends for certain once it has begun to.
//
// A hung-up terminal usually sends SIGHUP. A process that is not in the terminal's session gets
// none, and lived on with its port open. And one whose clean-up waited for something that never
// came stayed for good: with nothing left to wait for, Bun's event loop goes round without a
// pause on the command's pending `await`, a whole core of it (2026-12-24, bd-h7sp).
import { writeSync } from "node:fs";
import { isatty } from "node:tty";

/** How often a pane's process looks whether its terminal is there. */
const TERMINAL_CHECK_MS = 10_000;
/** The longest an ending process may take: its TUI has 5 s to end, and what that left 3 s more. */
export const END_WITHIN_MS = 12_000;

/** Whether the terminal at `fd` has hung up. A write of nothing says it: it fails there, and
 *  writes nothing where the terminal is. isatty alone goes on saying yes on macOS. */
export function terminalGone(fd: number): boolean {
  try {
    writeSync(fd, "");
  } catch (error) {
    return ["EIO", "ENXIO", "EBADF"].includes((error as NodeJS.ErrnoException).code ?? "");
  }
  return !isatty(fd);
}

/** Calls `gone` once when this process's terminal has hung up; never without a terminal, or on
 *  Windows, whose consoles end their processes themselves. The timer is not unref'd: it is what
 *  the process waits on, when nothing else is left. */
export function watchTerminal(gone: () => void, everyMs = Number(process.env.AGENTS_TERMINAL_CHECK_MS) || TERMINAL_CHECK_MS, fd = 1): () => void {
  if (process.platform === "win32" || !isatty(fd)) return () => {};
  const timer = setInterval(() => {
    if (!terminalGone(fd)) return;
    clearInterval(timer);
    gone();
  }, everyMs);
  return () => clearInterval(timer);
}

/** Ends the process with `code` after `ms`, whatever its clean-up still waits for. */
export function endWithin(code: number, ms = END_WITHIN_MS, late?: () => void): void {
  setTimeout(() => {
    late?.();
    process.exit(code);
  }, ms);
}
