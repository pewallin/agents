// What the agent may do without asking, under the field: its own level, and what the user always
// allows it in this project (or folder), each of which can be taken back (docs/approvals.md). The
// same chip and menu on a project's pages (record-view.tsx) and in an agent's own view (main.tsx).
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type RefObject } from "react";
import type { AllowedRow } from "../../../src/record-settings";
import { ApprovalsIcon } from "./chips";
import type { Choice } from "./session-options";

/** What is always allowed where this agent works, and how one of them is taken back. */
export interface AlwaysAllowed {
  /** The project's or the folder's name. */
  place: string;
  /** None until they are read (an agent's own view reads them as the menu opens). */
  rows?: AllowedRow[];
  forget: (id: string) => void;
}

/** The least room between a menu and the page's edges. */
const EDGE = 8;

/** Keeps a menu that stands over the field whole on the page: moved in from either side in a narrow
 *  pane, and scrolling what a low one has no room for. */
export function usePlacedWhole(menu: RefObject<HTMLElement | null>, open: unknown): void {
  useLayoutEffect(() => {
    if (!open || !menu.current || document.documentElement.hasAttribute("data-phone")) return;
    const element = menu.current;
    const place = () => {
      element.style.translate = element.style.maxHeight = "";
      const { left, right, bottom } = element.getBoundingClientRect();
      const over = Math.max(0, right - (document.documentElement.clientWidth - EDGE));
      const moved = Math.max(EDGE - left, -over);
      element.style.translate = left < EDGE || over > 0 ? `${moved}px` : "";
      element.style.maxHeight = `${bottom - EDGE}px`;
    };
    place();
    // Its own size changes too: a rule goes, a list in it folds out.
    const sized = new ResizeObserver(place);
    sized.observe(element);
    window.addEventListener("resize", place);
    return () => { sized.disconnect(); window.removeEventListener("resize", place); };
  }, [open, menu]);
}

/** "2 always allowed…", or that there is nothing. */
export const allowedLine = (rows: AllowedRow[]): string => (rows.length ? `${rows.length} always allowed…` : "Nothing always allowed");

/** The rules, each with Remove: in the chip's own card, or in the settings card under ⋯. */
export function AllowedList({ allowed }: { allowed: AlwaysAllowed }) {
  const rows = allowed.rows ?? [];
  return (
    <>
      {rows.length === 0 && <div className="allowed-none">Nothing always allowed</div>}
      {rows.map((row) => (
        <div className="allowed-row" key={row.id}>
          <span className="allowed-what">{row.code ? <code>{row.title}</code> : row.title}{row.detail && <small>{row.detail}</small>}</span>
          <button type="button" className="crumb-link" aria-label={`Remove ${row.title}`} onClick={() => allowed.forget(row.id)}>Remove</button>
        </div>
      ))}
    </>
  );
}

function Checked({ on }: { on: boolean }) {
  return <span className="check" aria-hidden="true">{on && <svg viewBox="0 0 10 10"><path d="M2 5.3l2 2 4-4.6" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" /></svg>}</span>;
}

/** The chip, its menu of levels, and the card of what is always allowed. `why`: the agent has no
 *  levels, and the menu says so over what is allowed. `loosest`: it asks about nothing, which the
 *  chip marks. */
export function ApprovalsMenu({ label = "Approvals", value, levels, why, loosest, icon = loosest, allowed, title, onLevel, onOpen, chip, folded, className = "" }: {
  label?: string; value?: string; levels: Choice[]; why?: string; loosest?: boolean; icon?: boolean; allowed?: AlwaysAllowed; title: string;
  onLevel: (value: string) => void; onOpen?: () => void; chip?: (element: HTMLElement | null) => void; folded?: boolean; className?: string;
}) {
  const [open, setOpen] = useState<"menu" | "allowed">();
  const box = useRef<HTMLSpanElement | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  const shown = useRef<HTMLDivElement>(null);
  const rows = allowed?.rows;
  usePlacedWhole(shown, open);
  useEffect(() => { if (folded) setOpen(undefined); }, [folded]);
  useEffect(() => {
    if (!open) return;
    // The chosen level has the keys as the menu opens; the card itself has them once it takes the menu's place.
    (open === "menu" ? shown.current?.querySelector<HTMLElement>("[aria-checked=true]") ?? shown.current : shown.current)?.focus({ preventScroll: true });
    const close = () => setOpen(undefined);
    const press = (event: MouseEvent) => { if (!box.current?.contains(event.target as Node)) close(); };
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape") { event.stopPropagation(); close(); button.current?.focus({ preventScroll: true }); } };
    document.addEventListener("mousedown", press);
    document.addEventListener("keydown", escape, true);
    window.addEventListener("blur", close);
    return () => { document.removeEventListener("mousedown", press); document.removeEventListener("keydown", escape, true); window.removeEventListener("blur", close); };
  }, [open]);
  const arrows = (event: ReactKeyboardEvent) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    const items = Array.from(shown.current?.querySelectorAll<HTMLElement>("button:not(:disabled)") ?? []);
    const at = items.indexOf(document.activeElement as HTMLElement);
    const step = event.key === "ArrowDown" ? 1 : -1;
    items[at < 0 ? (step > 0 ? 0 : items.length - 1) : (at + step + items.length) % items.length]?.focus();
  };
  const name = levels.find((level) => level.value === value)?.name ?? value;
  return (
    <span ref={(element) => { box.current = element; chip?.(element); }} className={`approvals-menu${folded ? " folded-chip" : ""}${className}`} aria-hidden={folded || undefined}>
      <button ref={button} type="button" className={`opt level allow${loosest ? " on" : ""}${open ? " open" : ""}`} aria-haspopup="menu" aria-expanded={Boolean(open)} tabIndex={folded ? -1 : undefined}
        aria-label={name ? `${label}: ${name}` : label} title={title}
        onClick={() => { if (!open) onOpen?.(); setOpen(open ? undefined : "menu"); }}>
        {icon && <ApprovalsIcon on={Boolean(loosest)} />}<span className="lb">{label}</span>{name && <span className="v">{name}</span>}
        <svg className="down" viewBox="0 0 10 10" aria-hidden="true"><path d="M2.5 4l2.5 2.5L7.5 4" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" /></svg>
      </button>
      {open === "menu" && (
        <div ref={shown} className="post-menu context-menu" role="menu" aria-label={label} tabIndex={-1} onKeyDown={arrows}>
          {levels.map((level) => (
            <button key={level.value} type="button" role="menuitemradio" aria-checked={level.value === value} className="check-row"
              onClick={() => { setOpen(undefined); button.current?.focus({ preventScroll: true }); if (level.value !== value) onLevel(level.value); }}>
              <Checked on={level.value === value} />{level.name}
            </button>
          ))}
          {why && <div className="menu-why">{why}</div>}
          {allowed && rows && <>
            {(levels.length > 0 || why) && <div className="menu-sep" role="separator" />}
            <button type="button" role="menuitem" className="check-row" disabled={rows.length === 0} onClick={() => setOpen("allowed")}><Checked on={false} />{allowedLine(rows)}</button>
          </>}
        </div>
      )}
      {open === "allowed" && allowed && (
        <div ref={shown} className="pop more-pop settings-card" role="dialog" aria-label={`Always allowed in ${allowed.place}`} tabIndex={-1}>
          <div className="gh">Always allowed in {allowed.place}</div>
          <AllowedList allowed={allowed} />
        </div>
      )}
    </span>
  );
}
