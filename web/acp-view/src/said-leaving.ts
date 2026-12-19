// What a worker or coordinator last wrote while its turn ran (main.tsx LatestSaid) goes when the
// turn ends, and its post stays. It fades and folds away over the design system's quick motion instead of
// vanishing, so the post and the rows around it slide into place rather than jump (Peter,
// 2026-12-18: the text popped out when the post took its place, "väldigt ryckigt").
//
// The page draws from its record and its session, and either can drop the texts first, so this
// watches the page itself: a text the page takes out, and does not draw again elsewhere (a row
// that is drawn anew keeps its texts), is put back where it was as a copy that fades out. A post
// ends the text before it too: it fades as the post comes in.

/** The attribute the box of what the agent said carries: its Working block, the same wherever the page draws it. */
export const SAID_ID = "data-said-id";

/** The class of a copy that is fading away; the page's own row lookups pass over it. */
export const LEAVING = "leaving";

/** Whether a row or text the page took out leaves with a fade: it held said texts, and none of
 *  them is drawn anywhere on the page now. */
export function leavesWithFade(ids: readonly string[], drawn: (id: string) => boolean): boolean {
  return ids.length > 0 && !ids.some(drawn);
}

function saidIDs(element: Element): string[] {
  const ids = element.matches(`[${SAID_ID}]`) ? [element.getAttribute(SAID_ID)!] : [];
  element.querySelectorAll(`[${SAID_ID}]`).forEach((said) => ids.push(said.getAttribute(SAID_ID)!));
  return ids;
}

function reducedMotion(): boolean {
  return typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/** Puts a copy of `removed` back where it was in `parent` and fades and folds it away. */
function fadeAway(removed: Element, parent: Node, before: Node | null, after: Node | null) {
  const copy = removed.cloneNode(true) as HTMLElement;
  copy.classList.add(LEAVING);
  copy.removeAttribute("data-id");
  copy.setAttribute("aria-hidden", "true");
  copy.querySelectorAll(`[${SAID_ID}]`).forEach((said) => said.removeAttribute(SAID_ID));
  copy.removeAttribute(SAID_ID);
  if (before && before.parentNode === parent) parent.insertBefore(copy, before);
  else if (after && after.parentNode === parent) parent.insertBefore(copy, after.nextSibling);
  else if (!before && !after) parent.appendChild(copy);
  else return;
  const style = getComputedStyle(copy);
  copy.style.height = `${copy.getBoundingClientRect().height}px`;
  copy.style.marginTop = style.marginTop;
  copy.style.marginBottom = style.marginBottom;
  void copy.offsetHeight;
  copy.classList.add("gone");
  let done = false;
  const remove = () => {
    if (done) return;
    done = true;
    copy.remove();
  };
  copy.addEventListener("transitionend", (event) => { if (event.target === copy && event.propertyName === "height") remove(); });
  // Never left behind when no transition runs (a hidden page, reduced motion).
  setTimeout(remove, 400);
}

/** Watches a page's column: what it takes out of it that held said texts fades away in place. */
export function watchSaidLeaving(column: HTMLElement): () => void {
  const observer = new MutationObserver((records) => {
    if (reducedMotion()) return;
    const drawn = (id: string) => column.querySelector(`[${SAID_ID}="${CSS.escape(id)}"]`) !== null;
    for (const record of records) {
      if (!record.target.isConnected) continue;
      record.removedNodes.forEach((node) => {
        if (!(node instanceof Element) || node.classList.contains(LEAVING)) return;
        if (!leavesWithFade(saidIDs(node), drawn)) return;
        fadeAway(node, record.target, record.nextSibling, record.previousSibling);
      });
    }
  });
  observer.observe(column, { childList: true, subtree: true });
  return () => observer.disconnect();
}
