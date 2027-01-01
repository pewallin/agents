// A question an agent asks with a tool of its own (Claude's AskUserQuestion), as ACP hands it to its
// client: `elicitation/create` with a form of `question_<n>` fields, each with a `question_<n>_custom`
// for the user's own words (claude-agent-acp 0.100.0, dist/elicitation.js). Drawn and answered as what
// an agent asks with `agents ask --user` (asked.ts). Pure: the page's Chat imports it too.
import { picksOf, type Asked } from "./asked.js";

export const ELICITATION_METHOD = "elicitation/create";

/** What the client says it can show: forms. Without it Claude's adapter takes the tool away. */
export const ELICITATION_CAPABILITY = { elicitation: { form: {} } };

interface Option { const?: unknown; title?: unknown; description?: unknown }
interface Field { type?: unknown; title?: unknown; description?: unknown; oneOf?: Option[]; items?: { anyOf?: Option[] } }
interface Form { mode?: unknown; message?: unknown; requestedSchema?: { properties?: Record<string, Field> } }

/** Claude marks the answer it would pick in its label. */
const ADVISED = /\s*\((recommended|rekommenderas|rekommenderat)\)\s*$/i;
const FIELD = /^question_(\d+)$/;

const optionsOf = (field: Field) => field.oneOf ?? field.items?.anyOf ?? [];
const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");

function fieldsOf(params: unknown): Field[] | undefined {
  const form = (params ?? {}) as Form;
  const properties = form.requestedSchema?.properties;
  if ((form.mode !== undefined && form.mode !== "form") || !properties) return undefined;
  const names = Object.keys(properties);
  const asked = names.filter((name) => FIELD.test(name));
  // Any other form (an MCP server's) is not one this can show.
  if (!asked.length || names.some((name) => !FIELD.test(name) && !/^question_\d+_custom$/.test(name))) return undefined;
  const fields = asked.sort((a, b) => Number(FIELD.exec(a)![1]) - Number(FIELD.exec(b)![1])).map((name) => properties[name]);
  return fields.every((field) => optionsOf(field).length > 0 && optionsOf(field).every((option) => text(option.const))) ? fields : undefined;
}

/** The questions of a form, or undefined for one that is not such. */
export function askedOfElicitation(params: unknown): Asked[] | undefined {
  const fields = fieldsOf(params);
  return fields?.map((field) => {
    const options = optionsOf(field);
    const recommended = options.findIndex((option) => ADVISED.test(text(option.title) || text(option.const)));
    return {
      text: text(field.description) || text((params as Form).message) || text(field.title),
      choices: options.map((option) => ({ label: (text(option.title) || text(option.const)).replace(ADVISED, ""), ...(text(option.description) ? { detail: text(option.description) } : {}) })),
      ...(recommended >= 0 ? { recommended } : {}),
      ...(field.oneOf ? {} : { multi: true }),
    };
  });
}

/** The form filled in with what the user answered: the options the words name, else the words. */
export function elicitationAnswer(params: unknown, said: string): { action: "accept"; content: Record<string, string | string[]> } {
  const fields = fieldsOf(params) ?? [];
  const asked = askedOfElicitation(params) ?? [];
  const content: Record<string, string | string[]> = {};
  const fill = (index: number, words: string) => {
    const picks = picksOf([asked[index]], words)?.[0];
    const chosen = picks?.map((pick) => String(optionsOf(fields[index])[pick].const));
    if (!chosen) content[`question_${index}_custom`] = words;
    else content[`question_${index}`] = asked[index].multi ? chosen : chosen[0];
  };
  const lines = said.trim().split(/\n+/).map((line) => /^\s*(\d)[.):]?\s+(.*)$/.exec(line));
  // A numbered line for each of several questions; words of any other kind answer the first, whole.
  const numbered = asked.length > 1 && lines.length <= asked.length && lines.every((line) => line && asked[Number(line[1]) - 1])
    && new Set(lines.map((line) => line![1])).size === lines.length;
  if (numbered) for (const line of lines) fill(Number(line![1]) - 1, line![2]);
  else fill(0, said.trim());
  return { action: "accept", content };
}

/** What a filled-in form says, as an answer is kept: the labels chosen and the user's words. */
export function elicitationSaid(params: unknown, result: unknown): string | undefined {
  const { action, content } = (result ?? {}) as { action?: unknown; content?: Record<string, unknown> };
  const asked = askedOfElicitation(params);
  if (action !== "accept" || !asked) return undefined;
  const fields = fieldsOf(params)!;
  const said = asked.map((question, index) => {
    const chosen = [content?.[`question_${index}`]].flat().filter((value) => value !== undefined);
    const labels = chosen.map((value) => question.choices[optionsOf(fields[index]).findIndex((option) => option.const === value)]?.label ?? String(value));
    return [...labels, text(content?.[`question_${index}_custom`])].filter(Boolean).join("; ");
  });
  return asked.length === 1 ? said[0] : said.map((words, index) => (words ? `${index + 1}. ${words}` : "")).filter(Boolean).join("\n");
}

/** A question tool's call as the session's history has it: what was asked, and the answer once one
 *  came (`"<question>"="<answer>"` in its result; Claude joins several answers with commas). */
export function askedByTool(call: { rawInput?: unknown; rawOutput?: unknown }): { questions: Asked[]; said?: string } | undefined {
  const given = (call.rawInput as { questions?: unknown } | null | undefined)?.questions;
  if (!Array.isArray(given) || !given.length) return undefined;
  const questions: Asked[] = [];
  for (const raw of given as Array<{ question?: unknown; multiSelect?: unknown; options?: unknown } | null>) {
    if (!raw || !text(raw.question) || !Array.isArray(raw.options) || !raw.options.length) return undefined;
    const options = raw.options as Array<{ label?: unknown; description?: unknown }>;
    const recommended = options.findIndex((option) => ADVISED.test(text(option?.label)));
    questions.push({
      text: text(raw.question),
      choices: options.map((option) => ({ label: text(option?.label).replace(ADVISED, ""), ...(text(option?.description) ? { detail: text(option.description) } : {}) })),
      ...(recommended >= 0 ? { recommended } : {}), ...(raw.multiSelect === true ? { multi: true } : {}),
    });
  }
  const output = typeof call.rawOutput === "string" ? call.rawOutput : "";
  const answers = (given as Array<{ question: string }>).map(({ question }, index) => {
    const opening = `"${question}"="`;
    const at = output.indexOf(opening);
    if (at < 0) return "";
    const rest = output.slice(at + opening.length);
    const answer = /^([\s\S]*?)"(?=[,.\s]|$)/.exec(rest)?.[1] ?? "";
    const words = questions[index].multi ? answer.split(", ").map((each) => each.replace(ADVISED, "")).join("; ") : answer.replace(ADVISED, "");
    return words.trim();
  });
  const said = questions.length === 1 ? answers[0] : answers.map((words, index) => (words ? `${index + 1}. ${words}` : "")).filter(Boolean).join("\n");
  return { questions, ...(said ? { said } : {}) };
}
