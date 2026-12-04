import { describe, expect, it } from "vitest";
import { pageUsage } from "./record-page";
import { agentKey, shortAsk, agentOptions, agentTitle, agentValue, choiceName, briefGoal, failureText, noticeText, pageItems, reportWord, runAt, settledSends, subagentLine, settingChoices, subagentsLabel, subagentSessions, switchLine, contextWarning, takeTranscript, working, type RecordEntry } from "./record-page";

const e = (kind: RecordEntry["kind"], fields: Partial<RecordEntry> = {}, at = "2026-12-02T10:00:00.000Z"): RecordEntry => ({ id: `${kind}-${Math.random().toString(36).slice(2, 7)}`, at, kind, ...fields });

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
    expect(items.map((item) => item.kind)).toEqual(["you", "work", "post"]);
    expect(items[1]).toMatchObject({ working: false, endedAt: "2026-12-02T10:03:01.000Z" });
    expect(items[2]).toMatchObject({ text: "Rätt.", edited: expect.any(String) });
  });

  it("shows the one open card, and the answer as the user's words", () => {
    const entries = [
      e("card", { card: "q1", ask: "question", text: "Postgres?" }),
      e("answer", { card: "q1", text: "Ja" }),
      e("card", { card: "q2", ask: "question", text: "Och index?" }),
    ];
    const items = pageItems(entries);
    expect(items.map((item) => item.kind)).toEqual(["you", "card"]);
    expect(items[0]).toMatchObject({ text: "Ja", answers: "Postgres?" });
    expect(items[1]).toMatchObject({ card: "q2" });
  });

  it("says a failure in place until anything new happens", () => {
    const entries = [
      e("turn", { run: "r1", phase: "start" }, "2026-12-02T10:00:00.000Z"),
      e("turn", { run: "r1", phase: "end", outcome: "interrupted", why: "Claude ended" }, "2026-12-02T10:04:00.000Z"),
    ];
    const items = pageItems(entries, [{ id: "r1", agent: "claude", startedAt: "2026-12-02T10:00:00.000Z" }]);
    const failure = items.at(-1);
    expect(failure).toMatchObject({ kind: "failure", outcome: "interrupted", agent: "claude" });
    expect(failureText(failure as never)).toBe("Stopped unexpectedly after 4m (Claude ended)");
    expect(pageItems([...entries, e("message", { text: "Fortsätt" })]).some((item) => item.kind === "failure")).toBe(false);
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

describe("an agent's words", () => {
  it("fold to one row, never the user's bubble", () => {
    const items = pageItems([e("message", { from: "agent", who: "claude", text: "Bygg en butik" })]);
    expect(items[0]).toEqual(expect.objectContaining({ kind: "relay", who: "claude", text: "Bygg en butik" }));
    expect(pageItems([e("message", { from: "coordinator", who: "coordinator-1", text: "Ta PR:en" })])[0]).toEqual(expect.objectContaining({ kind: "relay", who: "Coordinator", text: "Ta PR:en" }));
    // And the work it starts shows at once.
    expect(items[1]).toMatchObject({ kind: "work", working: true });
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
  it("lists an agent once when the project names it otherwise than its profile", () => {
    const profiles = [{ title: "Claude", command: "claude" }, { title: "Kiro", command: "kiro-cli" }];
    expect(agentOptions(profiles, kiro).map((entry) => entry.title)).toEqual(["Claude", "Kiro"]);
    expect(agentValue(profiles, kiro)).toBe("kiro-cli");
    expect(agentTitle(profiles, kiro)).toBe("Kiro");
  });
  it("says when another agent runs than the one chosen", () => {
    const settings = { ...kiro, agent: "claude", name: "Claude", from: "coordinator" as const, workers: { ...kiro, follows: true }, choices: {} };
    expect(switchLine(settings, "Claude")).toBeUndefined();
    expect(switchLine({ ...settings, running: { name: "Kiro" } }, "Claude")).toBe("Kiro keeps working until it rests. Claude takes over at the next start.");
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
    expect(pageItems([e("turn", { run: "r1", phase: "start" }), opened, e("notice", { notice: "silent-r1", reason: "silent", run: "r1", text: "", ended: true })], runs).some((item) => item.kind === "notice")).toBe(false);
  });
});

describe("a turn someone stopped", () => {
  it("says Stopped in a quiet line and no failure", () => {
    const items = pageItems([e("turn", { run: "r1", phase: "start" }), e("turn", { run: "r1", phase: "end", outcome: "stopped" })]);
    expect(items.map((item) => item.kind)).toEqual(["work", "event"]);
    expect(items[1]).toMatchObject({ text: "Stopped" });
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
    expect(briefGoal("\nROLE: worker\n\nGoal: build work item WI-07a.\n")).toBe("build work item WI-07a.");
    expect(reportWord("blocked")).toBe("Blocked");
    expect(subagentLine({ id: "r", agent: "kiro-cli", start: "replaced", why: "its coordinator started it again", startedAt: "2026-12-03T10:00:00Z" })).toBe("Started again by the coordinator");
    expect(subagentLine({ id: "r", agent: "kiro-cli", start: "fresh", why: "the user wrote", startedAt: "2026-12-03T10:00:00Z" })).toBe("Started when you wrote");
    expect(subagentLine({ id: "r", agent: "kiro-cli", start: "fresh", why: "rested after 30 minutes idle", startedAt: "2026-12-03T10:00:00Z", endedAt: "2026-12-03T11:00:00Z" })).toBe("Started · ended: rested after 30 minutes idle");
  });
});

describe("an answered permission", () => {
  it("stays as one quiet line saying what the user chose", () => {
    const items = pageItems([e("card", { card: "p1", ask: "permission", text: "May it: Read File?", options: ["Allow"] }), e("answer", { card: "p1", choice: "Always allow" })]);
    expect(items).toEqual([expect.objectContaining({ kind: "event", text: "Always allow: Read File" })]);
    expect(shortAsk("Read File")).toBe("Read File");
    expect(shortAsk("Load skill: agents-coordinator")).toBe("Load skill: agents-coordinator");
    expect(shortAsk("cd /Users/Shared/code/shop && git add -A && git commit -m \"Fix VAT\"")).toBe("git add …");
    expect(shortAsk("/Users/p/.agents/agents-app/bin/agents-app-control agent send \"Rabatt före moms\" --to lista --reply-to m-1 2>&1")).toBe("agents-app-control agent send …");
    expect(shortAsk("C=/x/agents-app-control; $C agent status --json")).toBe("$C agent status …");
    expect(shortAsk("python3 -m pytest -v")).toBe("python3 -m pytest -v");
  });
});

describe("the turn under way", () => {
  it("is last, under what its agent posted in it, with only an open card below", () => {
    const items = pageItems([
      e("message", { from: "user", text: "kör" }, "2026-12-04T09:00:00.000Z"),
      e("turn", { run: "r1", phase: "start" }, "2026-12-04T09:00:01.000Z"),
      e("post", { text: "Jag börjar." }, "2026-12-04T09:00:05.000Z"),
      e("card", { card: "c1", ask: "question", text: "Vilken?" }, "2026-12-04T09:00:06.000Z"),
    ]);
    expect(items.map((item) => item.kind)).toEqual(["you", "post", "work", "card"]);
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

describe("a turn nothing on the page began (a wake)", () => {
  it("shows no Working line, and leaves none unless it posts", () => {
    const start = e("turn", { run: "r1", phase: "start" }, "2026-12-04T10:00:00.000Z");
    expect(pageItems([start])).toEqual([]);
    expect(pageItems([start, e("turn", { run: "r1", phase: "end", outcome: "ok" }, "2026-12-04T10:00:05.000Z")])).toEqual([]);
    const post = e("post", { text: "Tråden är klar." }, "2026-12-04T10:00:04.000Z");
    expect(pageItems([start, post]).map((item) => item.kind)).toEqual(["post", "work"]);
    expect(pageItems([start, post, e("turn", { run: "r1", phase: "end", outcome: "ok" }, "2026-12-04T10:00:05.000Z")]).map((item) => item.kind)).toEqual(["work", "post"]);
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
