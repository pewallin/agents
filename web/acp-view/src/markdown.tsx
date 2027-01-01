// Agent text as markdown: Streamdown, which renders unfinished blocks while a reply streams.
// Code highlighting (Shiki, through @streamdown/code) loads with this module, which the view
// loads beside the session after its first paint, and is shared by every message.
import { createContext, isValidElement, useContext, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import { defaultRehypePlugins, Streamdown } from "streamdown";
// The fade-in of words as a reply streams (Streamdown's animate plugin and its keyframes).
import "streamdown/styles.css";
import { CodeBlock, Quote } from "./blocks";
import { Chip, NamedChip } from "./chips";
import { WorkerChip } from "./coordination-view";
import { threadTitled, useCoordination, type Coordination } from "./coordination";
import { rehypeFileLinks, rehypePathRefs, rehypeTaskRefs } from "./paths";
import { PULL_REQUEST, learn, pullRequestAddress, repositoryOfLink } from "./pull-requests";
import { rehypeTicketLinks, useTicketRules, wholeTicket, type TicketRule } from "./tickets";

type Plugins = NonNullable<Parameters<typeof Streamdown>[0]["plugins"]>;

const codePlugin: Promise<Plugins | undefined> = import("@streamdown/code")
  .then((module) => ({ code: module.code }) as Plugins, () => undefined);
let loadedPlugins: Plugins | undefined;
/** Resolves once code highlighting is there: a conversation shown after it has its code blocks
 *  in their final form from the first frame. */
export const ready: Promise<void> = codePlugin.then((plugins) => { loadedPlugins = plugins; });

function textOf(children: ReactNode): string | null {
  if (typeof children === "string") return children;
  if (Array.isArray(children) && children.every((child) => typeof child === "string")) return children.join("");
  return null;
}

/** Whether the text fades in although all of it is there (a post that arrives), so what it names
 *  is known at once. A reply under way names things half written: its chips come as it is done. */
const WholeText = createContext(false);

/** The one fading word a text is, of a post that arrives (Streamdown's animate plugin). */
type Fading = { children?: ReactNode; style?: React.CSSProperties; "data-sd-animate"?: unknown };
const isFading = (node: ReactNode): node is React.ReactElement<Fading> => isValidElement<Fading>(node) && node.props["data-sd-animate"] !== undefined;

/** A name's text, and what gives its chip the fade its words have. Without it the names of an
 *  arriving post were found only as its fade ended: a second later its lines moved as they became
 *  chips (2026-12-31). */
function useNameText(children: ReactNode): { text: string | null; faded: (chip: ReactNode) => ReactNode } {
  const whole = useContext(WholeText);
  const nodes = Array.isArray(children) ? (children as ReactNode[]) : [children];
  const first = whole ? nodes.find(isFading) : undefined;
  if (!first) return { text: textOf(children), faded: (chip) => chip };
  return {
    text: textOf(nodes.map((node) => (isFading(node) ? textOf(node.props.children) : node))),
    faded: (chip) => <span data-sd-animate="true" style={first.props.style}>{chip}</span>,
  };
}

/** A link: a chip when it names something the view knows (a file, a pane, a web page), else a
 *  plain link; web links open outside the view. */
function Link({ href, children, "data-ticket": ticket }: { href?: string; children?: ReactNode; "data-ticket"?: string }) {
  const external = typeof href === "string" && /^https?:\/\//i.test(href);
  const { text } = useNameText(children);
  // A pull request or issue it links tells the page which repository a `name #N` stands for.
  useEffect(() => { if (external && href) learnRepository(href); }, [external, href]);
  // A ticket id (rehypeTicketLinks) is the ticket's chip, with the id as the text has it.
  if (ticket && href && external) return <Chip target={{ kind: "ticket", id: ticket, url: href }} label={children} />;
  const plain = (
    <a href={href} className="fl" target={external ? "_blank" : undefined} rel="noreferrer"
      onClick={(event) => { if (!external) event.preventDefault(); }}>
      {children}
    </a>
  );
  // An agent's server (`agents serve`): the app takes the click and shows its tab.
  if (!href || href.startsWith("#") || href.startsWith("agents-server:")) return plain;
  // A link to a thread of the program (its task name, or agents-thread:<task>) is that thread's
  // chip, by its title and with its mark, as a task name in the prose is: never a link's text.
  const task = decodeURIComponent(href.replace(/^agents-thread:/, ""));
  if (programTasks.includes(task)) return <WorkerChip task={task} />;
  // A link whose text is its address shows as the chip's own short name.
  const label = text && text !== href && text.replace(/^https?:\/\//, "") !== href.replace(/^https?:\/\//, "") ? children : undefined;
  return <NamedChip name={href.replace(/^file:\/\//, "")} label={label} fallback={plain} />;
}

/** A file the agent named relative to something (`OVERVIEW.md`, `src/main.tsx:42`) keeps the name
 *  it wrote on its chip, without the line, which the chip shows itself; an absolute or ~ path
 *  shows its last parts. */
function writtenLabel(name: string): string | undefined {
  const bare = name.replace(/(?::\d+){1,2}$|#L\d+(?:-L?\d+)?$/, "");
  if (!bare || bare.startsWith("/") || bare.startsWith("~") || bare.startsWith("%") || !/[./]/.test(bare)) return undefined;
  return bare.split("/").length > 3 ? undefined : bare;
}

// The GitHub repositories the page links pull requests or issues of, kept while it lives.
const linkedRepositories = new Map<string, string | null>();
const repositoryListeners = new Set<() => void>();
let repositoryVersion = 0;

function learnRepository(href: string): void {
  const full = repositoryOfLink(href);
  if (!full || !learn(linkedRepositories, full)) return;
  repositoryVersion += 1;
  for (const listener of repositoryListeners) listener();
}

function useLinkedRepositories(): number {
  return useSyncExternalStore(
    (listener) => { repositoryListeners.add(listener); return () => repositoryListeners.delete(listener); },
    () => repositoryVersion,
    () => repositoryVersion,
  );
}

/** `code` in the text: a chip when it names a file, an image, a pane, a bead or a commit, and
 *  always when it names a ticket, a thread or a pull request: those are links, never code, also
 *  where the agent put them in backticks (Peter, 2026-12-09). Never in a code block. */
function InlineCode({ children, node: _node, ...props }: { children?: ReactNode; node?: unknown }) {
  const { text: written, faded } = useNameText(children);
  const text = written?.trim();
  const tickets = useTicketRules();
  // A thread by its title, as its row in Threads says it.
  const titled = useCoordination((state) => (text && /\s/.test(text) ? threadTitled(state, text) : undefined));
  useLinkedRepositories();
  const code = <code {...props}>{children}</code>;
  if (!text || text.length > 300) return code;
  const ticket = wholeTicket(text, tickets);
  if (ticket) return faded(<Chip target={{ kind: "ticket", id: ticket.id, url: ticket.href }} label={text} />);
  if (titled) return faded(<WorkerChip task={titled} />);
  if (PULL_REQUEST.test(text)) {
    const url = pullRequestAddress(text, linkedRepositories);
    // Else the host looks for the repository among the folders' origins.
    return url ? faded(<Chip target={{ kind: "url", url }} label={text} />) : <NamedChip name={text} label={text} fallback={code} faded={faded} />;
  }
  if (/\s/.test(text)) return code;
  return <NamedChip name={text} label={writtenLabel(text)} fallback={code} faded={faded} />;
}

/** A path or pane id in the prose (marked by rehypePathRefs), or a link to a file (rehypeFileLinks,
 *  which keeps the link's text): a chip when the host finds it. */
function Span({ children, node: _node, ...props }: { children?: ReactNode; node?: unknown; "data-path-ref"?: string; "data-path-link"?: string }) {
  const name = props["data-path-ref"];
  const { text, faded } = useNameText(children);
  if (name === undefined) return <span {...props}>{children}</span>;
  const label = props["data-path-link"] !== undefined && text !== name ? children : writtenLabel(name);
  return <NamedChip name={name} label={label} fallback={<>{children}</>} faded={label === children ? undefined : faded} />;
}

/** Streamdown marks a fenced block's code with data-block; the rest is inline. */
function Code(props: { children?: ReactNode; className?: string; node?: { properties?: { metastring?: string } } }) {
  return "data-block" in props ? <CodeBlock {...props} /> : <InlineCode>{props.children}</InlineCode>;
}

/** Words fade in as the agent writes them, as in Claude: soft, quick, word by word. */
const STREAMING_FADE = { animation: "fadeIn", duration: 260, easing: "ease-out", sep: "word" as const, stagger: 12 };

const components = { a: Link, inlineCode: InlineCode, code: Code, blockquote: Quote, span: Span } as Parameters<typeof Streamdown>[0]["components"];
const controls = { code: { copy: true, download: false }, table: false, mermaid: false } as Parameters<typeof Streamdown>[0]["controls"];

/** Streamdown's own plugins with links to files and to an agent's servers (agents-server:, `agents
 *  serve`) kept: the sanitizer lets both through, and file: links and links with no scheme become
 *  file chips before the link filter, which lets web links alone through. Then the one that finds
 *  paths in the prose. */
const [sanitize, sanitizeSchema] = defaultRehypePlugins.sanitize as unknown as [unknown, { protocols?: Record<string, string[]> }];
/** Ticket ids (rehypeTicketLinks) become links after the link filter, to the addresses of the
 *  user's own rules alone, and before the paths, so an id is not taken for one. */
/** The program's task names, as the view last drew them. */
let programTasks: readonly string[] = [];

/** The program's task names as one string, worked out once for each coordination the app gives
 *  (every message's Markdown asks). */
let lastTasks: { state: Coordination; key: string } | undefined;
/** The program's threads as one string, a line each, `task<TAB>title` (the title once it has
 *  one): the plugins are made again only when a thread comes or goes or is renamed. */
function taskKeyOf(state: Coordination): string {
  if (lastTasks?.state !== state) {
    const titles = new Map<string, string>();
    for (const worker of state.workers) if (worker.task) titles.set(worker.task, worker.threadTitle ?? titles.get(worker.task) ?? "");
    for (const thread of state.threads ?? []) if (thread.task) titles.set(thread.task, titles.get(thread.task) || thread.title || "");
    lastTasks = { state, key: [...titles].map(([task, title]) => `${task}\t${title}`).sort().join("\n") };
  }
  return lastTasks.key;
}

/** The plugin that finds the program's threads in the prose, made again only when they change. */
let taskRefs: { key: string; plugin: ReturnType<ReturnType<typeof rehypeTaskRefs>> } = { key: "", plugin: rehypeTaskRefs([])() };
function taskRefsFor(key: string) {
  if (taskRefs.key !== key) {
    const threads = key ? key.split("\n").map((line) => line.split("\t") as [string, string]) : [];
    programTasks = threads.map(([task]) => task);
    taskRefs = { key, plugin: rehypeTaskRefs(programTasks, threads.map(([task, title]) => [title, task] as const))() };
  }
  return taskRefs.plugin;
}

/** The threads a text names, of all the program's (taskKeyOf): it is drawn again only when one of
 *  its own comes, goes or is renamed. With all of them each post of a page was made anew as any
 *  thread began. */
export function tasksNamed(text: string, key: string): string {
  if (!key) return key;
  const plain = text.replace(/\s+/g, " ").toLowerCase();
  return key.split("\n").filter((line) => line.toLowerCase().split("\t").some((name) => name.trim() && plain.includes(name.replace(/\s+/g, " ").trim()))).join("\n");
}

const rehypePlugins = (tickets: readonly TicketRule[]) => [
  defaultRehypePlugins.raw,
  [sanitize, { ...sanitizeSchema, protocols: { ...sanitizeSchema.protocols, href: [...(sanitizeSchema.protocols?.href ?? []), "file", "agents-server"] } }],
  rehypeFileLinks,
  defaultRehypePlugins.harden,
  rehypeTicketLinks(tickets),
  // A task name of the program, or a thread's title written out, is its thread (Thread links, L6),
  // before paths take its words. Read when the text is drawn: Streamdown keeps the first processor
  // its plugins made.
  () => (tree: Parameters<ReturnType<ReturnType<typeof rehypeTaskRefs>>>[0]) => taskRefs.plugin(tree),
  rehypePathRefs,
] as Parameters<typeof Streamdown>[0]["rehypePlugins"];

/** `streaming`: the text is still coming (Streamdown's streaming mode); `fade`: its new words
 *  fade in (by default while it streams), one every `wordEvery` ms, never slower than as it streams. */
export default function Markdown({ text, streaming, fade = streaming, wordEvery }: { text: string; streaming: boolean; fade?: boolean; wordEvery?: number }) {
  const [plugins, setPlugins] = useState<Plugins | undefined>(() => loadedPlugins);
  const tickets = useTicketRules();
  // The program's task names, in the coordinator's view and its workers' (one string, so the
  // plugins are made again only when a task comes or goes).
  const taskKey = useCoordination(taskKeyOf);
  taskRefsFor(taskKey);
  const named = useMemo(() => tasksNamed(text, taskKey), [text, taskKey]);
  const rehype = useMemo(() => rehypePlugins(tickets), [tickets]);
  const animated = useMemo(() => (wordEvery !== undefined && wordEvery < STREAMING_FADE.stagger ? { ...STREAMING_FADE, stagger: wordEvery } : STREAMING_FADE), [wordEvery]);
  useEffect(() => {
    if (plugins) return;
    let cancelled = false;
    void codePlugin.then((loaded) => { if (!cancelled) setPlugins(loaded); });
    return () => { cancelled = true; };
  }, [plugins]);
  return (
    // Drawn again when the threads it names change: Streamdown keeps a block it has drawn.
    <WholeText value={wordEvery !== undefined}><Streamdown key={named} className="words" mode={streaming ? "streaming" : "static"} isAnimating={streaming} plugins={plugins}
      animated={fade ? animated : false}
      components={components} controls={controls} rehypePlugins={rehype} linkSafety={{ enabled: false }}>
      {text}
    </Streamdown></WholeText>
  );
}
