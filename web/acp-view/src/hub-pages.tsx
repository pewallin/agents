// What only a hub's pages have (hub-client.ts): its list of projects, and what stands in a page's
// place when this browser may not read it. The rows are the Threads page's own.
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { StateMark } from "./chips";
import { connectHub, forgetInvitation, hubInvitation, hubKey, hubName, isHub, pastedInvitation, useHubProjects, useHubState, type HubProjectRow } from "./hub-client";
import { HubBar } from "./hub-bar";
import { onLeaving, placeName, useHubPlace, useHubWide, type Place } from "./hub-place";
import { openHub } from "./hub-router";
import { useThreadsList } from "./threads-list";

/** How far the page's content comes from as the user goes to it, and in what time (duration-fast). */
const COMES_FROM = 24;
const COMES_MS = 120;
/** Where each list was scrolled as it was left; a record's page keeps its own place (readingAt). */
const scrolled = new Map<string, number>();

/** The page of the place the document is at, one after the other in the same document: it comes in
 *  from the side it lies on, under the bar, which stays. */
export function HubPages({ draw, rows }: { draw: (place: Place) => ReactNode; rows: (place: Place) => ReactNode }) {
  const { place: at, came } = useHubPlace();
  const wide = useHubWide((state) => state.wide);
  // Beside its rows, Threads is the coordinator's page.
  const place: Place = wide && at.page === "threads" ? { base: at.base, page: "record" } : at;
  const name = placeName(place);
  const box = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const list = () => box.current?.querySelector<HTMLElement>(".view:not(.record-page) .scroll, .subagents-page .scroll");
    const at = scrolled.get(name);
    const scroll = list();
    if (scroll && at) scroll.scrollTop = at;
    const stop = onLeaving(() => { const now = list(); if (now) scrolled.set(name, now.scrollTop); });
    // Beside the rows a page takes the other's place; it lies on no side of it.
    if (came !== "still" && !wide && !matchMedia("(prefers-reduced-motion: reduce)").matches) {
      const from = came === "in" ? COMES_FROM : -COMES_FROM;
      for (const part of box.current?.querySelectorAll(".main > :not(.crumb-bar)") ?? []) {
        part.animate([{ transform: `translateX(${from}px)`, opacity: 0.35 }, { transform: "none", opacity: 1 }], { duration: COMES_MS, easing: "ease-out" });
      }
    }
    return stop;
  }, [name]);
  return (
    <div className="hub-frame" data-rows={wide && place.base ? "" : undefined}>
      {wide && place.base && <aside className="hub-rows" key={place.base}>{rows(place)}</aside>}
      <div className="hub-page" key={name} ref={box}>{draw(place)}</div>
    </div>
  );
}

/** A project's symbol as the app draws it: its letter on its colour. */
function ProjectMark({ project }: { project: HubProjectRow }) {
  const letter = project.icon?.letter ?? ([...project.name][0] ?? "").toUpperCase();
  return <span className={`project-mark ${project.color ?? "none"}`} aria-hidden="true">{letter}</span>;
}

function standing({ state, needsYou }: HubProjectRow): string {
  if (state === "needs-you") return needsYou === 1 ? "1 needs you" : `${needsYou} need you`;
  return state === "working" ? "Working" : "Idle";
}

export function HubProjectsPage() {
  const projects = useHubProjects((state) => state.projects);
  useEffect(() => { document.title = "Projects"; }, []);
  if (!projects) return <HubOpening />;
  return (
    <div className="view threads-page hub-projects" data-acp-ready="true"><div className="main">
      <HubBar title="Projects" />
      <div className="scroll"><div className="col">
        <div className="thread-list">
          {projects.map((project) => (
            <a key={project.program} className="thread-row" href={`/p/${encodeURIComponent(project.program)}/?page=record`} draggable={false}>
              <ProjectMark project={project} />
              <span className="thread-text">
                <span className="thread-line1"><span className="thread-title">{project.name}</span></span>
                <span className="thread-line2"><span className="thread-detail">{standing(project)}</span></span>
              </span>
              <span className={`thread-mark ${project.state}`}><StateMark state={project.state} /></span>
            </a>
          ))}
        </div>
      </div></div>
    </div></div>
  );
}

/** The symbol of the project the page is in, once the list of projects has been seen. */
export function HubSymbol() {
  const project = useProject();
  return project ? <ProjectMark project={project} /> : null;
}

/** Over the Threads rows beside a page: the way to the other projects, and the coordinator. */
export function HubRowsHead() {
  return (
    <header className="crumb-bar hub-bar">
      <a className="hub-up" href="/?page=projects"><svg viewBox="0 0 20 20" aria-hidden="true"><path d="M12.5 4l-6 6 6 6" /></svg>Projects</a>
    </header>
  );
}

