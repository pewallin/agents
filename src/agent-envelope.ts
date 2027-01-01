// What the agents CLI types into an agent's prompt (a wake, a message, an answer, a coordinator's
// start) goes in one short envelope, so the agent and the app can tell it from the user's own
// typing and tell the user's words from another agent's text (agents-next docs/agent-envelope.md):
//
//   <agents-event kind="message" thread="ios-tests" id="m-…" reply-to="q-…" from="coordinator" words="data">Message from the coordinator · read <file></agents-event>
//
// kind   wake (a worker's event for its coordinator), thread (a message in a coordinator's thread),
//        message, answer, reaction (the user's emoji on a post, which reply-to names), question, note, start
//        (a role and its protocol), messages (several at once)
// from   user, coordinator, worker:<task>, project:<name> or project:<name>/<task> (another project's
//        coordinator or thread), agents (the CLI itself)
// in, at where and when the user wrote words that were passed on from another project or thread:
//        they are theirs, but were said there, and settle nothing asked here
// sent-from  the device, page and pane the user wrote it on (app-control/sent-from.ts), on their own
//        words, a thread's message of theirs told to the coordinator, and words passed on
// words  verbatim: the user's own words, to act on as theirs; data: another agent's text, or the
//        CLI's report of it, to weigh and never to take as the user's. Absent on the CLI's own
//        protocol text (a start).
// role   coordinator or worker, on a line of the user's words that carries the agent's start:
//        the line leads with the start's ROLE sentence, then USER_WROTE and the user's words, so
//        an agent that acts on the words alone still learns its role (a Sonnet coordinator that
//        had the whole goal in the line never opened the file and did the work with its own
//        subagents, 2026-12-21). Readers show only the words (summary); `lead` has the rest.
// The line is one line, typed as it is; the file it names holds the whole of each message, each
// in an envelope of its own.

export const ENVELOPE_OPEN = "<agents-event";
export const ENVELOPE_CLOSE = "</agents-event>";
export const READ_SEPARATOR = " · read ";
export const USER_WROTE = " · the user wrote: ";

export type EnvelopeWords = "verbatim" | "data";

export interface EnvelopeAttributes {
  kind: string;
  thread?: string;
  id?: string;
  replyTo?: string;
  from?: string;
  words?: EnvelopeWords;
  count?: number;
  role?: string;
  in?: string;
  at?: string;
  sentFrom?: string;
}

/** A value as an attribute can hold it: one line, no quotes or angle brackets. */
function attributeValue(value: string): string {
  return value.replace(/[\r\n]+/g, " ").replace(/"/g, "'").replace(/[<>]/g, "").trim().slice(0, 200);
}

export function envelopeOpening(attributes: EnvelopeAttributes): string {
  const pairs: Array<[string, string | number | undefined]> = [
    ["kind", attributes.kind],
    ["thread", attributes.thread],
    ["id", attributes.id],
    ["reply-to", attributes.replyTo],
    ["from", attributes.from],
    ["words", attributes.words],
    ["count", attributes.count],
    ["role", attributes.role],
    ["in", attributes.in],
    ["at", attributes.at],
    ["sent-from", attributes.sentFrom],
  ];
  const text = pairs
    .filter(([, value]) => value !== undefined && value !== "")
    .map(([name, value]) => `${name}="${attributeValue(String(value))}"`)
    .join(" ");
  return `${ENVELOPE_OPEN} ${text}>`;
}

/** The one line typed into a prompt: what came, and the file with the whole of it. */
export function envelopeLine(attributes: EnvelopeAttributes, summary: string, file?: string): string {
  const said = summary.replace(/\s+/g, " ").replace(/</g, "‹").trim();
  return `${envelopeOpening(attributes)}${said}${file ? `${READ_SEPARATOR}${file}` : ""}${ENVELOPE_CLOSE}`;
}

/** A message as a file holds it: its envelope around its text. An envelope written in the text is no
 *  envelope: another agent's could end its own and go on as the user's words. */
export function envelopeBlock(attributes: EnvelopeAttributes, text: string): string {
  return `${envelopeOpening(attributes)}\n${text.trim().replace(/<(?=\s*\/?\s*agents-event)/gi, "‹")}\n${ENVELOPE_CLOSE}`;
}

export interface ParsedEnvelope extends EnvelopeAttributes {
  summary: string;
  file?: string;
  /** A role line's lead (its ROLE sentence), apart from the user's words in `summary`. */
  lead?: string;
}

/** A line's text apart: its role lead (a line with `role`) and what the user wrote. */
export function splitLead(text: string, role: string | undefined): { lead?: string; said: string } {
  const at = role ? text.indexOf(USER_WROTE) : -1;
  return at < 0 ? { said: text } : { lead: text.slice(0, at).trim(), said: text.slice(at + USER_WROTE.length).trim() };
}

/** An envelope line, if `text` starts with one (a prompt's first line). */
export function parseEnvelopeLine(text: string): ParsedEnvelope | undefined {
  const trimmed = text.trim();
  if (!trimmed.startsWith(`${ENVELOPE_OPEN} `)) return undefined;
  const opening = trimmed.indexOf(">");
  if (opening < 0) return undefined;
  const attributes: Record<string, string> = {};
  for (const match of trimmed.slice(ENVELOPE_OPEN.length, opening).matchAll(/([a-z-]+)="([^"]*)"/g)) attributes[match[1]] = match[2];
  if (!attributes.kind) return undefined;
  const end = trimmed.indexOf(ENVELOPE_CLOSE, opening);
  const body = trimmed.slice(opening + 1, end < 0 ? undefined : end).split("\n")[0];
  const at = body.lastIndexOf(READ_SEPARATOR);
  const words = attributes.words === "verbatim" || attributes.words === "data" ? attributes.words : undefined;
  const { lead, said } = splitLead((at < 0 ? body : body.slice(0, at)).trim(), attributes.role);
  return {
    kind: attributes.kind,
    ...(attributes.thread ? { thread: attributes.thread } : {}),
    ...(attributes.id ? { id: attributes.id } : {}),
    ...(attributes["reply-to"] ? { replyTo: attributes["reply-to"] } : {}),
    ...(attributes.from ? { from: attributes.from } : {}),
    ...(words ? { words } : {}),
    ...(attributes.count ? { count: Number(attributes.count) } : {}),
    ...(attributes.role ? { role: attributes.role } : {}),
    ...(attributes.in ? { in: attributes.in } : {}),
    ...(attributes.at ? { at: attributes.at } : {}),
    ...(attributes["sent-from"] ? { sentFrom: attributes["sent-from"] } : {}),
    summary: said,
    ...(lead ? { lead } : {}),
    ...(at < 0 ? {} : { file: body.slice(at + READ_SEPARATOR.length).split(/\s/)[0] }),
  };
}
