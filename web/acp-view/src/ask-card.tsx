// The permission card: what an agent asks leave to do, in plain words (src/permission-ask.ts),
// with its options. The chat view shows it under the conversation; a project's or thread's page
// shows the same card in its flow, from the ask its record keeps (record-view.tsx).
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { askWords } from "../../../src/permission-ask";
import { PointerMoves } from "./ask-hold";
import { commandKey, isMac, keyNames } from "./keys";
import { feel } from "./phone";
import type { PermissionRequest } from "./session-state";
import { shortPath } from "./turns";

/** The pointer's real moves in this page (ask-hold.ts), noted before any card hears of them. */
export const POINTER = new PointerMoves();
if (typeof window !== "undefined") {
  for (const type of ["pointermove", "pointerdown"] as const) {
    window.addEventListener(type, (event) => { POINTER.note({ x: event.clientX, y: event.clientY }, type === "pointerdown" && event.pointerType === "touch"); }, true);
  }
}

function optionLabel(option: PermissionRequest["options"][number], agentName: string, call: PermissionRequest["toolCall"]): ReactNode {
  // The ways out of a plan are levels, each by its own name.
  if (call.kind === "switch_mode") return option.name;
  switch (option.kind) {
    case "allow_once": return "Yes";
    // Its name says exactly what it covers (approvals/always-rule.ts).
    case "allow_always": return option.name;
    case "reject_once": return `No, and tell ${agentName} what to do instead`;
    case "reject_always": return "No, never";
    default: return option.name;
  }
}

/** One permission card. `answer` takes the option picked (null: refused without one); `inline`
 *  draws it as part of a page's text, without the card's box. */
export function AskCard({ request, agentName, answer, focused, cwd, onClicked, gitSummary, inline = false }: {
  request: PermissionRequest; agentName: string; answer: (optionId: string | null) => void; focused: boolean; cwd: string;
  onClicked?: () => void; gitSummary?: (command: string) => Promise<string | null>; inline?: boolean;
}) {
  const [selected, setSelected] = useState(0);
  // What the keyboard chose: the pointer's choice goes back to it as it leaves.
  const keyboardChoice = useRef(0);
  const card = useRef<HTMLDivElement>(null);
  const placed = useRef({ top: NaN, moves: POINTER.count });
  useLayoutEffect(() => {
    const top = Math.round(card.current?.getBoundingClientRect().top ?? 0);
    if (top !== placed.current.top) placed.current = { top, moves: POINTER.count };
  });
  // A choice answers to the pointer only once it moved since the card took this place.
  const pointerChose = () => POINTER.count > placed.current.moves;
  const isPlan = request.toolCall.kind === "switch_mode";
  const words = askWords(request.toolCall, agentName, (path) => shortPath(path, cwd));
  const command = words.command;
  const question = request.app ? request.app.line : words.question;
  const detail = request.app ? request.app.detail : words.detail;
  const title = typeof request.toolCall.title === "string" ? request.toolCall.title : undefined;
  const reject = request.options.find((option) => option.kind === "reject_once") ?? request.options.find((option) => option.kind?.startsWith("reject"));
  const always = request.options.find((option) => option.kind === "allow_always");
  // For a git command, what it does in plain words, read from git (the view runs nothing).
  const [gitLine, setGitLine] = useState<string | null>(null);
  useEffect(() => {
    if (!command || !gitSummary || !/^\s*git\s/.test(command)) return;
    let live = true;
    gitSummary(command).then((summary) => { if (live) setGitLine(summary); }, () => {});
    return () => { live = false; };
  }, [command, gitSummary]);

  useEffect(() => {
    if (!focused) return;
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      const typing = target?.tagName === "TEXTAREA" && (target as HTMLTextAreaElement).value.length > 0;
      // The platform's command key with ⏎ chooses Always; any other with a modifier is not for here.
      const commandDown = commandKey(event);
      const other = isMac ? event.ctrlKey : event.metaKey;
      if (typing || (commandDown && event.key !== "Enter") || other || event.altKey) return;
      const digit = Number(event.key);
      if (Number.isInteger(digit) && digit >= 1 && digit <= request.options.length) {
        event.preventDefault();
        answer(request.options[digit - 1].optionId);
      } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        keyboardChoice.current = (selected + (event.key === "ArrowDown" ? 1 : request.options.length - 1)) % request.options.length;
        setSelected(keyboardChoice.current);
      } else if (event.key === "Enter" && commandDown && always) {
        event.preventDefault();
        answer(always.optionId);
      } else if (event.key === "Enter" && !event.shiftKey) {
        // ⏎ answers with the selected option, also from the field while it is empty.
        event.preventDefault();
        answer(request.options[selected].optionId);
      } else if (event.key === "Escape") {
        event.preventDefault();
        answer(reject?.optionId ?? null);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [focused, request, selected, answer, reject, always]);

  return (
    <div className={`ask${isPlan ? " plan" : ""}${inline ? " inline" : ""}`} role="alertdialog" aria-label={question} data-waits="" ref={card}>
      <span className="q">{question}</span>
      {detail && <span className={words.prose && !request.app ? "said" : "cmd"}>{detail}</span>}
      {command && title && title !== command && <span className="sub">{title}</span>}
      {gitLine && <span className="why">{gitLine}</span>}
      <div className="choices" onPointerLeave={() => { if (pointerChose()) setSelected(keyboardChoice.current); }}>
        {request.options.map((option, index) => (
          <button key={option.optionId} type="button" className={`choice${focused && index === selected ? " sel" : ""}`}
            onPointerMove={() => { if (pointerChose()) setSelected(index); }}
            onClick={(event) => {
              if (event.detail > 0 && !pointerChose()) return;
              feel("answer");
              onClicked?.();
              answer(option.optionId);
            }}>
            <span className="k2">{index + 1}</span><span className="lbl">{request.app ? option.name : optionLabel(option, agentName, request.toolCall)}</span>
            {/* Only the first card answers the keys, so only it shows them. */}
            <kbd>{!focused ? "" : index === selected ? "⏎" : option === always ? keyNames.commandEnter : option === reject ? "esc" : ""}</kbd>
          </button>
        ))}
      </div>
    </div>
  );
}
