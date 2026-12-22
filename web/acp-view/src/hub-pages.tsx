// What only a hub's pages have (hub-client.ts): its list of projects, and what stands in a page's
// place when this browser may not read it. The rows are the Threads page's own.
import { useEffect, useSyncExternalStore } from "react";
import { StateMark } from "./chips";
import { hubKey, hubName, isHub, useHubProjects, useHubState, type HubProjectRow } from "./hub-client";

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

const noStore = () => () => {};

/** Whether this browser may not read the hub: it has no key, or its key was taken back. */
export function useHubRefusal(): string | undefined {
  const state = useHubState((value) => value.state);
  const key = useSyncExternalStore(noStore, () => (isHub ? hubKey() : null));
  if (!isHub) return undefined;
  if (!key) return "This browser has no key to this hub. Open the link that `agents hub link` gave on its computer.";
  return state === "refused" ? "This browser's key no longer works. Make a new link on the hub's computer: agents hub link" : undefined;
}
