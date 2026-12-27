// An agent's words where the user reads what they allow (docs/approvals.md). Pure.

/** An agent's text as the user is shown it: what would move the cursor, or hide or turn round what stands there, is shown
 *  as its code. */
export function shown(text: string): string {
  return text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (each) => (each === "\n" || each === "\t" ? each : `\\u{${each.codePointAt(0)!.toString(16)}}`));
}

export const line = (text: string) => shown(text).replace(/\s+/g, " ").trim();
