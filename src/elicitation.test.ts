import { describe, expect, it } from "vitest";
import { answerText } from "./asked.js";
import { askedByTool, askedOfElicitation, elicitationAnswer, elicitationSaid } from "./elicitation.js";

// As claude-agent-acp 0.100.0 sent it (a run of 2027-01-01), with the mark Claude puts on its own choice.
const one = { mode: "form", sessionId: "s", toolCallId: "t", message: "Which colour?", requestedSchema: { type: "object", properties: {
  question_0: { type: "string", title: "Button colour", oneOf: [{ const: "Blue (Recommended)", title: "Blue (Recommended)", description: "Calm." }, { const: "Green", title: "Green" }] },
  question_0_custom: { type: "string", title: "Other", description: "Type your own answer" } } } };
const two = { mode: "form", message: "Please answer the following questions.", requestedSchema: { type: "object", properties: {
  question_0: { type: "string", title: "Colour", description: "Which colour?", oneOf: [{ const: "Blue", title: "Blue" }, { const: "Green", title: "Green" }] }, question_0_custom: { type: "string" },
  question_1: { type: "array", title: "Days", description: "Which days?", items: { anyOf: [{ const: "Mon", title: "Mon" }, { const: "Tue", title: "Tue" }, { const: "Wed", title: "Wed" }] } }, question_1_custom: { type: "string" } } } };

describe("a question an agent asks with its own tool", () => {
  it("is asked as any question is, with the agent's own choice recommended", () => {
    expect(askedOfElicitation(one)).toEqual([{ text: "Which colour?", choices: [{ label: "Blue", detail: "Calm." }, { label: "Green" }], recommended: 0 }]);
    expect(askedOfElicitation(two)).toEqual([{ text: "Which colour?", choices: [{ label: "Blue" }, { label: "Green" }] }, { text: "Which days?", choices: [{ label: "Mon" }, { label: "Tue" }, { label: "Wed" }], multi: true }]);
  });

  it("is not read out of another form", () => {
    expect(askedOfElicitation({ mode: "form", message: "Name?", requestedSchema: { type: "object", properties: { name: { type: "string" } } } })).toBeUndefined();
    expect(askedOfElicitation({ mode: "url", message: "Sign in", url: "https://example.com", elicitationId: "e" })).toBeUndefined();
    expect(askedOfElicitation(undefined)).toBeUndefined();
  });

  it("gets the option a press or the words name, as the agent wrote it", () => {
    expect(elicitationAnswer(one, answerText(askedOfElicitation(one)!, [[0]]))).toEqual({ action: "accept", content: { question_0: "Blue (Recommended)" } });
    expect(elicitationAnswer(one, "b")).toEqual({ action: "accept", content: { question_0: "Green" } });
    expect(elicitationAnswer(one, "Red, like the logo")).toEqual({ action: "accept", content: { question_0_custom: "Red, like the logo" } });
    expect(elicitationAnswer(two, answerText(askedOfElicitation(two)!, [[1], [0, 2]]))).toEqual({ action: "accept", content: { question_0: "Green", question_1: ["Mon", "Wed"] } });
    expect(elicitationAnswer(two, "2. Only Tue\n1. Blue")).toEqual({ action: "accept", content: { question_0: "Blue", question_1_custom: "Only Tue" } });
    expect(elicitationAnswer(two, "You decide\nboth")).toEqual({ action: "accept", content: { question_0_custom: "You decide\nboth" } });
  });

  it("is kept as words when it is answered in the session's own view", () => {
    for (const [form, said] of [[one, "Blue"], [one, "Red"], [two, "1. Green\n2. Mon; Wed"]] as const) expect(elicitationSaid(form, elicitationAnswer(form, said))).toBe(said);
    expect(elicitationSaid(one, { action: "cancel" })).toBeUndefined();
  });

  it("is read back from the session's history", () => {
    const rawInput = { questions: [{ question: "Which colour?", multiSelect: false, options: [{ label: "Blue (Recommended)", description: "Calm." }, { label: "Green" }] }] };
    expect(askedByTool({ rawInput })).toEqual({ questions: askedOfElicitation(one) });
    expect(askedByTool({ rawInput, rawOutput: 'Your questions have been answered: "Which colour?"="Blue (Recommended)". You can now continue with these answers in mind.' })?.said).toBe("Blue");
    const both = { questions: [...rawInput.questions, { question: "Which days?", multiSelect: true, options: [{ label: "Mon" }, { label: "Tue" }] }] };
    expect(askedByTool({ rawInput: both, rawOutput: 'Your questions have been answered: "Which colour?"="Green", "Which days?"="Mon, Tue". You can' })?.said).toBe("1. Green\n2. Mon; Tue");
    expect(askedByTool({ rawInput: { command: "ls" } })).toBeUndefined();
  });
});
