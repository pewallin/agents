import { describe, expect, it } from "vitest";
import { firstNew, lineText, newLineAt, pageUsage, withLines } from "./record-page";
import { workUnderWay } from "../../../src/record-work";
import { agentKey, permissionLine, sessionLine, freshItems, drawnItems, shortAsk, agentOptions, agentTitle, agentValue, choiceName, briefGoal, failureText, noticeText, pageItems, reportWord, runAt, settledSends, withPendingSends, failedSends, subagentLine, settingChoices, subagentsLabel, subagentSessions, switchLine, contextWarning, contextActionLine, restCompactRows, screenerOptions, takeTranscript, working, seenItems, sentLine, workedForPosts, workedMs, whenOf, withPendingActs, reopenedBySends, settledActs, shownAtOnce, usePendingActs, usePendingSends, useRecordNotice, PENDING_ACT_MS, PENDING_OVER_MS, withPress, pressesDue, takeRecordNotice, type PendingAct, type RecordPageData, type PageItem, type RecordEntry, type RecordRun } from "./record-page";

type Kind = RecordEntry["kind"];
type Entry<K extends Kind> = Extract<RecordEntry, { kind: K }>;
const e = <K extends Kind>(kind: K, fields: Partial<Entry<K>> = {}, at = "2026-12-02T10:00:00.000Z") =>
  ({ id: `${kind}-${Math.random().toString(36).slice(2, 7)}`, at, kind, ...(kind === "message" ? { from: "user" } : {}), ...fields }) as Entry<K>;

