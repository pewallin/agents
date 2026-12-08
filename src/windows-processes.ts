// Every process on Windows, for the scanner's process tree: what `ps` gives on macOS and Linux
// (pid, parent, executable, command line, memory, start time), read through the Win32 API with
// Bun's FFI so a scan costs a few milliseconds and starts no PowerShell. Windows has no ttys:
// each process's tty is "?", and panes are found by their root process alone.
//
// Only the compiled CLI (Bun) runs this; under Node it gives nothing.
import { basename } from "path";
import type { ProcEntry } from "./scanner-discovery.js";

const TH32CS_SNAPPROCESS = 0x2;
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
const PROCESS_COMMAND_LINE_INFORMATION = 60;
// PROCESSENTRY32W on 64-bit Windows.
const ENTRY_SIZE = 568;
const PID_OFFSET = 8;
const PPID_OFFSET = 32;
const EXE_OFFSET = 44;
const EXE_CHARS = 260;
// PROCESS_MEMORY_COUNTERS: cb, PageFaultCount, then SIZE_Ts; WorkingSetSize is the third field.
const MEMORY_COUNTERS_SIZE = 72;
const WORKING_SET_OFFSET = 16;
// Seconds from 1601 (FILETIME) to 1970.
const EPOCH_DIFFERENCE = 11_644_473_600;

type Api = {
  ffi: any;
  kernel32: any;
  ntdll: any;
};

let api: Api | null | undefined;

function load(): Api | null {
  if (api !== undefined) return api;
  try {
    const ffi = (import.meta as any).require?.("bun:ffi");
    if (!ffi) return (api = null);
    const { dlopen, FFIType } = ffi;
    const kernel32 = dlopen("kernel32.dll", {
      CreateToolhelp32Snapshot: { args: [FFIType.u32, FFIType.u32], returns: FFIType.ptr },
      Process32FirstW: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
      Process32NextW: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
      OpenProcess: { args: [FFIType.u32, FFIType.i32, FFIType.u32], returns: FFIType.ptr },
      CloseHandle: { args: [FFIType.ptr], returns: FFIType.i32 },
      GetProcessTimes: { args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
      K32GetProcessMemoryInfo: { args: [FFIType.ptr, FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
    });
    const ntdll = dlopen("ntdll.dll", {
      NtQueryInformationProcess: { args: [FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.u32, FFIType.ptr], returns: FFIType.i32 },
    });
    return (api = { ffi, kernel32: kernel32.symbols, ntdll: ntdll.symbols });
  } catch {
    return (api = null);
  }
}

function utf16(buffer: Uint8Array, offset: number, chars: number): string {
  const view = new Uint16Array(buffer.buffer, buffer.byteOffset + offset, chars);
  let end = view.indexOf(0);
  if (end < 0) end = chars;
  return String.fromCharCode(...view.subarray(0, end));
}

/** The command line, start time and working set of one process, where Windows lets us read them. */
function details(a: Api, pid: number): { args: string; startedAt?: number; memoryMB: number } {
  const { ffi, kernel32, ntdll } = a;
  const handle = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
  if (!handle) return { args: "", memoryMB: 0 };
  try {
    let args = "";
    const size = new Uint32Array(1);
    const probe = new Uint8Array(16);
    ntdll.NtQueryInformationProcess(handle, PROCESS_COMMAND_LINE_INFORMATION, ffi.ptr(probe), probe.length, ffi.ptr(size));
    if (size[0] > 16 && size[0] < 1 << 20) {
      const buffer = new Uint8Array(size[0]);
      if (ntdll.NtQueryInformationProcess(handle, PROCESS_COMMAND_LINE_INFORMATION, ffi.ptr(buffer), buffer.length, ffi.ptr(size)) === 0) {
        // UNICODE_STRING: Length (bytes), MaximumLength, padding, Buffer, which points into ours.
        const length = new DataView(buffer.buffer).getUint16(0, true);
        args = utf16(buffer, 16, length / 2);
      }
    }
    const times = new BigUint64Array(4);
    let startedAt: number | undefined;
    if (kernel32.GetProcessTimes(handle, ffi.ptr(times), ffi.ptr(times.subarray(1)), ffi.ptr(times.subarray(2)), ffi.ptr(times.subarray(3))) && times[0] > 0n) {
      startedAt = Math.floor(Number(times[0] / 10_000_000n)) - EPOCH_DIFFERENCE;
    }
    const counters = new Uint8Array(MEMORY_COUNTERS_SIZE);
    new DataView(counters.buffer).setUint32(0, MEMORY_COUNTERS_SIZE, true);
    let memoryMB = 0;
    if (kernel32.K32GetProcessMemoryInfo(handle, ffi.ptr(counters), MEMORY_COUNTERS_SIZE)) {
      memoryMB = Math.round(Number(new DataView(counters.buffer).getBigUint64(WORKING_SET_OFFSET, true)) / (1024 * 1024));
    }
    return { args, startedAt, memoryMB };
  } finally {
    kernel32.CloseHandle(handle);
  }
}

/** Every process Windows lists, as the scanner's process entries; none where the API is out of reach. */
export function windowsProcesses(): ProcEntry[] {
  const a = load();
  if (!a) return [];
  const { ffi, kernel32 } = a;
  const snapshot = kernel32.CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
  // INVALID_HANDLE_VALUE is -1.
  if (!snapshot || Number(snapshot) === -1) return [];
  const entries: ProcEntry[] = [];
  try {
    const entry = new Uint8Array(ENTRY_SIZE);
    const view = new DataView(entry.buffer);
    view.setUint32(0, ENTRY_SIZE, true);
    for (let more = kernel32.Process32FirstW(snapshot, ffi.ptr(entry)); more; more = kernel32.Process32NextW(snapshot, ffi.ptr(entry))) {
      const pid = view.getUint32(PID_OFFSET, true);
      if (pid === 0) continue;
      const exe = utf16(entry, EXE_OFFSET, EXE_CHARS);
      const { args, startedAt, memoryMB } = details(a, pid);
      entries.push({
        pid,
        ppid: view.getUint32(PPID_OFFSET, true),
        // As ps's ucomm: the executable's name, here without ".exe".
        comm: basename(exe).replace(/\.exe$/i, ""),
        tty: "?",
        cpuPercent: 0,
        memoryMB,
        args: windowsArgs(args),
        argv: windowsArgWords(args),
        ...(startedAt !== undefined ? { startedAt } : {}),
      });
      view.setUint32(0, ENTRY_SIZE, true);
    }
  } finally {
    kernel32.CloseHandle(snapshot);
  }
  return entries;
}

/**
 * A Windows command line as the scanner reads ps's args: the executables' ".exe" and ".cmd"
 * dropped and backslashes made slashes, so `"C:\…\node.exe" C:\…\codex\bin\codex.js` reads as
 * `C:/…/node C:/…/codex/bin/codex.js` and the wrapper rules find the agent.
 */
export function windowsArgs(commandLine: string): string {
  return windowsArgWords(commandLine).join(" ");
}

/** A Windows command line's words, as windowsArgs reads them: a quoted word with its spaces whole. */
export function windowsArgWords(commandLine: string): string[] {
  return commandLine
    .replace(/"([^"]*)"/g, (_, inner: string) => inner.replace(/\s/g, "\u00a0"))
    .split(/\s+/)
    .filter(Boolean)
    .map((token) => token.replace(/\u00a0/g, " ").replace(/\\/g, "/").replace(/\.(exe|cmd)$/i, ""));
}
