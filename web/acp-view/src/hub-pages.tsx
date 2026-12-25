// What only a hub's pages have (hub-client.ts): its list of projects, and what stands in a page's
// place when this browser may not read it. The rows are the Threads page's own.
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { StateMark } from "./chips";
import { connectHub, forgetInvitation, hubInvitation, hubKey, hubName, isHub, useHubProjects, useHubState, type HubProjectRow } from "./hub-client";
import { onLeaving, placeName, useHubPlace, type Place } from "./hub-place";
import { openHub } from "./hub-router";

/** How far the page's content comes from as the user goes to it, and in what time (duration-fast). */
const COMES_FROM = 24;
const COMES_MS = 120;
/** Where each list was scrolled as it was left; a record's page keeps its own place (readingAt). */
const scrolled = new Map<string, number>();

/** The page of the place the document is at, one after the other in the same document: it comes in
 *  from the side it lies on, under the bar, which stays. */
export function HubPages({ draw }: { draw: (place: Place) => ReactNode }) {
  const { place, came } = useHubPlace();
  const name = placeName(place);
  const box = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const list = () => box.current?.querySelector<HTMLElement>(".view:not(.record-page) .scroll, .subagents-page .scroll");
    const at = scrolled.get(name);
    const scroll = list();
    if (scroll && at) scroll.scrollTop = at;
    const stop = onLeaving(() => { const now = list(); if (now) scrolled.set(name, now.scrollTop); });
    if (came !== "still" && !matchMedia("(prefers-reduced-motion: reduce)").matches) {
      const from = came === "in" ? COMES_FROM : -COMES_FROM;
      for (const part of box.current?.querySelectorAll(".main > :not(.crumb-bar)") ?? []) {
        part.animate([{ transform: `translateX(${from}px)`, opacity: 0.35 }, { transform: "none", opacity: 1 }], { duration: COMES_MS, easing: "ease-out" });
      }
    }
    return stop;
  }, [name]);
  return <div className="hub-page" key={name} ref={box}>{draw(place)}</div>;
}

/** Where the list of projects is, as every page of a hub's names it on its top line. */
export function HubCrumb() {
  if (!isHub) return null;
  return (
    <>
      <a className="crumb-link crumb-up" href="/?page=projects">Projects</a>
      <span className="crumb-sep crumb-up" aria-hidden="true">›</span>
    </>
  );
}

/** On a list's top line: the hub has not answered for a while, and the rows are what it last said. */
export function HubAway() {
  const away = useHubState((state) => state.state) === "away";
  return away ? <span className="crumb-stale">{hubName(location.hostname)} does not answer</span> : null;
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
  const away = useHubState((state) => state.state) === "away";
  useEffect(() => { document.title = "Projects"; }, []);
  if (!projects) return away ? <div className="notice">{hubName(location.hostname)} does not answer. Trying again…</div> : <div className="view" />;
  return (
    <div className="view threads-page hub-projects" data-acp-ready="true"><div className="main">
      <div className="crumb-bar">
        <nav className="crumb" aria-label="Projects">
          <span className="crumb-here">Projects</span>
          <HubAway />
        </nav>
      </div>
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

/** What a page says while its first lines have not come: the hub does not answer, or nothing yet. */
export function HubWaiting() {
  const away = useHubState((state) => state.state) === "away";
  return away ? <p className="threads-empty">{hubName(location.hostname)} does not answer. Trying again…</p> : null;
}

const noStore = () => () => {};

/** What stands in a page's place while this browser may not read the hub: it has no key, or its key
 *  was taken back. With a link's invitation in the address it can connect. */
export function useHubRefusal(): ReactNode {
  const { state, why } = useHubState();
  const key = useSyncExternalStore(noStore, () => (isHub ? hubKey() : null));
  const invitation = useSyncExternalStore(noStore, () => (isHub ? hubInvitation() : undefined));
  const refused = isHub && (!key || state === "refused");
  // The same link opened again on a browser that is connected.
  useEffect(() => { if (invitation && key && state === "on") forgetInvitation(); }, [invitation, key, state]);
  if (isHub && state === "gone") return <div className="hub-connect"><p>{why ?? "The hub has no such page."}</p><a className="link-button" href="/?page=projects">Projects</a></div>;
  if (!refused) return undefined;
  if (invitation) return <HubConnect invitation={invitation} />;
  if (!key) return "This browser is not connected to the hub. Make a link on the hub's computer (agents hub link) and open it here.";
  return "This browser's key no longer works. Make a new link on the hub's computer: agents hub link";
}

/** Asks before the link is used: what only looks at a link (a chat's preview of it) does not press. */
function HubConnect({ invitation }: { invitation: string }) {
  const [trying, setTrying] = useState(false);
  const [why, setWhy] = useState<{ text: string; again: boolean }>();
  const connect = () => {
    setTrying(true);
    void connectHub(invitation).then((failed) => {
      if (failed) { setWhy(failed); setTrying(false); return; }
      forgetInvitation();
      openHub();
    });
  };
  return (
    <div className="hub-connect">
      <strong>Connect this browser to {hubName(location.hostname) === "The hub" ? "the hub" : hubName(location.hostname)}?</strong>
      <p>It can then read and write in the projects there, and have their agents work on that computer. Connect only a device of your own.</p>
      {why && <p className="hub-connect-failed" role="alert">{why.text}</p>}
      {why?.again !== false && <button type="button" className="pill" disabled={trying} onClick={connect}>Connect</button>}
    </div>
  );
}