describe("a page from the record", () => {
  it("draws messages, posts with their edits, one work line per turn, and nothing of a quiet turn", () => {
    const post = e("post", { text: "Fel." });
    const items = pageItems([
      e("message", { text: "Bygg det" }),
      e("turn", { run: "r1", phase: "start" }, "2026-12-02T10:00:01.000Z"),
      post,
      e("turn", { run: "r1", phase: "end", outcome: "ok" }, "2026-12-02T10:03:01.000Z"),
      e("edit", { post: post.id, text: "Rätt." }),
      e("turn", { run: "r1", phase: "start" }),
      e("report", { text: "for the coordinator" }),
      e("turn", { run: "r1", phase: "end", outcome: "quiet" }),
    ]);
    // A turn's row is last in its turn, working or worked: it never moves.
    expect(items.map((item) => item.kind)).toEqual(["you", "post", "work"]);
    expect(items[2]).toMatchObject({ working: false, endedAt: "2026-12-02T10:03:01.000Z" });
    expect(items[1]).toMatchObject({ text: "Rätt.", edited: expect.any(String) });
  });

  it("counts a message that waited for a turn from that turn's end, before and after its own starts", () => {
    const entries = [
      e("message", { text: "Bygg det" }, "2026-12-02T10:00:00.000Z"),
      e("turn", { run: "r1", phase: "start" }, "2026-12-02T10:00:01.000Z"),
      e("message", { text: "En sak till" }, "2026-12-02T10:01:00.000Z"),
      e("turn", { run: "r1", phase: "end", outcome: "ok" }, "2026-12-02T10:05:00.000Z"),
    ];
    const waiting = pageItems(entries).filter((item) => item.kind === "work").at(-1);
    expect(waiting).toMatchObject({ working: true, startedAt: "2026-12-02T10:05:00.000Z" });
    const started = pageItems([...entries, e("turn", { run: "r1", phase: "start" }, "2026-12-02T10:05:06.000Z")]).filter((item) => item.kind === "work").at(-1);
    expect(started).toMatchObject({ id: waiting!.id, working: true, startedAt: "2026-12-02T10:05:00.000Z", turnAt: "2026-12-02T10:05:06.000Z" });
  });

  it("shows one Working row when the user writes while a wake's turn that has posted goes on", () => {
    const entries = [
      e("turn", { run: "r1", phase: "start", woke: true }, "2026-12-16T10:00:00.000Z"),
      e("post", { text: "Bygget är grönt" }, "2026-12-16T10:00:30.000Z"),
      e("message", { text: "Bra, fortsätt" }, "2026-12-16T10:01:00.000Z"),
    ];
    const runs = [{ id: "r1", agent: "claude", startedAt: "2026-12-16T09:00:00.000Z" }];
    const shown = pageItems(entries, runs, Date.parse("2026-12-16T10:01:05.000Z"));
    expect(shown.map((item) => item.kind)).toEqual(["post", "work", "you"]);
    expect(shown.at(-1)).toMatchObject({ mark: { kind: "queued" } });
    // Its own row comes once that turn has ended.
    const after = pageItems([...entries, e("turn", { run: "r1", phase: "end", outcome: "ok" }, "2026-12-16T10:02:00.000Z")], runs, Date.parse("2026-12-16T10:02:01.000Z"));
    expect(after.filter((item) => item.kind === "work" && item.working)).toHaveLength(1);
    expect(after.at(-1)).toMatchObject({ kind: "work", working: true });
  });

  it("keeps a waiting message's group and row for its own turn when a note's turn comes first", () => {
    const entries = [
      e("message", { text: "Bygg det" }, "2026-12-02T10:00:00.000Z"),
      e("turn", { run: "r1", phase: "start" }, "2026-12-02T10:00:01.000Z"),
      e("message", { text: "En sak till" }, "2026-12-02T10:01:00.000Z"),
      e("turn", { run: "r1", phase: "end", outcome: "ok" }, "2026-12-02T10:05:00.000Z"),
      e("turn", { run: "r1", phase: "start", woke: true }, "2026-12-02T10:05:00.002Z"),
    ];
    const kinds = (items: PageItem[]) => items.map((item) => `${item.kind}${item.kind === "work" && item.working ? "*" : ""}`);
    const waiting = pageItems(entries);
    expect(kinds(waiting)).toEqual(["you", "work", "you", "work*"]);
    const taken = [...entries,
      e("turn", { run: "r1", phase: "end", outcome: "ok" }, "2026-12-02T10:05:03.000Z"),
      e("turn", { run: "r1", phase: "start" }, "2026-12-02T10:05:08.000Z"),
    ];
    // The same row, in the same place, working all along.
    expect(kinds(pageItems(taken))).toEqual(["you", "work", "you", "work*"]);
    expect(pageItems(taken).at(-1)!.id).toBe(waiting.at(-1)!.id);
    // Its answer ends that block; the work after it is a new one under it.
    const later = pageItems([...taken, { ...e("post", { text: "Svar" }, "2026-12-02T10:05:20.000Z"), id: "p1" }]);
    expect(kinds(later)).toEqual(["you", "work", "you", "post", "work*"]);
    expect(later.at(-1)!.id).toBe(`${waiting.at(-1)!.id}-p1`);
  });

  it("shows the files the user sent under their words, also while the send is pending", () => {
    const items = pageItems([e("message", { text: "Så här ser det ut", files: ["/p/files/x/shot.png", "/p/files/x/notes.txt"] })]);
    expect(items[0]).toMatchObject({ kind: "you", text: "Så här ser det ut", attachments: [{ kind: "image", name: "shot.png", path: "/p/files/x/shot.png" }, { kind: "file", name: "notes.txt" }] });
    const pending = withPendingSends([], [{ id: "c-1", text: "", at: "2026-12-02T10:00:00.000Z", attachments: [{ kind: "image", name: "Pasted.png", data: "AAAA" }] }]);
    expect(pending[0]).toMatchObject({ kind: "you", attachments: [{ name: "Pasted.png", data: "AAAA" }] });
  });

  it("shows the files a question attaches under it, open and answered", () => {
    const card = e("card", { card: "q1", ask: "question", text: "Här är förslaget. Håller det?", files: ["/p/files/x/proposal.md"] });
    expect(pageItems([card])[0]).toMatchObject({ kind: "card", files: ["/p/files/x/proposal.md"] });
    expect(pageItems([card, e("answer", { card: "q1", text: "Ja" })])[0]).toMatchObject({ kind: "card", answered: true, files: ["/p/files/x/proposal.md"] });
  });

  it("shows a file attached again only under the latest post or question that has it, by its source and not its name", () => {
    const at = (minute: number) => `2026-12-02T10:0${minute}:00.000Z`;
    const first = e("post", { text: "One", files: ["/p/files/a/plan.md", "/p/files/a/report.md"], sources: ["/w/plan.md", "/w/one/report.md"] }, at(0));
    const other = e("post", { text: "Two", files: ["/p/files/b/report.md"], sources: ["/w/two/report.md"] }, at(1));
    const again = e("post", { text: "Three", files: ["/p/files/c/plan.md"], sources: ["/w/plan.md"] }, at(2));
    const shown = (entries: RecordEntry[]) => pageItems(entries).map((item) => (item as { files?: string[] }).files);
    expect(shown([first, other])).toEqual([["/p/files/a/plan.md", "/p/files/a/report.md"], ["/p/files/b/report.md"]]);
    expect(shown([first, other, again])).toEqual([["/p/files/a/report.md"], ["/p/files/b/report.md"], ["/p/files/c/plan.md"]]);
    // A question takes them over as a post does; the posts before it keep their words.
    const card = e("card", { card: "q1", ask: "question", text: "Does it hold?", files: ["/p/files/d/plan.md", "/p/files/d/report.md"], sources: ["/w/plan.md", "/w/one/report.md"] }, at(3));
    expect(shown([first, other, again, card])).toEqual([undefined, ["/p/files/b/report.md"], undefined, ["/p/files/d/plan.md", "/p/files/d/report.md"]]);
    // The latest that is drawn: a question another took the place of is not, and its files are not lost.
    const next = e("card", { card: "q2", ask: "question", text: "And now?" }, at(4));
    expect(shown([first, card, next])).toEqual([["/p/files/a/plan.md", "/p/files/a/report.md"], undefined]);
    // What Delete From Here took gives them back.
    expect(shown([first, again, e("deleted", { from: again.id, how: "none", said: { messages: 0, relayed: 0, posts: 1 } }, at(5))])[0]).toEqual(["/p/files/a/plan.md", "/p/files/a/report.md"]);
    // From before the record kept sources: nothing tells they are one file, so nothing is left out.
    expect(shown([{ ...first, sources: undefined }, again])).toEqual([["/p/files/a/plan.md", "/p/files/a/report.md"], ["/p/files/c/plan.md"]]);
  });

  it("shows a question its agent edited as it is now, marked edited, open and answered", () => {
    const card = e("card", { card: "q1", ask: "question", text: "Får jag byta namn på mappen?" });
    const edit = e("edit", { post: card.id, text: "Vänta med svaret: jag kollar först vem som använder mappen." }, "2026-12-02T10:05:00.000Z");
    expect(pageItems([card, edit])[0]).toMatchObject({ kind: "card", text: "Vänta med svaret: jag kollar först vem som använder mappen.", edited: "2026-12-02T10:05:00.000Z" });
    expect(pageItems([card, edit, e("answer", { card: "q1", text: "Okej" })])[0]).toMatchObject({ kind: "card", answered: true, text: "Vänta med svaret: jag kollar först vem som använder mappen." });
  });

  const asks = (extra = {}) => e("card", { card: "q1", ask: "question", text: "Ship?", background: "It **passes**.", questions: [{ text: "Ship?", recommended: 1, choices: [{ label: "Now" }, { label: "Later", detail: "On Monday" }] }], ...extra }, "2026-12-02T10:01:00.000Z");
  const started = e("turn", { run: "r1", phase: "start" }, "2026-12-02T10:00:01.000Z");

  it("shows an answer that was pressed on its question alone, one that was written as the user's words too", () => {
    const card = asks();
    const answer = (fields: object) => [started, card, e("answer", { card: "q1", ...fields }, "2026-12-02T10:02:00.000Z"), e("post", { text: "Ok" }, "2026-12-02T10:03:00.000Z")];
    const drawn = (fields: object) => seenItems(pageItems(answer(fields))).filter((item) => item.kind !== "work");
    expect(drawn({ text: "Later", pressed: true }).map(({ kind }) => kind)).toEqual(["card", "post"]);
    expect(drawn({ text: "Later", pressed: true })[0]).toMatchObject({ questions: card.kind === "card" && card.questions, background: "It **passes**.", answered: true, answer: { at: "2026-12-02T10:02:00.000Z", picks: [[1]] } });
    expect(drawn({ text: "b" }).map(({ kind }) => kind)).toEqual(["card", "you", "post"]);
    expect(drawn({ text: "b" })[0]).toMatchObject({ answer: { picks: [[1]] } });
    expect((drawn({ text: "Now, if the phone holds" })[0] as { answer: object }).answer).toEqual({ at: "2026-12-02T10:02:00.000Z" });
  });

  it("shows a press at once, as the record will have it", () => {
    const data = { project: "P", program: "/p", task: "t", entries: [started, asks()], runs: [], state: "needs-you" };
    const shown = withPendingActs(data, [{ id: "c-1", at: "2026-12-02T10:02:00.000Z", body: { action: "send", task: "t", card: "q1", text: "Now" } }]);
    expect(seenItems(pageItems(shown.entries)).filter((item) => item.kind !== "work")).toMatchObject([{ kind: "card", answer: { picks: [[0]] } }]);
  });

  it("shows a thread's question in the project's chat where it was asked, one item as it is answered, and a press at once", () => {
    const q = (n: number, answer?: { at: string; text: string }) => e("asked", { task: `t${n}`, title: `Thread ${n}`, card: `q${n}`, text: "Ship?", questions: [{ text: "Ship?", choices: [{ label: "Now" }, { label: "Later" }] }], ...(answer ? { answer } : {}) }, `2026-12-02T10:0${n}:00.000Z`);
    const after = e("post", { text: "Meanwhile" }, "2026-12-02T10:08:00.000Z");
    const entries = [q(1), after, q(1, { at: "2026-12-02T10:09:00.000Z", text: "Later" })];
    expect(pageItems(entries)).toMatchObject([{ kind: "asked", id: "asked-q1", task: "t1", answered: true, answer: { picks: [[1]] } }, { kind: "post" }]);
    // More than three open: the oldest are a line.
    const brief = (list: RecordEntry[]) => pageItems(list).map((item) => (item as { brief?: true }).brief ?? false);
    expect(brief([q(1), q(2), q(3), q(4)])).toEqual([true, false, false, false]);
    // An answer moves no other: not to one in full, not to a line.
    expect(brief([q(1), q(2), q(3), q(4), q(3, { at: "2026-12-02T10:09:00.000Z", text: "Now" })])).toEqual([true, false, false, false]);
    expect(brief([q(1), q(1, { at: "2026-12-02T10:01:30.000Z", text: "Now" }), q(2), q(3), q(4)])).toEqual([false, false, false, false]);
    const data = { project: "P", program: "/p", entries: [q(1), after], runs: [], state: "idle" };
    const press = { id: "c-1", at: "2026-12-02T10:08:30.000Z", body: { action: "send", task: "t1", card: "q1", text: "Now" } };
    expect(pageItems(withPendingActs(data, [press]).entries)[0]).toMatchObject({ kind: "asked", answer: { picks: [[0]] } });
    const now = Date.parse(press.at) + 1000;
    expect(settledActs([press], data, now)).toHaveLength(1);
    expect(settledActs([press], { ...data, entries }, now)).toHaveLength(0);
  });

  it("keeps a question closed unanswered where it stood, with why, and what its turn posts next under it", () => {
    const entries = [started, e("post", { text: "Before" }, "2026-12-02T10:00:30.000Z"), asks(), e("answer", { card: "q1", choice: "closed", closed: "Withdrawn: it solved itself" }, "2026-12-02T10:02:00.000Z"), e("post", { text: "After" }, "2026-12-02T10:03:00.000Z")];
    expect(seenItems(pageItems(entries)).filter((item) => item.kind !== "work")).toMatchObject([{ text: "Before" }, { kind: "card", answer: { closed: "Withdrawn: it solved itself" } }, { text: "After" }]);
  });

  it("shows the one open card, and the answer as the user's words", () => {
    const entries = [
      e("card", { card: "q1", ask: "question", text: "Postgres?" }),
      e("answer", { card: "q1", text: "Ja" }),
      e("card", { card: "q2", ask: "question", text: "Och index?" }),
    ];
    const items = pageItems(entries);
    // The question answered stays where it was asked; the answer opens the turn it starts, and the
    // open card waits under it, in the place of that turn's row.
    expect(items.map((item) => item.kind)).toEqual(["card", "you", "work", "card"]);
    expect(seenItems(items).map((item) => item.kind)).toEqual(["card", "you", "card"]);
    expect(items[0]).toMatchObject({ card: "q1", answered: true });
    expect(items[1]).toMatchObject({ text: "Ja" });
    expect(items[3]).toMatchObject({ card: "q2" });
  });

  it("says a turn held up by an open card waits on the user, from the card on, and works again once answered", () => {
    const card = e("card", { card: "p1", ask: "permission", run: "r1", text: "May it: ls?", options: ["Yes", "No"] }, "2026-12-02T10:00:05.000Z");
    const entries = [
      e("message", { text: "Räkna summan." }, "2026-12-02T10:00:00.000Z"),
      e("turn", { run: "r1", phase: "start" }, "2026-12-02T10:00:01.000Z"),
      card,
    ];
    const runs = [{ id: "r1", agent: "claude", startedAt: "2026-12-02T10:00:01.000Z" }];
    const work = (items: PageItem[]) => items.find((item) => item.kind === "work") as Extract<PageItem, { kind: "work" }>;
    expect(work(pageItems(entries, runs))).toMatchObject({ working: true, waiting: card.at });
    const answered = [...entries, e("answer", { card: "p1", choice: "Yes" }, "2026-12-02T10:01:00.000Z")];
    expect(work(pageItems(answered, runs)).waiting).toBeUndefined();
    expect(work(pageItems(answered, runs)).working).toBe(true);
  });

  it("says where an agent failed and why, and keeps it in place", () => {
    const entries = [
      e("turn", { run: "r1", phase: "start" }, "2026-12-02T10:00:00.000Z"),
      e("turn", { run: "r1", phase: "end", outcome: "interrupted", why: "Claude ended" }, "2026-12-02T10:04:00.000Z"),
    ];
    const items = pageItems(entries, [{ id: "r1", agent: "claude", startedAt: "2026-12-02T10:00:00.000Z" }]);
    const failure = items.at(-1);
    expect(failure).toMatchObject({ kind: "failure", outcome: "interrupted", agent: "claude" });
    expect(failureText(failure as never)).toBe("Claude failed after 4m: Claude ended. Write to go on.");
    expect(failureText({ ...(failure as object), ms: 704 * 60_000 } as never)).toBe("Claude failed after 11h 44m: Claude ended. Write to go on.");
    // The coordinator's message (the user's words it passes on) after it makes it history too.
    expect(pageItems([...entries, e("message", { from: "coordinator", text: "Fortsätt" })]).find((item) => item.kind === "failure")).toMatchObject({ past: true });
    // It stays where it was when the user writes on: nothing that was drawn goes away.
    expect(pageItems([...entries, e("message", { text: "Fortsätt" })]).some((item) => item.kind === "failure")).toBe(true);
  });

  it("says when an agent out of usage goes on by itself, in the failure's own row, until it has", () => {
    const now = Date.parse("2026-12-21T20:00:00.000Z");
    const until = "2026-12-21T20:56:00.000Z";
    const clock = new Date(until).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    const runs = [{ id: "r1", agent: "codex", startedAt: "2026-12-21T19:50:00.000Z", endedAt: "2026-12-21T19:59:59.000Z" }];
    const why = "Codex: You've hit your usage limit.";
    const failed = [
      e("message", { text: "Bygg" }, "2026-12-21T19:54:59.000Z"),
      e("turn", { run: "r1", phase: "start" }, "2026-12-21T19:55:00.000Z"),
      e("turn", { run: "r1", phase: "end", outcome: "failed", why, trouble: { kind: "usage", resetsAt: "2026-12-21T20:55:00.000Z" } }, "2026-12-21T19:59:00.000Z"),
    ];
    const waits = [...failed, e("notice", { notice: "n1", reason: "resume", text: "Goes on by itself at 21:56", until }, "2026-12-21T19:59:02.000Z")];
    const items = pageItems(waits, runs, now);
    expect(items.filter((item) => item.kind === "notice")).toEqual([]);
    const row = items.find((item) => item.kind === "failure");
    expect(failureText(row as never, now)).toBe(`Codex failed after 4m: You've hit your usage limit. It goes on by itself at ${clock}, or when you write.`);
    // What its coordinator writes waits with it: the row stands as it is, and nothing says Working.
    const written = pageItems([...waits, e("message", { from: "coordinator", text: "Ta detta också" }, "2026-12-21T20:00:30.000Z")], runs, now + 60_000);
    expect(written.find((item) => item.kind === "failure")).not.toHaveProperty("past");
    expect(written.some((item) => item.kind === "work" && item.working)).toBe(false);
    // It went on.
    const after = pageItems([...waits, e("notice", { notice: "n1", reason: "resume", ended: true, resumed: true }, until), e("turn", { run: "r2", phase: "start", woke: true }, until)], runs, now);
    expect(after.find((item) => item.kind === "failure")).toMatchObject({ past: true });
    // A limit too far off to wait for, and a login only the user can make.
    const far = pageItems([...failed.slice(0, 2), { ...failed[2], trouble: { kind: "usage", resetsAt: "2027-01-01T00:00:00.000Z" } }] as RecordEntry[], runs, now).find((item) => item.kind === "failure");
    expect(failureText(far as never, now)).toMatch(/^Codex failed after 4m: You've hit your usage limit\. Its limit opens again .+\. Choose another agent to go on now\.$/);
    expect(failureText({ ...(far as object), trouble: { kind: "login" }, why: "unauthorized" } as never, now)).toBe("Codex failed after 4m: unauthorized. Log in to Codex in a terminal, then write to go on.");
  });

  it("says a stop at a limit as past once the agent went on, with its Working row from then", () => {
    const T = (clock: string) => `2026-12-22T${clock}.000Z`;
    const at = (clock: string) => new Date(T(clock)).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    const now = Date.parse(T("16:30:00"));
    const runs = [{ id: "r1", agent: "claude", startedAt: T("09:00:00") }, { id: "r2", agent: "codex", startedAt: T("16:21:00") }];
    const why = "Claude: You've hit your monthly spend limit · your 5-hour limit resets 5:20pm (Europe/Stockholm)";
    const stopped = [
      e("message", { from: "user", text: "Klart" }, T("14:00:00")),
      e("turn", { run: "r1", phase: "start" }, T("14:00:01")),
      e("turn", { run: "r1", phase: "end", outcome: "failed", why, trouble: { kind: "usage", resetsAt: T("16:20:00") } }, T("14:00:20")),
      e("notice", { notice: "n1", reason: "resume", text: "", until: T("16:21:00") }, T("14:00:22")),
    ];
    const line = (entries: RecordEntry[]) => failureText(pageItems(entries, runs, now).find((item) => item.kind === "failure") as never, now);
    // A command its rest stopped is a quiet line where it happened, never a standing notice.
    const halted = [e("message", { from: "user", text: "Bygg" }, T("10:00:00")), e("notice", { notice: "s1", reason: "stopped", run: "r1", ended: true, text: "Background command \"npm test\" was stopped: rested after 3 hours idle" }, T("13:00:00"))];
    expect(pageItems(halted, runs, now).filter((item) => item.kind === "event" || item.kind === "notice")).toEqual([expect.objectContaining({ kind: "event", text: "Background command \"npm test\" was stopped: rested after 3 hours idle" })]);
    const went = [...stopped, e("notice", { notice: "n1", reason: "resume", ended: true, resumed: true }, T("16:21:00")), e("turn", { run: "r1", phase: "start", woke: true, cause: "resume" }, T("16:21:01"))];
    expect(line(went)).toBe(`Claude stopped at its usage limit and went on at ${at("16:21:01")}`);
    // It works on what it stopped at, under the line, and not since the message hours ago.
    expect(pageItems(went, runs, now).map((item) => item.kind)).toEqual(["you", "failure", "work"]);
    expect(pageItems(went, runs, now).at(-1)).toMatchObject({ working: true, startedAt: T("16:21:01") });
    // What another agent wrote while it waited has its own turn still to come.
    const waited = [...stopped, e("message", { from: "coordinator", text: "Ta detta också" }, T("15:00:00")), ...went.slice(-2)];
    expect(pageItems(waited, runs.slice(0, 1), now).map((item) => item.kind)).toEqual(["you", "failure", "work", "relay"]);
    // Refused again: it tried.
    expect(line([...went, e("turn", { run: "r1", phase: "end", outcome: "failed", why, trouble: { kind: "usage" } }, T("16:21:05"))])).toBe(`Claude stopped at its usage limit and tried again at ${at("16:21:01")}`);
    // Written past, with nothing begun yet; and another agent chosen to go on.
    const written = [...stopped, e("message", { from: "user", text: "Fortsätt" }, T("16:20:30"))];
    expect(line(written)).toBe("Claude stopped at its usage limit");
    expect(line([...written, e("turn", { run: "r2", phase: "start" }, T("16:21:01"))])).toBe(`Claude stopped at its usage limit, and Codex went on at ${at("16:21:01")}`);
    // Any other failure keeps its words.
    const other = [...stopped.slice(0, 2), e("turn", { run: "r1", phase: "end", outcome: "failed", why: "Claude ended" }, T("14:00:20")), e("turn", { run: "r1", phase: "start" }, T("14:00:30"))];
    expect(line(other)).toBe(`Claude failed: Claude ended. It went on at ${at("14:00:30")}`);
  });

  it("says an agent that is not logged in as that, and as past once its turn went again", () => {
    const entries = [
      e("message", { text: "Fortsätt" }, "2026-12-05T16:37:16.000Z"),
      e("turn", { run: "r1", phase: "start" }, "2026-12-05T16:37:21.000Z"),
      e("turn", { run: "r1", phase: "end", outcome: "failed", login: true, why: "Claude is not logged in (Authentication required)" }, "2026-12-05T16:37:22.000Z"),
    ];
    const runs = [{ id: "r1", agent: "claude", startedAt: "2026-12-05T16:37:16.000Z" }];
    const failure = pageItems(entries, runs).find((item) => item.kind === "failure");
    expect(failure).toMatchObject({ kind: "failure", login: true });
    expect(failure).not.toHaveProperty("past");
    expect(failureText(failure as never)).toBe("Claude is not logged in, so it cannot go on. Log in, and its turn goes on by itself.");
    const after = pageItems([...entries, e("turn", { run: "r1", phase: "start" }, "2026-12-05T16:40:15.000Z")], runs);
    const past = after.find((item) => item.kind === "failure");
    expect(past).toMatchObject({ past: true });
    expect(failureText(past as never)).toBe("Claude was not logged in");
  });

  it("knows a turn under way and names the subagents", () => {
    expect(working([e("turn", { run: "r1", phase: "start" })])).toBe(true);
    expect(working([e("turn", { run: "r1", phase: "start" }), e("turn", { run: "r1", phase: "end", outcome: "ok" })])).toBe(false);
    // Only the ones running count; the one running opens at once.
    expect(subagentsLabel([{ id: "a", agent: "claude", startedAt: "2026-12-04T10:00:00Z" }, { id: "b", agent: "kiro", startedAt: "2026-12-03T10:00:00Z", endedAt: "2026-12-03T11:00:00Z" }])).toEqual({ count: 1, title: "Claude running · 1 earlier", opens: "a" });
    expect(subagentsLabel([{ id: "b", agent: "kiro", startedAt: "2026-12-03T10:00:00Z", endedAt: "2026-12-03T11:00:00Z" }])).toEqual({ count: 0, title: "None running · 1 earlier", opens: "b" });
    // Runs that went on in one session are one subagent.
    const runs = [
      { id: "r1", agent: "claude", session: "s1", startedAt: "2026-12-03T10:00:00Z", endedAt: "2026-12-03T11:00:00Z" },
      { id: "r2", agent: "claude", session: "s1", startedAt: "2026-12-04T09:00:00Z" },
      { id: "r0", agent: "kiro", startedAt: "2026-12-02T10:00:00Z", endedAt: "2026-12-02T11:00:00Z" },
    ];
    expect(subagentSessions(runs).map((session) => [session.run.id, session.runs, session.running])).toEqual([["r2", 2, true], ["r0", 1, false]]);
    // A coordinator that rested and went on in its session, with starts that failed before they had
    // one: its icon opens that agent, never the list.
    const rested = [
      { id: "c3", agent: "claude", session: "s1", startedAt: "2026-12-06T12:39:46Z", endedAt: "2026-12-06T13:15:07Z" },
      { id: "c2", agent: "claude", session: "s1", startedAt: "2026-12-06T10:58:37Z", endedAt: "2026-12-06T11:35:30Z" },
      { id: "f1", agent: "claude", startedAt: "2026-12-05T16:37:26Z", endedAt: "2026-12-05T16:37:26Z" },
      { id: "c1", agent: "claude", session: "s1", startedAt: "2026-12-05T12:41:17Z", endedAt: "2026-12-05T14:24:20Z" },
    ];
    expect(subagentsLabel(rested).opens).toBe("c3");
    // Two agents that ended: the list, to choose.
    expect(subagentsLabel([...rested, { id: "k1", agent: "kiro", session: "s2", startedAt: "2026-12-04T10:00:00Z", endedAt: "2026-12-04T11:00:00Z" }]).opens).toBeUndefined();
  });
});

describe("transcripts", () => {
  it("a push from the page's end adds, from 0 starts again, and one the page partly has adds only the rest", () => {
    const push = (from: number, updates: unknown[]) => ({ from, updates, times: [], ended: false });
    expect(takeTranscript([], push(0, ["a", "b"]))).toEqual(["a", "b"]);
    expect(takeTranscript(["a", "b"], push(2, ["c"]))).toEqual(["a", "b", "c"]);
    expect(takeTranscript(["a", "b", "c"], push(0, ["x"]))).toEqual(["x"]);
    expect(takeTranscript(["a", "b"], push(1, ["b", "c"]))).toEqual(["a", "b", "c"]);
    expect(takeTranscript(["a"], push(3, ["d"]))).toEqual(["a"]);
  });

  it("a post is shown in the subagent that was running when it was written", () => {
    const runs = [
      { id: "r1", agent: "kiro", startedAt: "2026-12-03T01:00:00Z", endedAt: "2026-12-03T01:10:00Z" },
      { id: "r2", agent: "claude", startedAt: "2026-12-03T01:20:00Z" },
    ];
    expect(runAt(runs, "2026-12-03T01:05:00Z")).toBe("r1");
    expect(runAt(runs, "2026-12-03T01:25:00Z")).toBe("r2");
    expect(runAt(runs, "2026-12-03T01:15:00Z")).toBeUndefined();
  });
});

describe("a line sent again after its turn failed", () => {
  it("goes on in its message's turn, with its Working row, under the failure said as past", () => {
    const message = e("message", { from: "user", text: "En sammanfattning, tack" }, "2026-12-10T07:53:07.000Z");
    const failed = [
      message,
      e("turn", { run: "r1", phase: "start" }, "2026-12-10T07:53:12.000Z"),
      e("turn", { run: "r1", phase: "end", outcome: "failed", why: "Session f7c7875d not found" }, "2026-12-10T07:53:14.000Z"),
    ];
    const working = (items: ReturnType<typeof pageItems>) => items.filter((item) => item.kind === "work" && (item as { working: boolean }).working);
    expect(working(pageItems(failed))).toEqual([]);
    // The supervisor sends the refused line again: no wake, nothing said since.
    const again = [...failed, e("turn", { run: "r1", phase: "start" }, "2026-12-10T07:53:23.000Z")];
    const items = pageItems(again);
    expect(working(items)).toHaveLength(1);
    expect(items.filter((item) => item.kind === "failure")).toEqual([expect.objectContaining({ past: true })]);
    expect(items.findIndex((item) => item.kind === "failure")).toBeLessThan(items.indexOf(working(items)[0]));
    // Its post shows when it ends, as a wake's that posted would not have otherwise.
    const done = pageItems([...again, e("post", { text: "Här är den" }, "2026-12-10T07:53:58.000Z"), e("turn", { run: "r1", phase: "end", outcome: "ok" }, "2026-12-10T07:54:00.000Z")]);
    expect(done.filter((item) => item.kind === "post")).toHaveLength(1);
    expect(working(done)).toEqual([]);
    // A wake after a failure is no resend: it is a wake's turn of its own, unseen until it posts.
    expect(working(pageItems([...failed, e("turn", { run: "r1", phase: "start", woke: true }, "2026-12-10T07:53:23.000Z")]))).toEqual([]);
    // A turn on a new message is that message's.
    const next = pageItems([...failed, e("message", { from: "user", text: "Igen" }, "2026-12-10T07:53:20.000Z"), e("turn", { run: "r1", phase: "start" }, "2026-12-10T07:53:23.000Z")]);
    expect(next.map((item) => item.kind).slice(-2)).toEqual(["you", "work"]);
  });
});

describe("an agent's words", () => {
  it("fold to one row, never the user's bubble", () => {
    const items = pageItems([e("message", { from: "agent", who: "claude", text: "Bygg en butik" })]);
    expect(items[0]).toEqual(expect.objectContaining({ kind: "relay", who: "claude", text: "Bygg en butik" }));
    expect(pageItems([e("message", { from: "coordinator", who: "coordinator-1", text: "Ta PR:en" })])[0]).toEqual(expect.objectContaining({ kind: "relay", who: "Coordinator", text: "Ta PR:en" }));
    // The user's own words a coordinator forwards show as theirs, with the whole of what the agent got.
    const forwarded = [{ id: "m-1", at: "2026-12-06T10:00:00Z", text: "Stoppknappen är för liten" }];
    expect(pageItems([e("message", { from: "coordinator", text: "Forwarded… Stoppknappen är för liten", forwarded })])[0])
      .toEqual(expect.objectContaining({ kind: "forwarded", whole: "Forwarded… Stoppknappen är för liten", messages: [expect.objectContaining({ id: "m-1", text: "Stoppknappen är för liten" })] }));
    // And the work it starts shows at once.
    expect(items[1]).toMatchObject({ kind: "work", working: true });
  });
});

describe("what goes between threads and projects", () => {
  const at = (minute: number) => `2026-12-23T10:${String(minute).padStart(2, "0")}:00.000Z`;
  const asked = e("sent", { to: "Design system", project: "Design system", exchange: "m-1", as: "question", text: "Which red?" }, at(1));
  const answer = (fields: Partial<Entry<"message">> = {}) => e("message", { from: "agent", who: "Design system", project: "Design system", exchange: "m-1", as: "answer", text: "The token red.", ...fields }, at(3));
  const begun = [e("message", { text: "Bygg det" }, at(0)), e("turn", { run: "r1", phase: "start" }, at(0))];
  const sent = (items: PageItem[]) => items.filter((item): item is Extract<PageItem, { kind: "sent" }> => item.kind === "sent");

  it("is one line per question, which says in place that its answer came", () => {
    const waiting = pageItems([...begun, asked]);
    expect(sent(waiting).map(sentLine)).toEqual(["Asked Design system, waiting"]);
    const answered = pageItems([...begun, asked, answer({ steer: true })]);
    expect(sent(answered).map(sentLine)).toEqual(["Asked Design system, answered"]);
    expect(sent(answered)[0].answers).toEqual([{ at: at(3), text: "The token red." }]);
    // The same row in the same place, and none for the answer.
    expect(answered.map((item) => item.kind)).toEqual(waiting.map((item) => item.kind));
    expect(sent(answered)[0].id).toBe(sent(waiting)[0].id);
  });

  it("shows the turn a later answer begins as work", () => {
    const over = [...begun, asked, e("turn", { run: "r1", phase: "end", outcome: "ok" }, at(2)), answer(), e("turn", { run: "r1", phase: "start" }, at(3))];
    expect(pageItems(over, [], Date.parse(at(4))).at(-1)).toMatchObject({ kind: "work", working: true });
    expect(sent(pageItems(over))).toHaveLength(1);
  });

  it("says what was told, what was answered, and why nothing went", () => {
    const items = sent(pageItems([...begun,
      e("sent", { to: "Fix the cart", task: "fix-the-cart", exchange: "m-2", as: "message", text: "It is shipped_at.", forwarded: [{ id: "m-9", at: at(0), text: "Bygg det" }] }),
      e("sent", { to: "Shop", project: "Shop", exchange: "m-3", as: "answer", text: "As a package." }),
      e("sent", { to: "Shop", project: "Shop", exchange: "m-4", as: "question", text: "And?", failed: "its messages with other projects are off" }),
    ]));
    expect(items.map(sentLine)).toEqual(["Told Fix the cart", "Answered Shop", "Not sent to Shop: its messages with other projects are off"]);
    expect(items[0]).toMatchObject({ task: "fix-the-cart", withWords: true });
  });

  it("names a question that came, and work for it, but none for what is only for knowing", () => {
    const question = pageItems([e("message", { from: "agent", who: "Shop", project: "Shop", exchange: "m-5", as: "question", text: "How?" }, at(0))], [], Date.parse(at(0)));
    expect(question[0]).toMatchObject({ kind: "relay", who: "Shop", as: "question" });
    expect(question[1]).toMatchObject({ kind: "work", working: true });
    const told = pageItems([e("message", { from: "agent", who: "Shop", project: "Shop", exchange: "m-6", as: "message", rides: true, text: "FYI" }, at(0))], [], Date.parse(at(0)));
    expect(told.map((item) => item.kind)).toEqual(["relay"]);
  });

  it("draws the user's words from elsewhere as theirs, with where they wrote them", () => {
    const [item] = pageItems([e("message", { from: "agent", who: "Fix the cart in Shop", project: "Shop", exchange: "m-7", as: "message", text: "It is for the export.", forwarded: [{ id: "m-9", at: at(0), text: "Lägg till kolumnen" }] })]);
    expect(item).toMatchObject({ kind: "forwarded", place: "Shop", whole: "It is for the export.", messages: [{ id: "m-9", text: "Lägg till kolumnen" }] });
  });
});

describe("the row of a project page's agent settings", () => {
  const kiro = { agent: "kiro-cli chat", name: "Kiro", model: "claude-opus-4.5", takes: { model: true, effort: false } };
  it("lists Default, what the agent offers, and a current choice it does not offer", () => {
    expect(settingChoices([{ value: "opus", name: "Opus" }], "opus")).toEqual([{ value: "default", name: "Default" }, { value: "opus", name: "Opus" }]);
    expect(settingChoices(undefined, "gpt-5")).toEqual([{ value: "default", name: "Default" }, { value: "gpt-5", name: "gpt-5" }]);
    expect(choiceName([{ value: "opus", name: "Opus" }], "opus")).toBe("Opus");
    expect(choiceName(undefined, undefined)).toBe("Default");
  });
  it("names an agent by its profile, and lists the one it runs when no profile has it", () => {
    const profiles = [{ title: "Claude", command: "claude" }, { title: "Kiro (reporting)", command: "kiro-cli chat" }];
    expect(agentTitle(profiles, kiro)).toBe("Kiro (reporting)");
    expect(agentOptions([{ title: "Claude", command: "claude" }], kiro).map((entry) => entry.title)).toEqual(["Kiro", "Claude"]);
    expect(agentKey("/opt/bin/kiro-cli chat")).toBe("kiro");
  });
  it("asks for an agent where the project has none", () => {
    const none = { agent: "", name: "", takes: { model: false, effort: false } };
    expect(agentTitle([{ title: "Claude", command: "claude" }], none)).toBe("Choose agent");
    expect(agentOptions([{ title: "Claude", command: "claude" }], none)).toEqual([{ title: "Choose agent", command: "" }, { title: "Claude", command: "claude" }]);
    expect(agentValue([{ title: "Claude", command: "claude" }], none)).toBe("");
  });
  it("lists an agent once when the project names it otherwise than its profile", () => {
    const profiles = [{ title: "Claude", command: "claude" }, { title: "Kiro", command: "kiro-cli" }];
    expect(agentOptions(profiles, kiro).map((entry) => entry.title)).toEqual(["Claude", "Kiro"]);
    expect(agentValue(profiles, kiro)).toBe("kiro-cli");
    expect(agentTitle(profiles, kiro)).toBe("Kiro");
  });
  it("says when another agent runs than the one chosen", () => {
    const settings = { ...kiro, agent: "claude", name: "Claude", from: "coordinator" as const, workers: { ...kiro, follows: true }, choices: {} };
    expect(switchLine(settings, "Claude")).toBeUndefined();
    expect(switchLine({ ...settings, running: { name: "Kiro" } }, "Claude")).toBeUndefined();
    expect(switchLine({ ...settings, running: { name: "Kiro", switching: true } }, "Claude")).toBe("Kiro stops after this turn. Claude takes your next message.");
  });
});

describe("a notice about a subagent", () => {
  it("shows last while it stands, counted on, and goes when it ends", () => {
    const runs = [{ id: "r1", agent: "kiro-cli", startedAt: "2026-12-03T10:00:00Z" }];
    const opened = e("notice", { notice: "silent-r1", reason: "silent", run: "r1", text: "No output from Kiro since 10:05", since: "2026-12-03T10:05:00Z" });
    const items = pageItems([e("turn", { run: "r1", phase: "start" }), opened], runs);
    const notice = items.at(-1);
    expect(notice).toMatchObject({ kind: "notice", reason: "silent", agent: "kiro-cli", run: "r1" });
    expect(noticeText(notice as Extract<typeof notice, { kind: "notice" }>, Date.parse("2026-12-03T10:19:00Z"))).toBe("No output from Kiro for 14m");
    const nameless = e("notice", { notice: "silent-r2", reason: "silent", run: "r2", text: "No output", since: "2026-12-03T10:05:00Z" });
    expect(noticeText(nameless as Extract<typeof nameless, { kind: "notice" }>, Date.parse("2026-12-03T10:06:00Z"))).toBe("No output from its agent for 1m");
    expect(pageItems([e("turn", { run: "r1", phase: "start" }), opened, e("notice", { notice: "silent-r1", reason: "silent", run: "r1", text: "", ended: true })], runs).some((item) => item.kind === "notice")).toBe(false);
  });
});

describe("a turn someone stopped", () => {
  it("says Stopped in a quiet line and no failure", () => {
    const said = e("message", { from: "user", text: "Gör det" });
    const items = pageItems([said, e("turn", { run: "r1", phase: "start" }), e("turn", { run: "r1", phase: "end", outcome: "stopped" })]);
    expect(items.map((item) => item.kind)).toEqual(["you", "event", "work"]);
    expect(items[1]).toMatchObject({ text: "Stopped" });
  });
});

describe("a thread the coordinator started", () => {
  it("leaves no row of its own: the coordinator says it in its words", () => {
    const started = e("started", { task: "fix-export", title: "Fix the export button" });
    const quiet = pageItems([e("turn", { run: "r1", phase: "start", woke: true }), started, e("turn", { run: "r1", phase: "end", outcome: "quiet" })]);
    expect(quiet).toEqual([]);
    const said = e("message", { from: "user", text: "Starta en tråd för exporten" });
    const items = pageItems([said, e("turn", { run: "r2", phase: "start" }), started, e("post", { text: "Exporten har en egen tråd nu." }), e("turn", { run: "r2", phase: "end", outcome: "ok" })]);
    expect(items.map((item) => item.kind)).toEqual(["you", "post", "work"]);
  });
});

describe("a turn that never said it ended", () => {
  it("is over once a later turn starts or its subagent has ended", () => {
    const runs = [{ id: "r1", agent: "kiro-cli", startedAt: "2026-12-03T07:00:00Z", endedAt: "2026-12-03T09:00:00Z" }, { id: "r2", agent: "kiro-cli", startedAt: "2026-12-03T09:50:00Z" }];
    const said = () => e("message", { from: "user", text: "Gör det" });
    const entries = [said(), e("turn", { run: "r1", phase: "start" }), said(), e("turn", { run: "r2", phase: "start" }), e("turn", { run: "r2", phase: "end", outcome: "ok" })];
    expect(pageItems(entries, runs).filter((item) => item.kind === "work").map((item) => (item as { working: boolean }).working)).toEqual([false, false]);
    expect(pageItems([said(), e("turn", { run: "r1", phase: "start" })], runs).filter((item) => item.kind === "work").map((item) => (item as { working: boolean }).working)).toEqual([false]);
    expect(working([e("turn", { run: "r1", phase: "start" })], runs)).toBe(false);
    // The same subagent starting again.
    const again = pageItems([said(), e("turn", { run: "r2", phase: "start" }), said(), e("turn", { run: "r2", phase: "start" }), e("turn", { run: "r2", phase: "end", outcome: "ok" })], runs);
    expect(again.filter((item) => item.kind === "work").map((item) => (item as { working: boolean }).working)).toEqual([false, false]);
  });
});

describe("what the user just sent", () => {
  it("is working at once, and the record's message and turn take its place", () => {
    const sent = e("message", { from: "user", text: "och nu?" }, "2026-12-03T12:00:00.000Z");
    const waiting = pageItems([sent]);
    expect(waiting.at(-1)).toMatchObject({ kind: "work", working: true, startedAt: "2026-12-03T12:00:00.000Z" });
    const started = pageItems([sent, e("turn", { run: "r1", phase: "start" }, "2026-12-03T12:00:04.000Z")]);
    expect(started.filter((item) => item.kind === "work")).toHaveLength(1);
    const failed = pageItems([sent, e("turn", { run: "none", phase: "end", outcome: "failed", why: "no agent" }, "2026-12-03T12:00:02.000Z")]);
    expect(failed.some((item) => item.kind === "work" && (item as { working: boolean }).working)).toBe(false);
    const pending = [{ id: "p1", text: "och nu?", at: "2026-12-03T12:00:01.000Z" }];
    expect(settledSends(pending, [])).toHaveLength(1);
    expect(settledSends(pending, [sent])).toHaveLength(0);
    // Written while the agent's question waited, it is the question's answer: drawn once.
    const answer = e("answer", { card: "q1", text: "och nu?" }, "2026-12-03T12:00:02.000Z");
    expect(settledSends(pending, [answer])).toHaveLength(0);
    expect(settledSends(pending, [e("answer", { card: "p1", choice: "Yes" }, "2026-12-03T12:00:02.000Z")])).toHaveLength(1);
  });
});

describe("a thread page at rest", () => {
  it("says what the thread is for without the role line, where it stands, and why each subagent started in plain words", () => {
    expect(briefGoal("\nROLE: worker\n\nGoal: build work item PH-07a.\n")).toBe("build work item PH-07a.");
    expect(reportWord("blocked")).toBe("Blocked");
    expect(subagentLine({ id: "r", agent: "kiro-cli", start: "replaced", why: "its coordinator started it again", startedAt: "2026-12-03T10:00:00Z" })).toBe("Started again by the coordinator");
    expect(subagentLine({ id: "r", agent: "kiro-cli", start: "fresh", why: "the user wrote", startedAt: "2026-12-03T10:00:00Z" })).toBe("Started when you wrote");
    expect(subagentLine({ id: "r", agent: "kiro-cli", start: "fresh", why: "rested after 30 minutes idle", startedAt: "2026-12-03T10:00:00Z", endedAt: "2026-12-03T11:00:00Z" })).toBe("Started · ended: rested after 30 minutes idle");
  });
});

describe("an answered permission", () => {
  it("keeps the tool call it asked about, and says the answer by what it would do", () => {
    const tool = { title: "post", kind: "other", rawInput: { text: "PR 12 is open." } };
    const card = e("card", { card: "p1", ask: "permission", run: "r1", text: "May Kiro post this to you?", options: ["Allow once", "Always allow", "Deny"], kinds: ["allow_once", "allow_always", "reject_once"], tool });
    const runs = [{ id: "r1", agent: "kiro-cli", startedAt: "2026-12-16T10:00:00.000Z" }];
    expect(pageItems([card], runs).find((item) => item.kind === "card")).toMatchObject({ tool, kinds: ["allow_once", "allow_always", "reject_once"], agent: "kiro-cli" });
    expect(pageItems([card, e("answer", { card: "p1", choice: "Deny" })], runs)).toEqual([expect.objectContaining({ kind: "event", text: "Refused post" })]);
  });

  it("stays as one quiet line saying what the user chose", () => {
    const items = pageItems([e("card", { card: "p1", ask: "permission", text: "May it: Read File?", options: ["Allow"] }), e("answer", { card: "p1", choice: "Always allow" })]);
    expect(items).toEqual([expect.objectContaining({ kind: "event", text: "Allowed Read File from now on" })]);
    expect(permissionLine("Yes", "git add …")).toBe("Allowed git add …");
    expect(permissionLine("No", "rm …")).toBe("Refused rm …");
    expect(permissionLine("Yes, allow all edits during this session", "Edit")).toBe("Allowed Edit for the session");
    expect(shortAsk("Read File")).toBe("Read File");
    expect(shortAsk("python3 -I -c '\nimport sys\n'")).toBe("python3 -I -c …");
    expect(shortAsk("Load skill: agents-coordinator")).toBe("Load skill: agents-coordinator");
    expect(shortAsk("cd /Users/Shared/code/shop && git add -A && git commit -m \"Fix VAT\"")).toBe("git add …");
    expect(shortAsk("/Users/p/.agents/agents-next/bin/agents-app-control agent send \"Rabatt före moms\" --to lista --reply-to m-1 2>&1")).toBe("agents-app-control agent send …");
    expect(shortAsk("C=/x/agents-app-control; $C agent status --json")).toBe("$C agent status …");
    expect(shortAsk("python3 -m pytest -v")).toBe("python3 -m pytest -v");
  });
});

describe("the turn under way", () => {
  const turn = [
    e("message", { from: "user", text: "kör" }, "2026-12-04T09:00:00.000Z"),
    e("turn", { run: "r1", phase: "start" }, "2026-12-04T09:00:01.000Z"),
    e("post", { text: "Jag börjar." }, "2026-12-04T09:00:05.000Z"),
  ];

  it("is last, under what its agent posted in it, with only an open permission below", () => {
    const items = pageItems([...turn, e("card", { card: "c1", ask: "permission", text: "May it: ls?", options: ["Yes", "No"] }, "2026-12-04T09:00:06.000Z")]);
    expect(seenItems(items).map((item) => item.kind)).toEqual(["you", "post", "work", "card"]);
  });

  it("gives its row's place to a question when it comes, so nothing on the page moves as the turn ends", () => {
    const asked = [...turn, e("card", { card: "c1", ask: "question", text: "Vilken?" }, "2026-12-04T09:00:06.000Z")];
    const shown = (items: PageItem[]) => seenItems(items).map((item) => item.kind);
    expect(shown(pageItems(asked))).toEqual(["you", "post", "card"]);
    const ended = pageItems([...asked, e("turn", { run: "r1", phase: "end", outcome: "ok" }, "2026-12-04T09:00:08.000Z")]);
    expect(shown(ended)).toEqual(["you", "post", "card"]);
    // How long the turn worked is still known, for the time under its post.
    expect([...workedForPosts(ended).values()].map((worked) => worked.text)).toEqual(["Worked 8s"]);
  });
});

describe("a resolved thread", () => {
  it("says it in the bar over its field, not also as its last line; a reopen stays a line", () => {
    const post = e("post", { text: "Klart." }, "2026-12-04T10:00:00.000Z");
    const resolved = e("resolved", { who: "coordinator" }, "2026-12-04T10:01:00.000Z");
    expect(pageItems([post, resolved]).map((item) => item.kind)).toEqual(["post"]);
    const reopened = e("reopened", { who: "user" }, "2026-12-04T10:02:00.000Z");
    expect(pageItems([post, resolved, reopened]).filter((item) => item.kind === "event").map((item) => (item as { text: string }).text)).toEqual(["Resolved", "Reopened"]);
  });
});

describe("a thread resolved with the user's words last", () => {
  const sent = "2026-12-04T10:00:00.000Z";
  const entries = [e("message", { text: "Tack" }, sent), e("resolved", { who: "user" }, "2026-12-04T10:01:00.000Z")];
  it("says nothing of an agent that was not started, and draws what is written after it last", () => {
    const now = Date.parse("2026-12-05T10:00:00.000Z");
    expect(pageItems(entries, [], now).map((item) => item.kind)).toEqual(["you"]);
    const more = [...entries, e("reopened", { who: "user" }, "2026-12-05T09:59:58.000Z"), e("message", { text: "En sak till" }, "2026-12-05T09:59:59.000Z")];
    expect(pageItems(more, [], now).map((item) => item.kind)).toEqual(["you", "event", "event", "you", "work"]);
  });
});

describe("the time under a message", () => {
  it("has its day when that is not today, and its year when that is not this one", () => {
    const now = new Date(2026, 11, 27, 12).getTime(), at = (year: number, month: number, day: number) => whenOf(new Date(year, month, day, 9, 5).toISOString(), now);
    expect(at(2026, 11, 27)).not.toMatch(/27/);
    expect(at(2026, 10, 18)).toMatch(/18/);
    expect(at(2026, 10, 18)).not.toMatch(/2026/);
    expect(at(2025, 10, 18)).toMatch(/2025/);
  });
});

describe("a turn nothing on the page began (a wake)", () => {
  it("shows no Working line, and leaves none unless it posts", () => {
    const start = e("turn", { run: "r1", phase: "start" }, "2026-12-04T10:00:00.000Z");
    expect(pageItems([start])).toEqual([]);
    expect(pageItems([start, e("turn", { run: "r1", phase: "end", outcome: "ok" }, "2026-12-04T10:00:05.000Z")])).toEqual([]);
    const post = e("post", { text: "Tråden är klar." }, "2026-12-04T10:00:04.000Z");
    expect(pageItems([start, post]).map((item) => item.kind)).toEqual(["post", "work"]);
    expect(pageItems([start, post, e("turn", { run: "r1", phase: "end", outcome: "ok" }, "2026-12-04T10:00:05.000Z")]).map((item) => item.kind)).toEqual(["post", "work"]);
    // One the user's words began keeps its line from the start.
    const asked = [e("message", { from: "user", text: "Hur går det?" }, "2026-12-04T09:59:59.000Z"), start];
    expect(pageItems(asked).map((item) => item.kind)).toEqual(["you", "work"]);
  });
});

describe("a page's context warning", () => {
  it("shows past 150k for the run that works now, never for an ended one", () => {
    const runs = [{ id: "r1", agent: "claude", startedAt: "2026-12-04T10:00:00Z" }, { id: "r0", agent: "claude", startedAt: "2026-12-03T10:00:00Z", endedAt: "2026-12-03T11:00:00Z" }];
    expect(contextWarning({ runs, usage: { tokens: 152_400, run: "r1" } })).toBe("152k context");
    expect(contextWarning({ runs, usage: { tokens: 90_000, run: "r1" } })).toBeUndefined();
    expect(contextWarning({ runs, usage: { tokens: 180_000, run: "r0" } })).toBeUndefined();
  });
});

describe("a page's context gauge", () => {
  const runs = [{ id: "r1", agent: "kiro", startedAt: "2026-12-04T10:00:00Z", endedAt: "2026-12-04T10:30:00Z" }, { id: "r0", agent: "kiro", startedAt: "2026-12-03T10:00:00Z", endedAt: "2026-12-03T11:00:00Z" }];
  it("shows the newest run's context and spend as the ACP view's ring has them", () => {
    expect(pageUsage({ runs, usage: { tokens: 52_000, size: 200_000, cost: { amount: 3.2, currency: "credits" }, run: "r1" } }))
      .toEqual({ used: 52_000, size: 200_000, cost: { amount: 3.2, currency: "credits" } });
    // The spend alone, when the agent gives no context.
    expect(pageUsage({ runs, usage: { tokens: 0, cost: { amount: 1, currency: "credits" }, run: "r1" } })).toEqual({ used: 0, size: 0, cost: { amount: 1, currency: "credits" } });
  });
  it("shows nothing from an earlier run, or when the agent gave nothing", () => {
    expect(pageUsage({ runs, usage: { tokens: 52_000, size: 200_000, run: "r0" } })).toBeUndefined();
    expect(pageUsage({ runs, usage: { tokens: 0, run: "r1" } })).toBeUndefined();
    expect(pageUsage({ runs })).toBeUndefined();
  });
});

describe("a post in the turn under way", () => {
  it("ends its Working block: a new one starts under the post, counted from it, the turn's start kept", () => {
    const entries = [
      { ...e("message", { from: "user", text: "kör", cid: "c1" }, "2026-12-07T09:00:00.000Z"), id: "m1" },
      { ...e("turn", { run: "r1", phase: "start" }, "2026-12-07T09:00:01.000Z"), id: "t1" },
    ];
    const before = pageItems(entries);
    expect(before.map((item) => item.id)).toEqual(["c1", "g-c1-work"]);
    const post = { ...e("post", { text: "Halvvägs." }, "2026-12-07T09:02:00.000Z"), id: "p1" };
    const after = pageItems([...entries, post]);
    // The block before the post is not drawn on under it (its fold would hold what led up to the
    // post); a new one, its own id so it starts folded, is last.
    expect(after.map((item) => item.id)).toEqual(["c1", "p1", "g-c1-work-p1"]);
    expect(after[2]).toMatchObject({ working: true, from: "2026-12-07T09:02:00.000Z", startedAt: "2026-12-07T09:00:00.000Z", turnAt: "2026-12-07T09:00:01.000Z", run: "r1" });
    const second = { ...e("post", { text: "Klart." }, "2026-12-07T09:04:00.000Z"), id: "p2" };
    const ended = pageItems([...entries, post, second, e("turn", { run: "r1", phase: "end", outcome: "ok" }, "2026-12-07T09:04:05.000Z")]);
    expect(ended.map((item) => item.id)).toEqual(["c1", "p1", "p2", "g-c1-work-p2"]);
    expect(ended[3]).toMatchObject({ working: false, endedAt: "2026-12-07T09:04:05.000Z", startedAt: "2026-12-07T09:00:00.000Z" });
  });

  it("leaves a turn that has ended as it was", () => {
    const items = pageItems([
      { ...e("message", { from: "user", text: "kör", cid: "c1" }), id: "m1" },
      { ...e("turn", { run: "r1", phase: "start" }), id: "t1" },
      e("turn", { run: "r1", phase: "end", outcome: "ok" }),
      { ...e("post", { text: "Efteråt." }), id: "p1" },
    ]);
    expect(items.map((item) => item.id)).toEqual(["c1", "p1", "g-c1-work"]);
  });
});

describe("a message written in a resolved thread", () => {
  const at = (second: number) => `2026-12-22T10:00:${String(second).padStart(2, "0")}.000Z`;
  const entries: RecordEntry[] = [{ id: "p1", at: at(1), kind: "post", text: "Klart" }, { id: "r1", at: at(2), kind: "resolved", who: "user" }];
  const send = { id: "c1", at: at(9), text: "En sak till", task: "saga" };
  const page = (now: RecordEntry[], sends: Parameters<typeof reopenedBySends>[1]) => {
    const data = reopenedBySends({ program: "p", task: "saga", title: "Saga", state: now.at(-1)?.kind === "resolved" ? "resolved" : "idle", entries: now, runs: [] } as unknown as RecordPageData, sends);
    return { state: data.state, rows: withPendingSends(pageItems(data.entries, []), settledSends(sends, data.entries)).map((item) => (item.kind === "event" ? `${item.id} ${item.text}` : item.kind)) };
  };
  it("opens it at once, with the rows the record will have, so nothing comes over the message later", () => {
    expect(page(entries, [])).toEqual({ state: "resolved", rows: ["post"] });
    const pressed = page(entries, [send]);
    expect(pressed).toEqual({ state: "idle", rows: ["post", "r1 Resolved", "r1-reopened Reopened", "you", "work"] });
    const half: RecordEntry[] = [...entries, { id: "o1", at: at(9), kind: "reopened", who: "user" }];
    expect(page(half, [send])).toEqual(pressed);
    expect(page([...half, { id: "m1", cid: "c1", at: at(9), kind: "message", from: "user", text: "En sak till" }, { id: "t1", at: at(10), kind: "turn", phase: "start", run: "r" }], [send]).rows.slice(0, 4)).toEqual(pressed.rows.slice(0, 4));
  });

  it("leaves it resolved for one the app could not send, or one for another thread", () => {
    expect(page(entries, [{ ...send, failed: "offline" }]).state).toBe("resolved");
    expect(page(entries, [{ ...send, task: "annan" }]).state).toBe("resolved");
  });
});

describe("the order of a page as things arrive in any order", () => {
  // Each step: what the record has, what the page sent that the record has not. Rows once drawn
  // keep their order to each other, and one work row at most is working.
  const at = (second: number) => `2026-12-04T10:00:${String(second).padStart(2, "0")}.000Z`;
  const id = (entry: RecordEntry, name: string) => ({ ...entry, id: name });
  const draw = (entries: RecordEntry[], sends: Parameters<typeof withPendingSends>[1] = []) =>
    withPendingSends(pageItems(entries, []), settledSends(sends, entries));
  const keepsOrder = (steps: PageItem[][]) => {
    for (let step = 1; step < steps.length; step += 1) {
      const before = steps[step - 1].map((item) => item.id);
      const after = steps[step].map((item) => item.id).filter((name) => before.includes(name));
      const kept = before.filter((name) => after.includes(name));
      expect(after, `step ${step}`).toEqual(kept);
      expect(steps[step].filter((item) => item.kind === "work" && item.working).length, `step ${step} working rows`).toBeLessThanOrEqual(1);
    }
  };

  it("keeps a turn's Working above a message written during it, and the message's row once its turn comes", () => {
    const m1 = id(e("message", { from: "user", text: "Bygg exporten", cid: "c1" }, at(0)), "m1");
    const t1 = id(e("turn", { run: "r1", phase: "start" }, at(1)), "t1");
    const p1 = id(e("post", { text: "Jag börjar." }, at(2)), "p1");
    const c2 = { id: "c2", text: "Och testerna?", at: at(3) };
    const m2 = id(e("message", { from: "user", text: "Och testerna?", cid: "c2" }, at(4)), "m2");
    const p2 = id(e("post", { text: "Exporten är klar." }, at(5)), "p2");
    const end1 = id(e("turn", { run: "r1", phase: "end", outcome: "ok" }, at(6)), "e1");
    const t2 = id(e("turn", { run: "r1", phase: "start" }, at(7)), "t2");
    const steps = [
      draw([], [{ id: "c1", text: "Bygg exporten", at: at(0) }]),
      draw([m1]),
      draw([m1, t1]),
      draw([m1, t1, p1]),
      draw([m1, t1, p1], [c2]),
      draw([m1, t1, p1, m2]),
      draw([m1, t1, p1, m2, p2]),
      draw([m1, t1, p1, m2, p2, end1]),
      draw([m1, t1, p1, m2, p2, end1, t2]),
    ];
    keepsOrder(steps);
    // The sent bubble is the recorded one, and each group's row keeps its id from first shown.
    expect(steps[0].map((item) => item.id)).toEqual(["c1", "g-c1-work"]);
    expect(steps.at(-1)!.map((item) => item.id)).toEqual(["c1", "p1", "p2", "g-c1-work-p2", "c2", "g-c2-work"]);
    expect(steps.at(-1)!.find((item) => item.id === "g-c2-work")).toMatchObject({ working: true });
  });

  it("adds a second message sent before any turn started on the first to the same group", () => {
    const m1 = id(e("message", { from: "user", text: "Skriv texten", cid: "c1" }, at(0)), "m1");
    const m2 = id(e("message", { from: "user", text: "Och formatet?", cid: "c2" }, at(1)), "m2");
    const t1 = id(e("turn", { run: "r1", phase: "start" }, at(2)), "t1");
    const steps = [
      draw([m1]),
      draw([m1], [{ id: "c2", text: "Och formatet?", at: at(1) }]),
      draw([m1, m2]),
      draw([m1, m2, t1]),
    ];
    keepsOrder(steps);
    expect(steps.at(-1)!.map((item) => item.id)).toEqual(["c1", "c2", "g-c1-work"]);
  });

  it("puts a steered message in the turn under way above its row, and an answer to the turn's question under the question, the turn going on under it", () => {
    const m1 = id(e("message", { from: "user", text: "Gör det", cid: "c1" }, at(0)), "m1");
    const t1 = id(e("turn", { run: "r1", phase: "start" }, at(1)), "t1");
    const steer = { id: "c3", text: "Hoppa över iOS", at: at(2), steer: true };
    const m3 = id(e("message", { from: "user", text: "Hoppa över iOS", cid: "c3", steer: true }, at(3)), "m3");
    const card = id(e("card", { card: "q1", ask: "question", text: "Vilken branch?" }, at(4)), "k1");
    const answer = id(e("answer", { card: "q1", text: "main", cid: "c4" }, at(5)), "a1");
    const steps = [
      draw([m1, t1]),
      draw([m1, t1], [steer]),
      draw([m1, t1, m3]),
      draw([m1, t1, m3, card]),
      draw([m1, t1, m3, card], [{ id: "c4", text: "main", at: at(5) }]),
      draw([m1, t1, m3, card, answer]),
    ];
    keepsOrder(steps);
    expect(steps[2].map((item) => item.id)).toEqual(["c1", "c3", "g-c1-work"]);
    expect(steps[3].map((item) => item.id)).toEqual(["c1", "c3", "g-c1-work", "k1"]);
    // Drawn, the question has the row's place, and nothing over the answer goes or comes.
    expect(steps.slice(3).map((items) => seenItems(items).map((item) => item.id))).toEqual([["c1", "c3", "k1"], ["c1", "c3", "k1", "c4"], ["c1", "c3", "k1", "c4", "g-c4-work"]]);
    expect(steps[4].map((item) => item.id)).toEqual(["c1", "c3", "g-c1-work", "k1", "c4"]);
    expect(steps.at(-1)!.map((item) => item.id)).toEqual(["c1", "c3", "g-c1-work", "k1", "c4", "g-c4-work"]);
    // The question stays as what the agent asked, whole; nothing is drawn over the answer.
    expect(steps.at(-1)![3]).toEqual({ kind: "card", id: "k1", at: at(4), card: "q1", ask: "question", text: "Vilken branch?", answered: true });
    expect(steps.at(-1)![4]).not.toHaveProperty("answers");
    // The block up to the question ended there; the turn works on under the answer, from it.
    expect(steps.at(-1)![2]).toMatchObject({ working: false, endedAt: at(5) });
    expect(steps.at(-1)![5]).toMatchObject({ working: true, run: "r1", from: at(5) });
    // What the turn posts next comes under the answer, and its end ends that row.
    const p1 = id(e("post", { text: "Kör på main." }, at(6)), "p1");
    const end = id(e("turn", { run: "r1", phase: "end", outcome: "ok" }, at(7)), "e1");
    const after = [draw([m1, t1, m3, card, answer, p1]), draw([m1, t1, m3, card, answer, p1, end])];
    keepsOrder([steps.at(-1)!, ...after]);
    expect(after[1].map((item) => item.id)).toEqual(["c1", "c3", "g-c1-work", "k1", "c4", "p1", "g-c4-work-p1"]);
    expect(after[1].some((item) => item.kind === "work" && item.working)).toBe(false);
  });

  it("says under a message whether it was steered into the turn or waits queued for its end", () => {
    const m1 = id(e("message", { from: "user", text: "Gör det", cid: "c1" }, at(0)), "m1");
    const t1 = id(e("turn", { run: "r1", phase: "start" }, at(1)), "t1");
    const marks = (items: PageItem[]) => items.flatMap((item) => (item.kind === "you" ? [`${item.id}:${item.mark?.kind ?? "-"}`] : []));
    const steer = { id: "c2", text: "Hoppa över iOS", at: at(2), steer: true };
    const queue = { id: "c3", text: "Sen testerna", at: at(3) };
    const m2 = id(e("message", { from: "user", text: "Hoppa över iOS", cid: "c2", steer: true }, at(4)), "m2");
    const m3 = id(e("message", { from: "user", text: "Sen testerna", cid: "c3" }, at(5)), "m3");
    // What the page sent: steering, and queued, until the record has them.
    expect(marks(draw([m1, t1], [steer, queue]))).toEqual(["c1:-", "c2:steering", "c3:queued"]);
    expect(marks(draw([m1, t1, m2, m3]))).toEqual(["c1:-", "c2:steered", "c3:queued"]);
    // The turn ends and the next takes the queued one up: it is no longer queued; steered stays said.
    const end1 = id(e("turn", { run: "r1", phase: "end", outcome: "ok" }, at(6)), "e1");
    const t2 = id(e("turn", { run: "r1", phase: "start" }, at(7)), "t2");
    expect(marks(draw([m1, t1, m2, m3, end1, t2]))).toEqual(["c1:-", "c2:steered", "c3:-"]);
    // A steer the agent could not take went as its next message: queued, not steered.
    expect(marks(draw([m1, t1, id(e("message", { from: "user", text: "Hoppa över iOS", cid: "c2" }, at(4)), "m2")]))).toEqual(["c1:-", "c2:queued"]);
    // Nothing runs: a message simply goes.
    expect(marks(draw([m1, t1, end1], [queue]))).toEqual(["c1:-", "c3:-"]);
  });

  it("keeps the Working row under a message steered into a turn that showed none (a wake's), so the page never sinks back", () => {
    const m1 = id(e("message", { from: "user", text: "Gör det", cid: "c1" }, at(0)), "m1");
    const p0 = id(e("post", { text: "Klart." }, at(1)), "p0");
    const t0 = id(e("turn", { run: "r1", phase: "start" }, at(0)), "t0");
    const e0 = id(e("turn", { run: "r1", phase: "end", outcome: "ok" }, at(1)), "e0");
    const woke = id({ ...e("turn", { run: "r1", phase: "start" }, at(2)), woke: true } as RecordEntry, "t1");
    const before = [m1, t0, p0, e0, woke];
    const steer = { id: "c2", text: "Borde bara åka upp", at: at(3), steer: true };
    const m2 = id(e("message", { from: "user", text: "Borde bara åka upp", cid: "c2", steer: true }, at(4)), "m2");
    const p1 = id(e("post", { text: "Jag tittar." }, at(5)), "p1");
    const quiet = id(e("turn", { run: "r1", phase: "end", outcome: "quiet" }, at(6)), "e1");
    const shown = (items: PageItem[]) => seenItems(items).map((item) => (item.kind === "you" ? `${item.id}:${item.mark?.kind ?? "-"}` : item.id));
    const steps = [draw([...before]), draw([...before], [steer]), draw([...before, m2]), draw([...before, m2, p1])];
    keepsOrder(steps);
    expect(shown(steps[0])).toEqual(["c1:-", "p0"]);
    expect(shown(steps[1])).toEqual(["c1:-", "p0", "c2:steering", "g-c2-work"]);
    expect(shown(steps[2])).toEqual(["c1:-", "p0", "c2:steered", "g-c2-work"]);
    expect(shown(steps[3])).toEqual(["c1:-", "p0", "c2:steered", "p1", "g-t1-work-p1"]);
    // It counts from the message, not from the wake the user never saw.
    expect(steps[2].at(-1)).toMatchObject({ kind: "work", run: "r1", from: at(4), working: true });
    // A second one goes over the same row; a quiet end leaves the message with no row.
    const m3 = id(e("message", { from: "user", text: "Och en sak till", cid: "c3", steer: true }, at(5)), "m3");
    expect(shown(draw([...before, m2, m3]))).toEqual(["c1:-", "p0", "c2:steered", "c3:steered", "g-c2-work"]);
    expect(shown(draw([...before, m2, quiet]))).toEqual(["c1:-", "p0", "c2:steered"]);
    // One queued behind it has no second Working row; another agent's message shows none at all.
    const queued = id(e("message", { from: "user", text: "Sen testerna", cid: "c4" }, at(5)), "m4");
    expect(shown(draw([...before, m2, queued]))).toEqual(["c1:-", "p0", "c2:steered", "g-c2-work", "c4:queued"]);
    const relay = id(e("message", { from: "coordinator", text: "Ta med testerna", steer: true }, at(4)), "m5");
    expect(seenItems(draw([...before, relay])).some((item) => item.kind === "work")).toBe(false);
  });

  it("gives an ended turn's posts how long it worked, and its last post the fold of its steps", () => {
    const m1 = id(e("message", { from: "user", text: "Gör det", cid: "c1" }, at(0)), "m1");
    const t1 = id(e("turn", { run: "r1", phase: "start" }, at(1)), "t1");
    const p1 = id(e("post", { text: "Först" }, at(20)), "p1");
    const p2 = id(e("post", { text: "Klart" }, at(50)), "p2");
    const end = id(e("turn", { run: "r1", phase: "end", outcome: "ok" }, at(55)), "e1");
    const items = pageItems([m1, t1, p1, p2, end], []);
    const worked = workedForPosts(items);
    expect(worked.get("p1")).toEqual({ text: "Worked 55s", turnAt: at(1), endedAt: at(55), last: false });
    expect(worked.get("p2")).toMatchObject({ last: true, turnAt: at(1) });
    // A turn under way gives none.
    expect(workedForPosts(pageItems([m1, t1, p1], [])).size).toBe(0);
    // A new project's start message, before any turn, is not the first turn's work.
    const start: RecordEntry = { id: "p0", at: new Date(Date.parse(m1.at) - 60_000).toISOString(), kind: "post", text: "Tell me what you want done" };
    expect([...workedForPosts(pageItems([start, m1, t1, p1, end], [])).keys()]).toEqual(["p1"]);
  });

  it("leaves the time a permission card waited on the user out of the time worked", () => {
    const entries = [
      e("message", { text: "Gör det" }, "2026-12-16T10:00:00.000Z"),
      e("turn", { run: "r1", phase: "start" }, "2026-12-16T10:00:00.000Z"),
      e("card", { card: "c1", ask: "permission", text: "May it: git push?", run: "r1", options: ["Yes", "No"] }, "2026-12-16T10:01:00.000Z"),
      e("card", { card: "c2", ask: "permission", text: "May it: ls?", run: "r1", options: ["Yes", "No"] }, "2026-12-16T10:30:00.000Z"),
      e("answer", { card: "c1" }, "2026-12-16T12:55:00.000Z"),
      e("answer", { card: "c2" }, "2026-12-16T12:56:00.000Z"),
    ];
    // While it goes on after the answers, and once it has ended: 1 minute before them, then 2.
    const going = pageItems(entries, [], Date.parse("2026-12-16T12:58:00.000Z")).find((item) => item.kind === "work") as Extract<PageItem, { kind: "work" }>;
    expect(workedMs(going, Date.parse("2026-12-16T12:58:00.000Z"))).toBe(3 * 60_000);
    const post = e("post", { text: "Klart" }, "2026-12-16T12:59:00.000Z");
    const ended = pageItems([...entries, post, e("turn", { run: "r1", phase: "end", outcome: "ok" }, "2026-12-16T12:59:00.000Z")], []);
    expect(workedForPosts(ended).get(post.id)?.text).toBe("Worked 4m");
  });

  it("puts the coordinator's message steered into the turn under way in that turn, and leaves no row waiting after it", () => {
    const m1 = id(e("message", { from: "coordinator", text: "Gör planen", via: "agents send" }, at(0)), "m1");
    const t1 = id(e("turn", { run: "r1", phase: "start" }, at(1)), "t1");
    const m2 = id(e("message", { from: "coordinator", text: "Ta med testerna", via: "agents send", steer: true }, at(2)), "m2");
    const p1 = id(e("post", { text: "Klart" }, at(3)), "p1");
    const end = id(e("turn", { run: "r1", phase: "end", outcome: "ok" }, at(4)), "e1");
    const steps = [draw([m1, t1]), draw([m1, t1, m2]), draw([m1, t1, m2, p1]), draw([m1, t1, m2, p1, end])];
    keepsOrder(steps);
    expect(steps[1].map((item) => item.id)).toEqual(["m1", "m2", "g-m1-work"]);
    expect(steps[1].find((item) => item.id === "g-m1-work")).toMatchObject({ working: true });
    expect(steps.at(-1)!.some((item) => item.kind === "work" && item.working)).toBe(false);
  });

  it("keeps a question answered after its turn where it was asked, and nothing above the answer moves", () => {
    const m1 = id(e("message", { from: "user", text: "Planera", cid: "c1" }, at(0)), "m1");
    const t1 = id(e("turn", { run: "r1", phase: "start" }, at(1)), "t1");
    const card = id(e("card", { card: "q1", ask: "question", text: "PUT hela?" }, at(2)), "k1");
    const end = id(e("turn", { run: "r1", phase: "end", outcome: "ok" }, at(3)), "e1");
    const answer = id(e("answer", { card: "q1", text: "Ja", cid: "c2" }, at(5)), "a1");
    const t2 = id(e("turn", { run: "r1", phase: "start" }, at(6)), "t2");
    const steps = [
      draw([m1, t1, card, end]),
      draw([m1, t1, card, end], [{ id: "c2", text: "Ja", at: at(5) }]),
      draw([m1, t1, card, end, answer]),
      draw([m1, t1, card, end, answer, t2]),
    ];
    keepsOrder(steps);
    expect(steps[0].map((item) => item.id)).toEqual(["c1", "g-c1-work", "k1"]);
    expect(steps.at(-1)!.map((item) => item.id)).toEqual(["c1", "g-c1-work", "k1", "c2", "g-c2-work"]);
  });

  it("gives a wake during a turn a group of its own that shows only once it posts", () => {
    const m1 = id(e("message", { from: "user", text: "Status?", cid: "c1" }, at(0)), "m1");
    const t1 = id(e("turn", { run: "r1", phase: "start" }, at(1)), "t1");
    const end1 = id(e("turn", { run: "r1", phase: "end", outcome: "ok" }, at(2)), "e1");
    const wake = id(e("turn", { run: "r1", phase: "start" }, at(3)), "w1");
    const post = id(e("post", { text: "Tråden är klar." }, at(4)), "p1");
    const steps = [draw([m1, t1]), draw([m1, t1, end1]), draw([m1, t1, end1, wake]), draw([m1, t1, end1, wake, post])];
    keepsOrder(steps);
    expect(steps[2].map((item) => item.id)).toEqual(["c1", "g-c1-work"]);
    expect(steps[3].map((item) => item.id)).toEqual(["c1", "g-c1-work", "p1", "g-w1-work-p1"]);
  });
});

describe("a compaction the user asked for", () => {
  it("is a quiet line, never a failure, and the page says it runs until it is done", () => {
    const start = e("turn", { run: "r1", phase: "start" }, "2026-12-04T10:00:00.000Z");
    const failed = pageItems([start, e("turn", { run: "r1", phase: "end", outcome: "compact-failed", why: "Conversation too short" }, "2026-12-04T10:00:05.000Z")]);
    expect(failed.map((item) => [item.kind, (item as { text?: string }).text])).toEqual([["event", "Could not compact: Conversation too short"]]);
    const done = pageItems([start, e("turn", { run: "r1", phase: "end", outcome: "compacted" }, "2026-12-04T10:00:05.000Z")]);
    expect(done.map((item) => item.kind)).toEqual(["event"]);
    const pressed = { kind: "compact" as const, at: "2026-12-04T10:00:00.000Z" };
    const now = Date.parse("2026-12-04T10:00:03.000Z");
    expect(contextActionLine(pressed, { entries: [start], runs: [] }, now)).toBe("Compacting…");
    expect(contextActionLine(pressed, { entries: [start, e("turn", { run: "r1", phase: "end", outcome: "compacted" }, "2026-12-04T10:00:05.000Z")], runs: [] }, now)).toBeUndefined();
    const fresh = { kind: "fresh" as const, at: "2026-12-04T10:00:00.000Z" };
    expect(contextActionLine(fresh, { entries: [], runs: [] }, now)).toBe("Starting fresh…");
    expect(contextActionLine(fresh, { entries: [], runs: [{ id: "r2", agent: "kiro", startedAt: "2026-12-04T10:00:02.000Z" }] }, now)).toBeUndefined();
    // Nothing was cut off: the old run rests and the new session waits for the next message.
    expect(contextActionLine(fresh, { entries: [], runs: [{ id: "r1", agent: "kiro", startedAt: "2026-12-04T09:00:00.000Z", endedAt: "2026-12-04T10:00:01.000Z" }] }, now)).toBeUndefined();
    expect(contextActionLine(fresh, { entries: [], runs: [{ id: "r1", agent: "kiro", startedAt: "2026-12-04T09:00:00.000Z", endedAt: "2026-12-04T09:30:00.000Z" }] }, now)).toBe("Starting fresh…");
    // Pressed on one that was resting already: it is only marked to start anew at the next message.
    expect(contextActionLine(fresh, { entries: [], runs: [{ id: "r1", agent: "kiro", startedAt: "2026-12-04T09:00:00.000Z", endedAt: "2026-12-04T09:30:00.000Z", freshNext: true }] }, now)).toBeUndefined();
  });
});

describe("a message nothing has begun on", () => {
  const sent = "2026-12-07T09:41:00.000Z";
  const later = (ms: number) => Date.parse(sent) + ms;
  it("says its agent has not begun, with why, in its Working row's place", () => {
    const entries = [
      e("message", { text: "Hej" }, sent),
      e("notice", { notice: "unbegun-r1", reason: "unbegun", run: "r1", text: "Kiro has not begun on the message since 09:41: it has not said that it is ready", since: sent }, "2026-12-07T09:41:20.000Z"),
    ];
    const items = pageItems(entries, [{ id: "r1", agent: "kiro-cli", start: "fresh", startedAt: sent }], later(25_000));
    expect(items.map((item) => item.kind)).toEqual(["you", "notice"]);
    expect(items[1]).toMatchObject({ reason: "unbegun", agent: "kiro-cli", run: "r1" });
  });

  it("says no agent runs for it once that has gone on for a while, and only then", () => {
    const entries = [e("message", { text: "Hej" }, sent)];
    expect(pageItems(entries, [], later(5_000)).map((item) => item.kind)).toEqual(["you", "work"]);
    const items = pageItems(entries, [], later(25_000));
    expect(items.map((item) => item.kind)).toEqual(["you", "notice"]);
    expect((items[1] as Extract<PageItem, { kind: "notice" }>).text).toMatch(/^No agent was started for your message at .+; writing again starts one$/);
    // The agent started for it ended before it began on it.
    const ended = pageItems(entries, [{ id: "r1", agent: "kiro-cli", start: "continued", startedAt: "2026-12-07T09:41:01.000Z", endedAt: "2026-12-07T09:41:10.000Z" }], later(25_000));
    expect((ended[1] as Extract<PageItem, { kind: "notice" }>).text).toMatch(/^Its agent ended at .+ before it began on your message; writing again starts it again$/);
    // One runs: it is starting, which its own notice says if it does not begin.
    expect(pageItems(entries, [{ id: "r1", agent: "kiro-cli", start: "fresh", startedAt: sent }], later(25_000)).map((item) => item.kind)).toEqual(["you", "work"]);
  });

  it("says nothing of a thread whose agent rests, nor of another agent's message", () => {
    const run = { id: "r1", agent: "kiro-cli", start: "fresh" as const, startedAt: sent, endedAt: "2026-12-07T09:40:00.000Z" };
    // Peter, 2026-12-08: an agent that rests is no news.
    const resting = [e("message", { text: "Hej" }, "2026-12-07T09:30:00.000Z"), e("turn", { run: "r1", phase: "start" }, "2026-12-07T09:30:01.000Z"), e("turn", { run: "r1", phase: "end", outcome: "ok" }, "2026-12-07T09:39:00.000Z")];
    expect(pageItems(resting, [run], later(600_000)).some((item) => item.kind === "notice")).toBe(false);
    // The coordinator's message nothing started on: no warning, and no Working row that never ends.
    const relayed = [e("message", { from: "coordinator", text: "FYI" }, sent)];
    expect(pageItems(relayed, [run], later(25_000)).map((item) => item.kind)).toEqual(["relay"]);
  });

  it("takes a message written while a turn ran into that turn when no turn starts after it", () => {
    const run = { id: "r1", agent: "claude", start: "fresh" as const, startedAt: sent, endedAt: "2026-12-07T10:00:00.000Z" };
    const entries = [
      e("message", { text: "Bygg det" }, "2026-12-07T09:30:00.000Z"),
      e("turn", { run: "r1", phase: "start" }, "2026-12-07T09:30:01.000Z"),
      e("message", { from: "coordinator", text: "Från en annan tråd: tänk på X" }, "2026-12-07T09:35:00.000Z"),
      e("post", { text: "Klart" }, "2026-12-07T09:50:00.000Z"),
      e("turn", { run: "r1", phase: "end", outcome: "ok" }, "2026-12-07T09:50:10.000Z"),
    ];
    // Until a while has passed it waits its turn, as any message does (an ACP agent starts one for it).
    expect(pageItems(entries, [run], Date.parse("2026-12-07T09:50:15.000Z")).filter((item) => item.kind === "work" && item.working)).toHaveLength(1);
    const items = pageItems(entries, [run], later(3_600_000));
    expect(items.some((item) => item.kind === "notice" || (item.kind === "work" && item.working))).toBe(false);
    // A turn that does start on it after takes it as before.
    const next = [...entries, e("turn", { run: "r1", phase: "start" }, "2026-12-07T09:50:11.000Z")];
    expect(pageItems(next, [{ ...run, endedAt: undefined }], later(3_600_000)).filter((item) => item.kind === "work" && item.working)).toHaveLength(1);
  });

  it("puts what is written after a taken message at the end, with no Working row from back then", () => {
    // Peter, 2026-12-08: the coordinator's message came mid-turn, a later turn posted, and his
    // own message an hour after went above that post under a Working row counting from the first.
    const entries = [
      e("message", { text: "Fixa loggen" }, "2026-12-08T13:30:00.000Z"),
      e("turn", { run: "r1", phase: "start" }, "2026-12-08T13:30:01.000Z"),
      e("message", { from: "coordinator", text: "Bekräftat" }, "2026-12-08T13:43:00.000Z"),
      e("turn", { run: "r1", phase: "end", outcome: "ok" }, "2026-12-08T13:44:00.000Z"),
      e("turn", { run: "r1", phase: "start", woke: true }, "2026-12-08T13:50:00.000Z"),
      e("post", { text: "CI är grön; säg till när du har mergat" }, "2026-12-08T13:52:00.000Z"),
      e("turn", { run: "r1", phase: "end", outcome: "ok" }, "2026-12-08T13:52:10.000Z"),
      e("message", { text: "den är mergad" }, "2026-12-08T15:08:00.000Z"),
      e("turn", { run: "r2", phase: "start" }, "2026-12-08T15:08:05.000Z"),
    ];
    const runs = [{ id: "r1", agent: "kiro-cli", startedAt: "2026-12-08T13:30:00.000Z", endedAt: "2026-12-08T14:30:00.000Z" }, { id: "r2", agent: "kiro-cli", startedAt: "2026-12-08T15:08:01.000Z" }];
    const items = pageItems(entries, runs, Date.parse("2026-12-08T15:09:00.000Z"));
    const kinds = items.map((item) => (item.kind === "you" ? `you:${item.text}` : item.kind === "post" ? "post" : item.kind === "work" ? `work:${item.working ? item.startedAt.slice(11, 16) : "done"}` : item.kind));
    expect(kinds.slice(kinds.indexOf("relay"))).toEqual(["relay", "post", "work:done", "you:den är mergad", "work:15:08"]);
  });

  it("says under its bubble that a send the record has not had for a while was not sent, with no Working row", () => {
    const sends = [{ id: "c-1", text: "Hej", at: sent }];
    expect(withPendingSends([], sends, later(5_000)).map((item) => item.kind)).toEqual(["you", "work"]);
    const items = withPendingSends([], sends, later(16_000));
    expect(items.map((item) => item.kind)).toEqual(["you"]);
    expect(items[0]).toMatchObject({ mark: { kind: "unsent" } });
  });

  it("keeps a send the app could not make, with its words, marked not sent", () => {
    const sends = [{ id: "c-1", text: "Hej", at: sent }, { id: "c-2", text: "Och du", at: sent }];
    const named = failedSends(sends, "the agents CLI is missing", "c-2");
    expect(named.map((send) => send.failed)).toEqual([undefined, "the agents CLI is missing"]);
    expect(failedSends(sends, "no CLI").every((send) => send.failed === "no CLI")).toBe(true);
    const items = withPendingSends([], named, later(1_000));
    expect(items.map((item) => (item.kind === "you" ? item.mark?.kind ?? "none" : item.kind))).toEqual(["none", "unsent", "work"]);
    expect(items[1]).toMatchObject({ mark: { kind: "unsent", why: "the agents CLI is missing" } });
  });
});

describe("a notice", () => {
  it("stands no more once a turn has begun after it, or its run has ended, though its end was never written", () => {
    const notice = e("notice", { notice: "unbegun-r0-1", reason: "unbegun", run: "r0", text: "Its agent has not begun on the message since 09:50" });
    const runs = [{ id: "r1", agent: "copilot", start: "fresh" as const, startedAt: "2026-12-07T10:06:35.000Z" }];
    expect(pageItems([e("message", { text: "Hej" }), notice], runs).some((item) => item.kind === "notice")).toBe(true);
    expect(pageItems([e("message", { text: "Hej" }), notice, e("turn", { run: "r1", phase: "start" }), e("turn", { run: "r1", phase: "end", outcome: "ok" })], runs).some((item) => item.kind === "notice")).toBe(false);
    expect(pageItems([e("message", { text: "Hej" }), notice], [{ id: "r0", agent: "copilot", start: "fresh" as const, startedAt: "2026-12-07T09:00:00.000Z", endedAt: "2026-12-07T10:00:00.000Z" }]).some((item) => item.kind === "notice")).toBe(false);
  });
});

describe("a long record's page in pages (cursor paging)", () => {
  const item = (id: string): PageItem => ({ kind: "post", id, at: "2026-12-09T00:00:00.000Z", text: id });
  it("fades in only what arrived after what it had, never older entries loaded above", () => {
    const seen = new Set(["p3", "p4"]);
    expect([...freshItems([item("p1"), item("p2"), item("p3"), item("p4"), item("p5")], seen)]).toEqual(["p5"]);
    expect([...freshItems([item("p3"), item("p4")], null)]).toEqual([]);
  });

  it("draws from the first row it drew until older ones may go in above", () => {
    const items = [item("p1"), item("p2"), item("p3")];
    expect(drawnItems(items, "p2").map((shown) => shown.id)).toEqual(["p2", "p3"]);
    expect(drawnItems(items, null)).toBe(items);
    expect(drawnItems(items, "gone")).toBe(items);
  });
});

describe("Compact when resting in the context menu", () => {
  it("offers the coordinator its own and the workers' default, a thread its own and a way back when it differs", () => {
    expect(restCompactRows(undefined, false)).toEqual([]);
    expect(restCompactRows({ on: true, from: "coordinator", workers: false }, false)).toEqual([
      { key: "self", label: "Compact when resting", checked: true },
      { key: "workers", label: "Workers compact when resting", checked: false },
    ]);
    expect(restCompactRows({ on: true, from: "workers", workers: true }, true)).toEqual([
      { key: "self", label: "Compact when resting", checked: true },
      { key: "follow", label: "Use workers' default (on)", checked: true },
    ]);
    expect(restCompactRows({ on: false, from: "thread", workers: true }, true)).toEqual([
      { key: "self", label: "Compact when resting", checked: false },
      { key: "follow", label: "Use workers' default (on)", checked: false },
    ]);
  });
});

describe("Delete From Here on the page", () => {
  const at = (minute: number) => `2026-12-11T10:${String(minute).padStart(2, "0")}:00.000Z`;
  const conversation = () => {
    const first = e("message", { id: "m-1", from: "user", text: "Bygg exporten" }, at(1));
    const wrong = e("message", { id: "m-2", from: "user", text: "Fel tråd", cid: "c-2" }, at(3));
    return [
      first,
      e("turn", { run: "r1", phase: "start" }, at(1)),
      e("post", { id: "p-1", run: "r1", text: "Klart." }, at(2)),
      e("turn", { run: "r1", phase: "end", outcome: "ok" }, at(2)),
      wrong,
      e("turn", { run: "r1", phase: "start" }, at(3)),
      e("post", { id: "p-2", run: "r1", text: "Jag byter färg." }, at(4)),
      e("turn", { run: "r1", phase: "end", outcome: "stopped" }, at(4)),
    ];
  };

  it("draws one quiet line in place of what it cut, with Undo until something comes after", () => {
    const entries = [...conversation(), e("deleted", { id: "d-1", from: "m-2", how: "fork", said: { messages: 1, relayed: 0, posts: 1 } }, at(5))];
    const items = pageItems(entries, []);
    expect(items.some((item) => item.kind === "post" && item.id === "p-2")).toBe(false);
    expect(items.some((item) => item.kind === "you" && item.text === "Fel tråd")).toBe(false);
    expect(items.at(-1)).toMatchObject({ kind: "deleted", id: "d-1", text: "Deleted your message and its answer", undo: true });
    // The first message keeps its record id for the menu.
    expect(items.find((item) => item.kind === "you")).toMatchObject({ entry: "m-1" });
    const later = pageItems([...entries, e("message", { from: "user", text: "Nästa" }, at(6))], []);
    expect(later.find((item) => item.kind === "deleted")).toMatchObject({ undo: false });
  });

  it("takes only a queued line away, and the turn that runs goes on with its Working row", () => {
    const entries = [
      e("message", { id: "m-1", from: "user", text: "Skriv en dikt" }, at(1)),
      e("turn", { run: "r1", phase: "start" }, at(1)),
      e("message", { id: "m-2", from: "user", text: "Och en till" }, at(2)),
      e("post", { id: "p-1", run: "r1", text: "En dikt." }, at(3)),
      e("deleted", { id: "d-1", from: "m-2", how: "none", only: ["m-2"], why: "it had not reached its agent", said: { messages: 1, relayed: 0, posts: 0 } }, at(4)),
      e("post", { id: "p-2", run: "r1", text: "Klar." }, at(5)),
    ];
    const items = pageItems(entries, []);
    expect(items.some((item) => item.kind === "you" && item.text === "Och en till")).toBe(false);
    expect(items.filter((item) => item.kind === "post").map((item) => item.id)).toEqual(["p-1", "p-2"]);
    expect(items.some((item) => item.kind === "work" && item.working)).toBe(true);
    expect(items.find((item) => item.kind === "deleted")).toMatchObject({ text: "Deleted your message", undo: false });
  });

  it("draws everything again once the cut is taken back", () => {
    const entries = [...conversation(), e("deleted", { id: "d-1", from: "m-2", how: "fork", said: { messages: 1, relayed: 0, posts: 1 } }, at(5)), e("restored", { deleted: "d-1" }, at(6))];
    const items = pageItems(entries, []);
    expect(items.some((item) => item.kind === "post" && item.id === "p-2")).toBe(true);
    // Its line goes with it.
    expect(items.find((item) => item.kind === "deleted")).toBeUndefined();
  });

  it("leaves no Working row when the cut message was steered into a turn that it stopped", () => {
    const entries = [
      e("message", { id: "m-1", from: "user", text: "Bygg" }, at(1)),
      e("turn", { run: "r1", phase: "start" }, at(1)),
      e("message", { id: "m-2", from: "user", text: "Fel", steer: true }, at(2)),
      e("turn", { run: "r1", phase: "end", outcome: "stopped" }, at(3)),
      e("deleted", { id: "d-1", from: "m-2", how: "fresh", why: "Copilot cannot forget one message in its session", said: { messages: 1, relayed: 0, posts: 0 } }, at(4)),
    ];
    const items = pageItems(entries, []);
    expect(items.some((item) => item.kind === "work" && item.working)).toBe(false);
    expect(items.at(-1)).toMatchObject({ kind: "deleted", text: "Deleted your message" });
    expect((items.at(-1) as { why?: string }).why).toContain("starts afresh");
  });
});

describe("Purge on the page", () => {
  const at = (minute: number) => `2026-12-11T14:${String(minute).padStart(2, "0")}:00.000Z`;
  it("leaves out the cut and its line, from memory and once the record no longer holds them", () => {
    const before = [
      e("message", { id: "m-1", from: "user", text: "Bygg" }, at(1)),
      e("post", { id: "p-1", text: "Klart" }, at(2)),
      e("message", { id: "m-2", from: "user", text: "Hemligt" }, at(3)),
      e("post", { id: "p-2", text: "Svar" }, at(4)),
    ];
    const cut = e("deleted", { id: "d-1", from: "m-2", how: "fork", said: { messages: 1, relayed: 0, posts: 1 } }, at(5));
    const purged = e("purged", { deleted: "d-1" }, at(6));
    const kinds = (items: PageItem[]) => items.filter((item) => item.kind !== "work").map((item) => item.kind);
    // The page held the entries before the purge.
    const held = pageItems([...before, cut, purged], []);
    expect(kinds(held)).toEqual(["you", "post"]);
    // Read again from the record file, which no longer has them: nothing before the line goes.
    const read = pageItems([...before.slice(0, 2), cut, purged], []);
    expect(kinds(read)).toEqual(["you", "post"]);
  });
});

describe("the page and the listing read work under way alike", () => {
  // Peter, 2026-12-17: rows in Threads and the page's title spun while the page showed nothing
  // working and the agent was done. Both now read record-work.ts; these are the cases that parted.
  const t = (seconds: number) => new Date(Date.parse("2026-12-17T10:00:00.000Z") + seconds * 1000).toISOString();
  const now = Date.parse(t(600));
  const cases: Array<{ name: string; entries: RecordEntry[]; runs: Array<{ id: string; agent: string; start: "fresh"; startedAt: string; endedAt?: string }>; working: boolean }> = [
    { name: "steered into its turn", working: false, runs: [{ id: "r1", agent: "claude", start: "fresh", startedAt: t(0) }],
      entries: [e("message", { text: "Bygg" }, t(0)), e("turn", { run: "r1", phase: "start" }, t(1)), e("message", { text: "och testa", steer: true } as Partial<RecordEntry>, t(5)), e("turn", { run: "r1", phase: "end", outcome: "ok" }, t(30))] },
    { name: "taken into the turn it was written in", working: false, runs: [{ id: "r1", agent: "claude", start: "fresh", startedAt: t(0) }],
      entries: [e("message", { text: "Bygg" }, t(0)), e("turn", { run: "r1", phase: "start" }, t(1)), e("message", { text: "och testa" }, t(5)), e("turn", { run: "r1", phase: "end", outcome: "ok" }, t(30))] },
    { name: "its subagent ended in its turn", working: false, runs: [{ id: "r1", agent: "claude", start: "fresh", startedAt: t(0), endedAt: t(40) }],
      entries: [e("message", { text: "Bygg" }, t(0)), e("turn", { run: "r1", phase: "start" }, t(1))] },
    { name: "a turn under way", working: true, runs: [{ id: "r1", agent: "claude", start: "fresh", startedAt: t(0) }],
      entries: [e("message", { text: "Bygg" }, t(0)), e("turn", { run: "r1", phase: "start" }, t(1))] },
    { name: "a message waiting for its subagent", working: true, runs: [{ id: "r1", agent: "claude", start: "fresh", startedAt: t(0) }],
      entries: [e("message", { text: "Bygg" }, t(0)), e("turn", { run: "r1", phase: "start" }, t(1)), e("turn", { run: "r1", phase: "end", outcome: "ok" }, t(30)), e("message", { text: "Mer" }, t(590))] },
    { name: "a message no subagent runs for", working: false, runs: [{ id: "r1", agent: "claude", start: "fresh", startedAt: t(0), endedAt: t(31) }],
      entries: [e("message", { text: "Bygg" }, t(0)), e("turn", { run: "r1", phase: "start" }, t(1)), e("turn", { run: "r1", phase: "end", outcome: "ok" }, t(30)), e("message", { text: "Mer" }, t(60))] },
  ];
  it("a message that waits for a computer that is not connected is no work, on both; a turn it left under way is", () => {
    const [turn, message] = [cases[3], cases[4]];
    const at = (entries: RecordEntry[], runs: RecordRun[], away: boolean) => [
      pageItems(entries, runs, now, undefined, away).some((item) => item.kind === "work" && item.working),
      workUnderWay(entries, runs, now, away).working,
    ];
    expect(at(message.entries, message.runs, false)).toEqual([true, true]);
    expect(at(message.entries, message.runs, true)).toEqual([false, false]);
    expect(at(turn.entries, turn.runs, true)).toEqual([true, true]);
    // The same from the press on, before the record has it.
    const sent = [{ id: "c-9", text: "Mer", at: t(595) }];
    const works = (away: boolean) => withPendingSends(pageItems(turn.entries.slice(0, 0), [], now, undefined, away), sent, now, [], undefined, away).some((item) => item.kind === "work");
    expect([works(false), works(true)]).toEqual([true, false]);
  });
  for (const { name, entries, runs, working: expected } of cases) {
    it(`${name}: ${expected ? "working" : "not working"} on both`, () => {
      const page = pageItems(entries, runs, now).some((item) => item.kind === "work" && item.working);
      expect(page).toBe(expected);
      expect(workUnderWay(entries, runs, now).working).toBe(expected);
    });
  }
});

describe("the screener of a coordinator's notes", () => {
  it("lists the default by the agent it is, then each agent that screens by its profile's title", () => {
    const notes = { mode: "screen" as const, agent: "kiro", agents: ["claude", "kiro"], fallback: "kiro" };
    expect(screenerOptions(notes, [{ title: "Kiro", command: "kiro-cli" }, { title: "Claude Code", command: "claude" }])).toEqual([
      { value: "default", name: "Default (Kiro)" },
      { value: "claude", name: "Claude Code" },
      { value: "kiro", name: "Kiro" },
    ]);
    expect(screenerOptions({ ...notes, agent: "claude", chosen: "claude", fallback: "claude" }, undefined)[0]).toEqual({ value: "default", name: "Default (Claude)" });
  });
});

describe("a press that shows at once", () => {
  const at = "2026-12-22T10:00:00.000Z";
  const setting = { agent: "claude", name: "Claude", model: "sonnet", takes: { model: true, effort: true }, approvals: { value: "ask", levels: [{ value: "ask", name: "Ask" }, { value: "all", name: "Allow all" }] } };
  const settings = { ...setting, from: "coordinator" as const, workers: { ...setting, follows: true }, choices: {} };
  const page = (entries: RecordEntry[], more: Partial<RecordPageData> = {}): RecordPageData => ({ project: "Docs", entries, runs: [], state: "needs-you", settings, ...more } as RecordPageData);
  const pressed = (body: Record<string, unknown>, when = at): PendingAct => ({ id: "c-1", at: when, body });
  const permission = e("card", { card: "p1", ask: "permission", text: "May it: post?", options: ["Yes", "No"] });

  it("is a card's answer, Resolve, Reopen or a setting, not a message", () => {
    expect(shownAtOnce({ action: "send", text: "Yes", card: "p1" })).toBe(true);
    expect(shownAtOnce({ action: "resolve", task: "t" })).toBe(true);
    expect(shownAtOnce({ action: "settings", target: "coordinator", model: "opus" })).toBe(true);
    expect(shownAtOnce({ action: "send", text: "hej" })).toBe(false);
    expect(shownAtOnce({ action: "stop" })).toBe(false);
  });

  it("answers a permission card at once, and leaves once the record has the answer", () => {
    const yes = pressed({ action: "send", text: "Yes", card: "p1" });
    const shown = withPendingActs(page([permission]), [yes]);
    expect(pageItems(shown.entries)).toEqual([expect.objectContaining({ kind: "event", text: "Allowed post" })]);
    expect(settledActs([yes], page([permission]), Date.parse(at) + 100)).toEqual([yes]);
    expect(settledActs([yes], page([permission, e("answer", { card: "p1", choice: "Yes" })]), Date.parse(at) + 100)).toEqual([]);
  });

  it("answers a question card with its option, under the question", () => {
    const question = e("card", { card: "q1", ask: "question", text: "Keep the spaces?", options: ["Ja", "Nej"] });
    const shown = withPendingActs(page([question]), [pressed({ action: "send", text: "Ja", card: "q1" })]);
    expect(shown.entries.at(-1)).toMatchObject({ kind: "answer", card: "q1", text: "Ja", cid: "c-1" });
    expect(pageItems(shown.entries)[0]).toMatchObject({ kind: "card", answered: true });
  });

  it("resolves and reopens a thread at once, on its own page only", () => {
    const thread = page([], { task: "fix", state: "idle" });
    expect(withPendingActs(thread, [pressed({ action: "resolve", task: "fix" })]).state).toBe("resolved");
    expect(withPendingActs(thread, [pressed({ action: "resolve", task: "other" })]).state).toBe("idle");
    expect(withPendingActs({ ...thread, state: "resolved" }, [pressed({ action: "reopen", task: "fix" })]).state).toBe("idle");
    expect(settledActs([pressed({ action: "resolve", task: "fix" })], { ...thread, state: "resolved" }, Date.parse(at))).toEqual([]);
  });

  it("shows a chosen model, effort, approvals and agent at once, until the record says the same", () => {
    const model = pressed({ action: "settings", target: "coordinator", model: "opus", approvals: "all" });
    const shown = withPendingActs(page([]), [model]).settings!;
    expect(shown).toMatchObject({ model: "opus", approvals: { value: "all" } });
    expect(withPendingActs(page([]), [pressed({ action: "settings", target: "coordinator", model: "default" })]).settings!.model).toBeUndefined();
    expect(withPendingActs(page([]), [pressed({ action: "settings", target: "workers", agent: "codex" })]).settings!.workers.agent).toBe("codex");
    // Two profiles of one agent are two choices.
    expect(withPendingActs(page([]), [pressed({ action: "settings", target: "coordinator", agent: "claude --effort high" })]).settings!.agent).toBe("claude --effort high");
    expect(settledActs([model], page([]), Date.parse(at))).toEqual([model]);
    const saved = page([], { settings: { ...settings, model: "opus", approvals: { ...setting.approvals, value: "all" } } });
    expect(settledActs([model], saved, Date.parse(at))).toEqual([]);
  });

  it("shows that the workers or a thread no longer follow once anything of their own is chosen", () => {
    expect(withPendingActs(page([]), [pressed({ action: "settings", target: "workers", agent: "codex" })]).settings!.workers).toMatchObject({ agent: "codex", follows: false });
    const thread = page([], { task: "fix", settings: { ...settings, from: "workers", follows: true } });
    expect(withPendingActs(thread, [pressed({ action: "settings", target: "thread", task: "fix", model: "opus" })]).settings).toMatchObject({ model: "opus", follows: false });
    // Its own choice of the same agent is a change too, until the record says so.
    const same = pressed({ action: "settings", target: "thread", task: "fix", agent: "claude" });
    expect(settledActs([same], thread, Date.parse(at))).toEqual([same]);
    expect(settledActs([pressed({ action: "settings", target: "thread", task: "fix", follow: true })], thread, Date.parse(at))).toEqual([]);
  });

  it("shows the last press on a control, also when it goes back to what the record still says", () => {
    const now = Date.parse(at);
    const level = (id: string, approvals: string): PendingAct => ({ id, at, body: { action: "settings", target: "coordinator", approvals } });
    const record = (value: string) => page([], { settings: { ...settings, approvals: { ...setting.approvals, value } } });
    const shown = (acts: PendingAct[], value: string) => withPendingActs(record(value), acts).settings!.approvals!.value;
    const acts = withPress(withPress([], level("c-1", "all")), level("c-2", "ask"));
    expect(acts.map((pending) => pending.id)).toEqual(["c-2"]);
    // The record is from before both, then says the first on its way to the last.
    expect(shown(settledActs(acts, record("ask"), now + 100), "ask")).toBe("ask");
    expect(shown(settledActs(acts, record("all"), now + 400), "all")).toBe("ask");
    expect(pressesDue(acts, now + 400)).toBe(now + PENDING_OVER_MS);
    expect(settledActs(acts, record("ask"), now + PENDING_OVER_MS)).toEqual([]);
    // Another control's press is its own.
    expect(withPress(acts, { id: "c-3", at, body: { action: "settings", target: "coordinator", model: "opus" } })).toHaveLength(2);
    const resolve = (id: string, action: string): PendingAct => ({ id, at, body: { action, task: "fix" } });
    expect(withPress(withPress([], resolve("c-4", "resolve")), resolve("c-5", "reopen")).map((pending) => pending.id)).toEqual(["c-5"]);
  });

  it("takes each rule that is taken back out of the list at once", () => {
    const allowed = ["a", "b", "c"].map((id) => ({ id, title: id }));
    const record = page([], { settings: { ...settings, allowed } });
    const forget = (id: string): PendingAct => ({ id: `p-${id}`, at, body: { action: "settings", target: "coordinator", forget: id } });
    const acts = withPress(withPress([], forget("a")), forget("c"));
    expect(withPendingActs(record, acts).settings!.allowed).toEqual([{ id: "b", title: "b" }]);
    // The record has the first: only the other waits.
    expect(settledActs(acts, page([], { settings: { ...settings, allowed: allowed.slice(1) } }), Date.parse(at) + 100).map(({ id }) => id)).toEqual(["p-c"]);
  });

  it("goes back when it has waited too long for the record", () => {
    const yes = pressed({ action: "send", text: "Yes", card: "p1" });
    expect(settledActs([yes], page([permission]), Date.parse(at) + PENDING_ACT_MS)).toEqual([]);
  });

  it("goes back with the app's notice when the app could not do it", () => {
    usePendingActs.setState({ acts: [pressed({ action: "send", text: "Yes", card: "p1" })] });
    usePendingSends.setState({ sends: [{ id: "c-2", text: "hej", at }] });
    takeRecordNotice("Not sent: the CLI said no", "c-1");
    expect(usePendingActs.getState().acts).toEqual([]);
    expect(useRecordNotice.getState().text).toBe("Not sent: the CLI said no");
    // A message written meanwhile is not marked by it.
    expect(usePendingSends.getState().sends[0].failed).toBeUndefined();
  });
});

describe("the line where a new session goes on (Peter, 2026-12-21)", () => {
  const T = (minute: number, second = 0) => `2026-12-22T10:${String(minute).padStart(2, "0")}:${String(second).padStart(2, "0")}.000Z`;
  const clock = (at: string) => new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const claude: RecordRun = { id: "r1", agent: "claude", start: "fresh", session: "s1", startedAt: T(0), endedAt: T(5) };
  const turn = (run: string, minute: number, extra: Partial<Entry<"turn">> = {}) => [
    e("turn", { run, phase: "start", ...extra }, T(minute, 2)), e("post", { run, text: "Svar" }, T(minute, 10)), e("turn", { run, phase: "end", outcome: "ok" }, T(minute, 11))];
  const asked = (id: string, minute: number) => e("message", { from: "user", text: "Fråga", cid: id }, T(minute));
  const lines = (items: PageItem[]) => items.flatMap((item) => (item.kind === "event" ? [item.text] : []));
  const first = [asked("c1", 1), ...turn("r1", 1)];

  it("says which agent took over, over the message it took", () => {
    const runs: RecordRun[] = [{ id: "r2", agent: "codex", start: "fresh", session: "s2", startedAt: T(7) }, claude];
    const items = pageItems([...first, asked("c2", 7), ...turn("r2", 7)], runs);
    expect(items.map((item) => item.kind)).toEqual(["you", "post", "work", "event", "you", "post", "work"]);
    expect(lines(items)).toEqual([`Codex took over from Claude at ${clock(T(7))}`]);
  });

  it("says a session started afresh, and nothing when the agent goes on in its last session", () => {
    const later: RecordRun = { id: "r2", agent: "claude", session: "s2", startedAt: T(7) };
    const entries = [...first, asked("c2", 7), ...turn("r2", 7)];
    expect(lines(pageItems(entries, [{ ...later, start: "fresh" }, { ...claude, freshNext: true }]))).toEqual([`New Claude session at ${clock(T(7))}, started afresh`]);
    expect(lines(pageItems(entries, [{ ...later, start: "fresh" }, { ...claude, why: "the user started it afresh" }]))).toEqual([`New Claude session at ${clock(T(7))}, started afresh`]);
    // Its session was gone from disk: a new one all the same, not one the user asked for.
    expect(lines(pageItems(entries, [{ ...later, start: "fresh" }, claude]))).toEqual([`New Claude session at ${clock(T(7))}`]);
    expect(lines(pageItems(entries, [{ ...later, start: "continued", session: "s1" }, claude]))).toEqual([]);
  });

  it("comes under the failure when a new session takes up the message the last one failed on", () => {
    const failed: RecordRun = { id: "r1", agent: "claude", start: "fresh", session: "s1", startedAt: T(1), endedAt: T(3), why: "the user started it afresh" };
    const entries = [...first, asked("c2", 2), e("turn", { run: "r1", phase: "start" }, T(2, 1)), e("turn", { run: "r1", phase: "end", outcome: "failed", why: "limit" }, T(2, 5)), ...turn("r2", 3), asked("c3", 4), ...turn("r2", 4)];
    const items = pageItems(entries, [{ id: "r2", agent: "claude", start: "fresh", session: "s2", startedAt: T(3) }, failed]);
    expect(items.map((item) => item.kind)).toEqual(["you", "post", "work", "you", "failure", "event", "post", "work", "you", "post", "work"]);
    expect(lines(items)).toEqual([`New Claude session at ${clock(T(3, 2))}, started afresh`]);
    // The same session tried again: no line.
    expect(lines(pageItems(entries, [{ id: "r2", agent: "claude", start: "continued", session: "s1", startedAt: T(3) }, { ...failed, why: "the user wrote" }]))).toEqual([]);
  });

  it("waits, for a session a wake began, until that session shows something", () => {
    const runs: RecordRun[] = [{ id: "r3", agent: "claude", start: "continued", session: "s2", startedAt: T(9) }, { id: "r2", agent: "claude", start: "fresh", session: "s2", startedAt: T(7), endedAt: T(8) }, { ...claude, freshNext: true }];
    const quiet = [e("turn", { run: "r2", phase: "start", woke: true }, T(7)), e("turn", { run: "r2", phase: "end", outcome: "quiet" }, T(7, 5))];
    expect(lines(pageItems([...first, ...quiet], runs))).toEqual([]);
    expect(lines(pageItems([...first, ...quiet, asked("c2", 9), ...turn("r3", 9)], runs))).toEqual([`New Claude session at ${clock(T(9))}, started afresh`]);
  });

  it("does not count a run whose start failed as a session", () => {
    const failed: RecordRun = { id: "r2", agent: "claude", start: "fresh", startedAt: T(6), endedAt: T(6, 1) };
    expect(sessionLine([{ id: "r3", agent: "claude", start: "continued", session: "s1", startedAt: T(7) }, failed, claude], "r1", "r3", T(7))).toBeUndefined();
  });

  it("comes with the message and stays the same row until its turn has ended", () => {
    const resting: RecordRun[] = [{ ...claude, freshNext: true }];
    const settings = { agent: "claude" };
    const now = Date.parse(T(7, 1));
    const started: RecordRun[] = [{ id: "r2", agent: "claude", start: "fresh", session: "s2", startedAt: T(7) }, ...resting];
    const send = { id: "c2", at: T(7), text: "Fråga" } as Parameters<typeof withPendingSends>[1][number];
    const rows = (items: PageItem[]) => items.slice(3).map((item) => (item.kind === "event" ? `${item.id}: ${item.text}` : item.id));
    const line = `g-c2-session: New Claude session at ${clock(T(7))}, started afresh`;
    // Sent, not yet in the record; in the record; its agent started; its turn begun.
    expect(rows(withPendingSends(pageItems(first, resting, now, settings), [send], now, resting, settings))).toEqual([line, "c2", "g-c2-work"]);
    expect(rows(pageItems([...first, asked("c2", 7)], resting, now, settings))).toEqual([line, "c2", "g-c2-work"]);
    expect(rows(pageItems([...first, asked("c2", 7)], started, now, settings))).toEqual([line, "c2", "g-c2-work"]);
    expect(rows(pageItems([...first, asked("c2", 7), turn("r2", 7)[0]], started, now, settings))).toEqual([line, "c2", "g-c2-work"]);
    // A second message waits with the first: no line of its own.
    const both = withPendingSends(pageItems([...first, asked("c2", 7)], resting, now, settings), [{ ...send, id: "c3" }], now, resting, settings);
    expect(lines(both)).toHaveLength(1);
  });

  it("comes with a message queued while the agent before ends its turn", () => {
    const running: RecordRun[] = [{ ...claude, endedAt: undefined }];
    const now = Date.parse(T(1, 30));
    const items = pageItems([asked("c1", 1), turn("r1", 1)[0], asked("c2", 1)], running, now, { agent: "codex" });
    expect(items.map((item) => item.kind)).toEqual(["you", "work", "event", "you"]);
    expect(lines(items)).toEqual(["Codex takes over from Claude"]);
    // Handed over: the same row, now in the past, from when the turn before ended.
    const after: RecordRun[] = [{ id: "r2", agent: "codex", start: "fresh", startedAt: T(4) }, { ...claude, endedAt: T(4) }];
    const taken = pageItems([asked("c1", 1), turn("r1", 1)[0], asked("c2", 1), e("turn", { run: "r1", phase: "end", outcome: "ok" }, T(4)), e("turn", { run: "r2", phase: "start" }, T(4, 5))], after, now, { agent: "codex" });
    expect(taken.map((item) => ("id" in item ? item.id : ""))).toEqual(items.map((item) => item.id).concat("g-c2-work"));
    expect(lines(taken)).toEqual([`Codex took over from Claude at ${clock(T(4))}`]);
    // Its own agent goes on: nothing to say, nor on a page's first message.
    expect(lines(pageItems([asked("c1", 1), turn("r1", 1)[0], asked("c2", 1)], running, now, { agent: "claude --model opus" }))).toEqual([]);
    expect(lines(pageItems([asked("c1", 1)], [], now, { agent: "codex" }))).toEqual([]);
  });
});

describe("the lines between a page's messages", () => {
  const local = (day: number, hour: number, minute = 0) => new Date(2026, 11, day, hour, minute).toISOString();
  const post = (id: string, at: string): PageItem => ({ kind: "post", id, at, text: id });
  const you = (id: string, at: string): PageItem => ({ kind: "you", id, at, text: id });
  const relay = (id: string, at: string): PageItem => ({ kind: "relay", id, at, who: "Worker", text: id });
  const lines = (items: PageItem[], newID?: string) => withLines(items, newID).flatMap((item) => (item.kind === "line" ? [`${item.over}: ${item.day ? "day" : ""}${item.isNew ? "new" : ""}`] : []));

  it("stands over the first message of each day, and where New is the same place they are one", () => {
    const items = [you("a", local(30, 23, 50)), post("b", local(30, 23, 59)), post("c", local(31, 0, 1)), post("d", local(31, 9))];
    expect(lines(items)).toEqual(["a: day", "c: day"]);
    expect(lines(items, "c")).toEqual(["a: day", "c: daynew"]);
    expect(lines(items, "d")).toEqual(["a: day", "c: day", "d: new"]);
    expect(lines([], "d")).toEqual([]);
    // One written by a computer whose clock is behind begins no day again.
    expect(lines([post("a", local(31, 0, 1)), post("b", local(30, 23, 59)), post("c", local(31, 0, 2))])).toEqual(["a: day"]);
  });

  it("names a day as one says it", () => {
    const now = new Date(2026, 11, 31, 14).getTime();
    const text = (date: Date, isNew?: true) => lineText({ day: date.toISOString(), isNew }, now);
    expect(text(new Date(2026, 11, 31, 0, 0))).toMatch(/^Today /);
    expect(text(new Date(2026, 11, 30, 23, 59))).toMatch(/^Yesterday /);
    expect(text(new Date(2026, 11, 25, 9, 10))).toMatch(new RegExp(`^${new Date(2026, 11, 25).toLocaleDateString([], { weekday: "long" })} `));
    expect(text(new Date(2026, 11, 24, 9, 10))).toMatch(/24/);
    expect(text(new Date(2026, 11, 24, 9, 10))).not.toMatch(/2026/);
    expect(text(new Date(2025, 11, 31, 9, 10))).toMatch(/2025/);
    expect(text(new Date(2026, 11, 31, 9), true)).toMatch(/^Today .* · New$/);
    expect(lineText({ isNew: true }, now)).toBe("New");
  });

  it("is new after what was seen and after the user's own last message, and only for what speaks to them", () => {
    const items = [post("a", local(31, 8)), relay("b", local(31, 9)), post("c", local(31, 10)), you("d", local(31, 11)), post("e", local(31, 12))];
    const seen = (entry: string, hour: number) => ({ entry, at: local(31, hour) });
    expect(firstNew(items, null)).toBeUndefined();
    expect(firstNew(items.slice(0, 3), seen("a", 8))).toBe("c");
    expect(firstNew(items.slice(0, 2), seen("a", 8))).toBeUndefined();
    expect(firstNew(items, seen("a", 8))).toBe("e");
    expect(firstNew(items, seen("e", 12))).toBeUndefined();
  });

  it("holds New while the user is there, and moves it while they are away", () => {
    const items = [post("a", local(31, 8)), post("b", local(31, 9)), post("c", local(31, 10))];
    const mark = (entry: string, hour: number) => ({ entry, at: local(31, hour) });
    const at = (was: string | null | undefined, count: number, given: object) => newLineAt(was, { items: items.slice(0, count), seen: undefined, front: true, ...given });
    // Until the record says how far, nothing is settled; then it is, once.
    expect(at(null, 2, {})).toBeNull();
    expect(at(null, 2, { seen: mark("a", 8) })).toBe("b");
    expect(at("b", 3, { seen: mark("c", 10), mine: mark("c", 10) })).toBe("b");
    expect(at(undefined, 3, { seen: mark("b", 9) })).toBeUndefined();
    // Away: it stays where it was read, also before the record has this page's mark, goes to what
    // comes, and goes when it was read on another device.
    expect(at("b", 2, { front: false, seen: mark("a", 8), mine: mark("b", 9) })).toBe("b");
    expect(at("b", 3, { front: false, seen: mark("b", 9), mine: mark("b", 9) })).toBe("c");
    expect(at("c", 3, { front: false, seen: mark("c", 10), mine: mark("b", 9) })).toBeUndefined();
    // A record opened for the first time has none, and what comes while the user is away is new.
    expect(at(null, 2, { seen: null })).toBeUndefined();
    expect(at(undefined, 3, { front: false, seen: null, mine: mark("b", 9) })).toBe("c");
  });
});

describe("a reaction under a post", () => {
  it("is the last one given, shows from the press, and goes as it is taken back", () => {
    const post = e("post", { text: "Should I add it?" });
    const data = { project: "Shop", program: "/p", entries: [post], runs: [], state: "idle" } as RecordPageData;
    const shown = (entries: RecordEntry[]) => pageItems(entries).flatMap((item) => (item.kind === "post" ? [item.reaction] : []));
    expect(shown([post])).toEqual([undefined]);
    expect(shown([post, e("reaction", { post: post.id, emoji: "👍" }), e("reaction", { post: post.id, emoji: "❤️" })])).toEqual(["❤️"]);
    const now = Date.parse("2026-12-02T10:00:05.000Z");
    const press = (body: Record<string, unknown>, id = "s1"): PendingAct => ({ id, at: new Date(now).toISOString(), body: { action: "react", post: post.id, ...body } });
    const given = withPendingActs(data, [press({ emoji: "👍" })]);
    expect(shown(given.entries)).toEqual(["👍"]);
    expect(shown(withPendingActs(given, [press({}, "s2")]).entries)).toEqual([undefined]);
    // It stands until the record has it, and the last press on a post is the one that counts.
    expect(settledActs([press({ emoji: "👍" })], data, now)).toHaveLength(1);
    expect(settledActs([press({ emoji: "👍" })], { ...data, entries: [post, e("reaction", { post: post.id, emoji: "👍", cid: "s1" })] }, now)).toEqual([]);
    expect(withPress([press({ emoji: "👍" })], press({}, "s2"))).toMatchObject([{ id: "s2", over: true }]);
  });
});
