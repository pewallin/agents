// What a phone asks of the threads instead of every one there has been: a folder's open threads with
// the newest resolved ones, the threads that have the typed words, and one thread by itself.

import { programDirectories } from "./coordinator.js";
import { programMeta, programName } from "./program.js";
import { threadEntry, threadRows, threadTitleOf, type listThreads } from "./threads.js";

type Listing = ReturnType<typeof listThreads>;

/** The listing with the open threads and each project's `count` newest resolved ones, which it
 *  has in that order already. */
export function withNewestResolved(listing: Listing, count: number): Listing {
  return {
    ...listing,
    programs: listing.programs.map((program) => {
      let left = count;
      return { ...program, threads: program.threads.filter((thread) => thread.state !== "resolved" || left-- > 0) };
    }),
  };
}

/** The threads of every project not put away that have all the words in their title, task or
 *  project's name, as Go to matches them (the app's core, quick_panel.filter): open ones first, then
 *  the latest resolved, at most `limit`. With what a row shows and no more, in the listing's shape. */
export function findThreads(query: string, limit: number, programs = programDirectories()) {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const found = programs.filter((program) => {
    const meta = programMeta(program);
    return meta?.folder && !meta.archived;
  }).flatMap((program) => {
    const name = programName(program);
    return threadRows(program).flatMap((row) => {
      const text = [threadTitleOf(program, row), row.task, name].join(" ").toLowerCase();
      if (!words.every((word) => text.includes(word))) return [];
      const { task, title, record, state, resolvedAt, createdAt, updatedAt } = threadEntry(program, row, () => null);
      // The app reads no thread without its sessions: none are said here.
      return [{ task, program, title, record, state, resolvedAt, createdAt, updatedAt, sessions: [] }];
    });
  });
  const open = (thread: (typeof found)[number]) => (thread.state === "resolved" ? 0 : 1);
  const at = (thread: (typeof found)[number]) => String((open(thread) ? thread.updatedAt : thread.resolvedAt) ?? "");
  found.sort((a, b) => open(b) - open(a) || at(b).localeCompare(at(a)));
  const shown = found.slice(0, limit);
  return {
    folder: "",
    programs: [...new Set(shown.map((thread) => thread.program))].map((program) => ({
      program,
      name: programName(program),
      folder: programMeta(program)?.folder,
      threads: shown.filter((thread) => thread.program === program),
    })),
  };
}

/** One thread whole, in the listing's shape; no project when there is none of that name. */
export function oneThread(program: string, task: string) {
  const row = threadRows(program).find((entry) => entry.task === task);
  return {
    folder: programMeta(program)?.folder ?? "",
    programs: row ? [{ program, name: programName(program), threads: [threadEntry(program, row, () => null)] }] : [],
  };
}
