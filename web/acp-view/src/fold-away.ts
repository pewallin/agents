// A line that goes from a record page (Undo or Purge on a deleted message's line) folds shut first.

/** The row of `inside` folds shut, its gap too, over duration-fast, ease-out, before `then` runs:
 *  a line that goes (Undo, Purge on a deleted message's line) closes up instead of the page
 *  jumping by its height (Peter's rule: nothing jumps). A row still there a while later (what
 *  `then` asked for failed) opens again. */
export function foldAway(inside: HTMLElement, then: () => void, { reduce = () => matchMedia("(prefers-reduced-motion: reduce)").matches } = {}): void {
  const row = inside.closest<HTMLElement>(".record-item");
  if (!row || reduce()) { then(); return; }
  if (row.classList.contains("folding")) return;
  const gap = parseFloat(getComputedStyle(row.parentElement ?? row).rowGap) || 0;
  row.style.height = `${row.offsetHeight}px`;
  row.classList.add("folding");
  void row.offsetHeight;
  row.style.height = "0px";
  row.style.marginTop = `${-gap}px`;
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    then();
    setTimeout(() => {
      if (!row.isConnected) return;
      row.classList.remove("folding");
      row.style.height = "";
      row.style.marginTop = "";
    }, 4000);
  };
  row.addEventListener("transitionend", (event) => { if (event.target === row) finish(); });
  setTimeout(finish, 200);
}
