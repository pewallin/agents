import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// A spinner turns by animating `transform`. A static `transform` on the same element is what the
// animation starts from, and when its functions differ from the keyframe's (translateY against
// rotate) the browser goes between them as matrices: rotate(360deg) is no turn at all, so the mark
// slid a pixel and jumped back instead of spinning (the plan's step under way, 2026-12-21).
const css = readFileSync(new URL("./view.css", import.meta.url), "utf8");

type Rule = { selector: string; body: string };

function rules(text: string): Rule[] {
  const out: Rule[] = [];
  const plain = text.replace(/\/\*[\s\S]*?\*\//g, "");
  const walk = (block: string) => {
    let at = 0;
    while (at < block.length) {
      const open = block.indexOf("{", at);
      if (open < 0) break;
      const head = block.slice(at, open).trim();
      let depth = 1;
      let end = open + 1;
      while (end < block.length && depth > 0) {
        if (block[end] === "{") depth += 1;
        else if (block[end] === "}") depth -= 1;
        end += 1;
      }
      const body = block.slice(open + 1, end - 1);
      if (head.startsWith("@keyframes")) out.push({ selector: head, body });
      else if (head.startsWith("@")) walk(body);
      else out.push({ selector: head, body });
      at = end;
    }
  };
  walk(plain);
  return out;
}

/** The classes of each selector's last compound: the element the rule styles. */
function subjects(selector: string): string[][] {
  return selector.split(",").map((part) => {
    const last = part.trim().split(/[\s>+~]+/).pop() ?? "";
    return [...last.matchAll(/\.([\w-]+)/g)].map((match) => match[1]);
  });
}

describe("spinners", () => {
  const all = rules(css);
  const turning = new Set(all
    .filter((rule) => rule.selector.startsWith("@keyframes") && /\btransform\s*:/.test(rule.body))
    .map((rule) => rule.selector.replace("@keyframes", "").trim()));
  const animationOf = (body: string) => /(?:^|;)\s*animation(?:-name)?\s*:\s*([^;]+)/.exec(body)?.[1] ?? "";
  const spun = all.filter((rule) => !rule.selector.startsWith("@") && animationOf(rule.body).split(/[\s,]+/).some((name) => turning.has(name)));

  it("has the spinners this guards", () => {
    expect(spun.map((rule) => rule.selector)).toEqual(expect.arrayContaining([".pl-mark.now.spin", ".wk-mark.spin"]));
  });

  it("puts no static transform on an element that spins", () => {
    const spinning = spun.flatMap((rule) => subjects(rule.selector));
    const clashes = all.filter((rule) => {
      if (rule.selector.startsWith("@") || !/(?:^|;)\s*transform\s*:/.test(rule.body)) return false;
      // A rule that stops the animation may set any transform.
      if (/animation\s*:\s*none/.test(rule.body)) return false;
      return subjects(rule.selector).some((classes) => classes.length > 0 && spinning.some((marks) => classes.some((name) => marks.includes(name))));
    });
    expect(clashes.map((rule) => rule.selector)).toEqual([]);
  });
});