export function HubCoordinatorRow({ name, selected }: { name: string; selected: boolean }) {
  return (
    <a className={`thread-row hub-coordinator${selected ? " selected" : ""}`} href="agents-coordinator:" draggable={false}>
      <HubSymbol />
      <span className="thread-text">
        <span className="thread-line1"><span className="thread-title">{name}</span></span>
        <span className="thread-line2"><span className="thread-detail">Coordinator</span></span>
      </span>
    </a>
  );
}

const programOf = (base: string): string => decodeURIComponent(base.replace(/^\/p\//, ""));

/** The name of the project the page is in, as far as this browser knows it. */
function useProjectName(): string {
  const base = useHubPlace((state) => state.place.base);
  return useProject()?.name ?? programOf(base);
}

function useProject(): HubProjectRow | undefined {
  const base = useHubPlace((state) => state.place.base);
  return useHubProjects((state) => state.projects)?.find((project) => base && project.program === programOf(base));
}

/** A page whose first lines have not come: its bar, with the name it is known by, over an empty
 *  ground. The bar says it when the hub does not answer. */
export function HubOpening() {
  const { page: at, task } = useHubPlace((state) => state.place);
  const page = useHubWide((state) => state.wide) && at === "threads" ? "record" : at;
  const project = useProjectName();
  const title = useThreadsList((state) => state.list?.threads.find((thread) => thread.task === task)?.title) ?? task;
  const bar = page === "projects" ? { title: "Projects" }
    : page === "threads" ? { title: "Threads", under: project }
    : page === "subagents" ? { title: "Agents", under: title ?? project }
    : task ? { title: title ?? task, under: project } : { title: project, symbol: <HubSymbol /> };
  return <div className="view"><div className="main"><HubBar {...bar} /></div></div>;
}

const noStore = () => () => {};

/** What stands in a page's place while this browser may not read the hub: it has no key, or its key
 *  was taken back. */
export function useHubRefusal(): ReactNode {
  const { state, why } = useHubState();
  const key = useSyncExternalStore(noStore, () => (isHub ? hubKey() : null));
  const invitation = useSyncExternalStore(noStore, () => (isHub ? hubInvitation() : undefined));
  // The same link opened again on a browser that is connected.
  useEffect(() => { if (invitation && key && state === "on") forgetInvitation(); }, [invitation, key, state]);
  if (!isHub) return undefined;
  if (!key || state === "refused") return <HubConnect given={invitation} refused={Boolean(key)} />;
  if (state === "gone") return <div className="view"><div className="main"><HubBar title="Not here" /><div className="hub-connect"><p>{why ?? "The hub has no such page."}</p><a className="link-button" href="/?page=projects">Projects</a></div></div></div>;
  return undefined;
}

/** Connects this browser: by the link it was opened with, or one pasted here, since an app on a Home
 *  Screen has no address to open a link in and nothing of what the browser keeps. It asks before the
 *  link is used: what only looks at a link (a chat's preview of it) does not press. */
function HubConnect({ given, refused }: { given?: string; refused: boolean }) {
  const [trying, setTrying] = useState(false);
  const [text, setText] = useState("");
  const [why, setWhy] = useState<{ text: string; again: boolean } | undefined>(() => (refused && !given ? { text: "This browser's key no longer works.", again: false } : undefined));
  // A link that is used up gives place to the field for a new one.
  const [spent, setSpent] = useState(false);
  const invitation = given && !spent ? given : undefined;
  const name = hubName(location.hostname);
  const hub = name === "The hub" ? "the hub" : name;
  const connect = () => {
    const pasted = invitation ? { invitation } : pastedInvitation(text, location.host);
    if ("wrong" in pasted) { setWhy({ text: pasted.wrong, again: true }); return; }
    setTrying(true);
    setWhy(undefined);
    void connectHub(pasted.invitation).then((failed) => {
      setTrying(false);
      if (failed) { setWhy(failed); if (!failed.again) { setSpent(true); setText(""); } return; }
      forgetInvitation();
      openHub();
    });
  };
  return (
    <div className="view"><div className="main">
      <HubBar title="Agents Next" alone />
      <form className="hub-connect" onSubmit={(event) => { event.preventDefault(); connect(); }}>
        <strong>Connect {invitation ? "this browser " : ""}to {hub}{invitation ? "?" : ""}</strong>
        {!invitation && <p>On its computer, <code>agents hub link</code> makes a link. It works once, for ten minutes.</p>}
        {why && <p className="hub-connect-failed" role="alert">{why.text}</p>}
        {!invitation && <input type="text" value={text} placeholder="Paste the link" aria-label="The link" autoCapitalize="none" autoCorrect="off" autoComplete="off" spellCheck={false} inputMode="url"
          onChange={(event) => { setText(event.target.value); setWhy(undefined); }} />}
        <button type="submit" className="pill" disabled={trying || (!invitation && !text.trim())}>Connect</button>
        <p className="hub-connect-what">This device can then read and write in the projects there, and have their agents work on that computer. Connect only a device of your own.</p>
      </form>
    </div></div>
  );
}
