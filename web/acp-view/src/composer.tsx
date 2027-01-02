// The field a message is written in: one composer for an agent's ACP view and for a project's
// and a thread's page. What it holds (the text, pasted and dropped files, dictation) and how it
// behaves (it fits its text, a paste or a drop attaches, Backspace takes back the last file,
// Enter sends, Esc stops, the microphone dictates, Send turns into Stop while the agent works)
// live here once; each page brings what is its own: the chips in its row, its figures, what its
// keys do first (the ACP view's / commands and @ mentions) and where a message goes.
import { isHub } from "./hub-client";
import { FINGER, feel } from "./phone";
import { useEffect, useLayoutEffect, useRef, useState, type ChangeEvent, type ClipboardEvent, type Dispatch, type KeyboardEvent, type ReactNode, type RefObject, type SetStateAction, type SyntheticEvent } from "react";
import { APP_HANDLERS, appHandler } from "./bridge";
import { attachmentsFromURIs, fileURI, readAttachment, shownAttachments, type Attachment } from "./attachments";
import { PickChip } from "./chips";
import { flushSync } from "react-dom";
import { useFieldForm, type FieldForm } from "./field-form";
import { caretAfterPlacing, endingText, fieldHeight, followEdit, markedParts, placeSpoken, sendDuring, spokenMark, spotAt, useAppDictation, waitingSend, type DictationState, type SpokenMark, type SpokenSpot } from "./dictation";

/** The page is an agent's view on another computer than the app's (the app says `remote=1`): a
 *  file of the app's computer is no path for its agent, so a pasted file goes by its bytes, which
 *  the pane's host saves where the agent reads it. */
export const REMOTE_VIEW = typeof location !== "undefined" && new URLSearchParams(location.search).get("remote") === "1";

const IMAGE_FILE = /\.(png|jpe?g|gif|webp|heic|bmp|tiff?)$/i;

/** What the app reads of the pasteboard for a paste that came empty: its text, and its files or
 *  images as attachments. Nothing when the app does not answer. A remote view gets the files'
 *  bytes (`attached`), not their paths. */
export async function pasteFromApp(): Promise<{ text?: string; attachments: Attachment[]; notice?: string }> {
  const app = appHandler(APP_HANDLERS.pasteboard);
  if (!app) return { attachments: [] };
  try {
    const reply = (await app.postMessage({})) as {
      text?: string;
      files?: Array<{ name: string; path: string }>;
      attached?: Array<{ name: string; mimeType: string; data: string }>;
      images?: Array<{ name: string; mimeType: string; data: string }>;
      leftOut?: string[];
      largest?: number;
    } | undefined;
    const files: Attachment[] = (reply?.files ?? []).flatMap((file) => attachmentsFromURIs(fileURI(file.path)));
    const attached: Attachment[] = (reply?.attached ?? []).map((file, index) => {
      const image = file.mimeType.startsWith("image/") || IMAGE_FILE.test(file.name);
      return {
        id: `att-file-${Date.now()}-${index}`, name: file.name, kind: image ? "image" : "file", mimeType: file.mimeType, data: file.data,
        preview: image ? `data:${file.mimeType};base64,${file.data}` : undefined,
      } satisfies Attachment;
    });
    const images: Attachment[] = (reply?.images ?? []).map((image, index) => ({
      id: `att-paste-${Date.now()}-${index}`, name: image.name, kind: "image", mimeType: image.mimeType, data: image.data,
      preview: `data:${image.mimeType};base64,${image.data}`,
    }));
    const all = [...files, ...attached, ...images];
    // The text of a paste with files is mostly their names (a picked element's, its details
    // file's path).
    const notice = reply?.leftOut?.length ? leftOutLine({ tooBig: reply.leftOut, unread: [], largest: reply.largest ?? LARGEST_READ }) : undefined;
    return { ...(reply?.text && !all.length && !notice ? { text: reply.text } : {}), attachments: all, ...(notice ? { notice } : {}) };
  } catch {
    return { attachments: [] };
  }
}

/** What a paste into the field does: `files` attaches what it carries, `uris` attaches files it
 *  names by path (a file copied in Finder whose bytes the page was not handed), `app` asks the
 *  app for the pasteboard (the page got no text and no files: its process could not reach the
 *  pasteboard, which macOS refuses now and then, or WebKit kept a picture's bytes to itself), and
 *  `text` leaves it to the field. A `remote` view asks the app for files named by path, which
 *  hands it their bytes. Files with text but no file addresses ask the app too. */
export function pasteWay(paste: { files: number; types: string[]; uris: string }, remote = false): "files" | "uris" | "app" | "text" {
  if (paste.files > 0) return paste.types.includes("text/plain") && !paste.uris ? "app" : "files";
  if (attachmentsFromURIs(paste.uris).length > 0) return remote ? "app" : "uris";
  if (!paste.types.some((type) => type.startsWith("text/"))) return "app";
  return "text";
}

/** What a hub takes in one message (record-host/http.ts), and of one file (post.ts). */
const LARGEST_FILE = 20 * 1024 * 1024;
const LARGEST_TOGETHER = 34 * 1024 * 1024;

const heldBytes = (held: Array<{ data?: string }>) => held.reduce((sum, { data }) => sum + (data?.length ?? 0) * 0.75, 0);

/** Why files are not taken into the field: said before a phone sends them all that way for nothing. */
export function tooBigToSend(files: Array<{ name: string; size: number }>, held: Array<{ data?: string }> = []): string | undefined {
  const big = files.find((file) => file.size > LARGEST_FILE);
  if (big) return `Not attached: ${big.name} is bigger than 20 MB.`;
  const together = files.reduce((sum, file) => sum + file.size, 0) + heldBytes(held);
  return together > LARGEST_TOGETHER ? "Not attached: more than one message can carry. Send some of the files first." : undefined;
}

/** What the page reads of files itself, all of one message's together: past it a file goes by its
 *  path, which the app knows, so a big one is never held in the page or sent as one long request. */
const READ_TOGETHER = 20 * 1024 * 1024;
/** What is read all the same when a file has no path (dragged out of a browser, say). */
const LARGEST_READ = 100 * 1024 * 1024;

/** The app's word on the files of a paste, a drop or a pick: where each is, and the largest it takes
 *  (`largest`, only where they go to another computer). */
export interface AppFiles { files?: Array<{ name: string; path: string; size?: number }>; largest?: number }

/** Asks the app where the files of a paste, a drop or a pick are. Asked while the event is handled, when
 *  the pasteboard is still that paste's or that drag's. */
async function filesFromApp(from: "paste" | "drag" | "picked"): Promise<AppFiles | undefined> {
  try { return (await appHandler(APP_HANDLERS.pasteboard)?.postMessage({ files: from })) as AppFiles | undefined; } catch { return undefined; }
}

export interface LeftOut { tooBig: string[]; unread: string[]; largest: number }

/** What was not taken into the field, by name. */
export function leftOutLine({ tooBig, unread, largest }: LeftOut): string | undefined {
  const parts = [
    tooBig.length ? `${tooBig.join(", ")} ${tooBig.length > 1 ? "are" : "is"} bigger than ${Math.round(largest / 1024 / 1024)} MB` : "",
    unread.length ? `${unread.join(", ")} could not be read` : "",
  ].filter(Boolean);
  return parts.length ? `Not attached: ${parts.join("; ")}.` : undefined;
}

/** Files as attachments, in their order: read while `room` lasts, then by the path the app gives.
 *  One that cannot be taken is named and never costs the others their place. */
export async function takeFiles(files: File[], room: number, app: AppFiles | undefined): Promise<{ taken: Attachment[]; leftOut: LeftOut }> {
  const leftOut: LeftOut = { tooBig: [], unread: [], largest: app?.largest ?? LARGEST_READ };
  const known = [...(app?.files ?? [])];
  let read = 0;
  const taken = await Promise.all(files.map(async (file): Promise<Attachment | undefined> => {
    // The same name and size: an app that answers with something else on its pasteboard is not believed.
    const at = known.findIndex((each) => each.size === file.size && each.name.normalize() === file.name.normalize());
    const path = at < 0 ? undefined : known.splice(at, 1)[0].path;
    if (app?.largest !== undefined && file.size > app.largest) { leftOut.tooBig.push(file.name); return undefined; }
    const fits = read + file.size <= room;
    if (!fits && path) {
      const [named] = attachmentsFromURIs(fileURI(path));
      return { ...named, ...(file.type.startsWith("image/") ? { preview: URL.createObjectURL(file) } : {}) };
    }
    if (!fits && read + file.size > LARGEST_READ) { leftOut.tooBig.push(file.name); return undefined; }
    read += file.size;
    try { return await readAttachment(file); } catch { leftOut.unread.push(file.name); return undefined; }
  }));
  return { taken: taken.filter((each) => each !== undefined), leftOut };
}

export interface Composer {
  draft: string;
  setDraft: Dispatch<SetStateAction<string>>;
  attachments: Attachment[];
  setAttachments: Dispatch<SetStateAction<Attachment[]>>;
  input: RefObject<HTMLTextAreaElement | null>;
  /** A file is dragged over the page. */
  dropping: boolean;
  /** Files from a paste, a drop or a pick: read into the field, or named by path. */
  attach: (files: File[], uris: string, from?: "paste" | "drag" | "picked") => boolean;
  dictation: { available: boolean; state: DictationState; error: string | null; toggle: () => void };
  /** Send's arrow flies off as a message goes. */
  flying: boolean;
  fly: () => void;
  /** Text or files are in the field, or words are on their way into it. */
  ready: boolean;
  /** Send was pressed during a dictation: the message goes, with ⌥ as it was held, when its words
   *  are written down. */
  sending: { alt: boolean } | null;
  setSending: (sending: { alt: boolean } | null) => void;
  notice: (text: string) => void;
  /** The user changed the field's text (dictated words make way for it). */
  typed: (previous: string, next: string) => void;
  /** Dictated words not final yet, which stand dimmed. */
  mark: SpokenMark | null;
  /** One row or open (field-form.ts). */
  form: FieldForm;
}

/** Picks files or pictures, several at once (a phone offers its photos and its camera too): on a
 *  hub's page and in the computers' app, where a browser's list of downloads drags one at a time. */
function AttachButton({ composer }: { composer: Composer }) {
  const picker = useRef<HTMLInputElement>(null);
  return (
    <>
      <input ref={picker} type="file" multiple hidden onChange={(event) => { composer.attach([...(event.target.files ?? [])], "", "picked"); event.target.value = ""; }} />
      <button type="button" className="icon attach" title="Attach a file" aria-label="Attach a file" onClick={() => picker.current?.click()}>
        <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 3v10M3 8h10" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" /></svg>
      </button>
    </>
  );
}

/** The composer's state. `onNotice` says what went wrong with a file quietly above the field. */
export function useComposer({ draft, setDraft, onNotice }: {
  draft: string; setDraft: Dispatch<SetStateAction<string>>; onNotice: (text: string) => void;
}): Composer {
  const input = useRef<HTMLTextAreaElement>(null);
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [dropping, setDropping] = useState(false);
  const [flying, setFlying] = useState(false);
  const notice = useRef(onNotice);
  notice.current = onNotice;

  const attach = (files: File[], uris: string, from?: "paste" | "drag" | "picked") => {
    const tooBig = isHub ? tooBigToSend(files, attachments) : undefined;
    if (tooBig) { notice.current(tooBig); return true; }
    const named = files.length === 0 ? attachmentsFromURIs(uris) : [];
    if (named.length) setAttachments((current) => [...current, ...named]);
    if (files.length === 0) return named.length > 0;
    const room = Math.max(0, READ_TOGETHER - heldBytes(attachments));
    const paths = from && files.reduce((sum, file) => sum + file.size, 0) > room ? filesFromApp(from) : Promise.resolve(undefined);
    void paths.then((app) => takeFiles(files, isHub ? Infinity : room, app)).then(({ taken, leftOut }) => {
      if (taken.length) setAttachments((current) => [...current, ...taken]);
      const line = leftOutLine(leftOut);
      if (line) notice.current(line);
    });
    input.current?.focus();
    return true;
  };
  const attachRef = useRef(attach);
  attachRef.current = attach;

  // A file dropped anywhere on the page goes into the field (a drop the page let through would
  // open the file in its place). A chip dragged within the page is a link, not a drop to take.
  useEffect(() => {
    const carries = (event: DragEvent) => {
      const types = [...(event.dataTransfer?.types ?? [])];
      return types.includes("Files") || types.includes("text/uri-list");
    };
    let leaveTimer: ReturnType<typeof setTimeout> | undefined;
    const over = (event: DragEvent) => {
      if (!carries(event)) return;
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
      clearTimeout(leaveTimer);
      setDropping(true);
    };
    const leave = () => { clearTimeout(leaveTimer); leaveTimer = setTimeout(() => setDropping(false), 80); };
    const drop = (event: DragEvent) => {
      setDropping(false);
      if (!carries(event) || !event.dataTransfer) return;
      event.preventDefault();
      attachRef.current([...event.dataTransfer.files], event.dataTransfer.getData("text/uri-list"), "drag");
    };
    window.addEventListener("dragover", over);
    window.addEventListener("dragleave", leave);
    window.addEventListener("drop", drop);
    return () => { window.removeEventListener("dragover", over); window.removeEventListener("dragleave", leave); window.removeEventListener("drop", drop); clearTimeout(leaveTimer); };
  }, []);

  // Voice: the words go in where the caret is, the text around them kept. With a provider that
  // streams they show while they are spoken and the final text (a pass over the whole recording)
  // replaces them in one go, the field holding its height; otherwise the whole text comes when it
  // stops. The caret moves with the words when it was at them.
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const caret = useRef<number | null>(null);
  useEffect(() => {
    const note = () => {
      const element = input.current;
      if (element && document.activeElement === element) caret.current = element.selectionEnd;
    };
    document.addEventListener("selectionchange", note);
    return () => document.removeEventListener("selectionchange", note);
  }, []);
  const spot = useRef<SpokenSpot | null>(null);
  const spoken = useRef("");
  const heldHeight = useRef(0);
  // The words not final yet stand dimmed; the final text takes their place dimmed too and turns
  // the field's colour over duration-fast, after which the mark goes.
  const [mark, setMark] = useState<SpokenMark | null>(null);
  const markTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(markTimer.current), []);
  const place = (text: string, settle: boolean) => {
    const current = spot.current;
    if (!current) return;
    spoken.current = text;
    const element = input.current;
    const focused = element !== null && document.activeElement === element;
    const placed = placeSpoken(draftRef.current, current, text);
    spot.current = settle ? null : placed.spot;
    const at = caretAfterPlacing(focused ? element.selectionEnd : caret.current ?? draftRef.current.length, current, placed.caret, placed.spot);
    draftRef.current = placed.draft;
    if (settle && element && current.placed) heldHeight.current = parseFloat(element.style.height) || 0;
    // The field takes the text and the caret in one go, so the caret never flashes at the end.
    clearTimeout(markTimer.current);
    flushSync(() => {
      setDraft(placed.draft);
      setMark(settle && !current.placed ? null : spokenMark(placed.spot, settle));
    });
    if (settle) markTimer.current = setTimeout(() => setMark(null), 160);
    caret.current = at;
    if (element && focused) element.setSelectionRange(at, at);
    // Not on a phone: its keyboard would come up over what is read.
    if (element && settle && !focused && !FINGER) {
      element.focus();
      element.setSelectionRange(at, at);
    }
  };
  const dictation = useAppDictation({
    onStart: () => {
      spoken.current = "";
      spot.current = spotAt(draftRef.current, caret.current);
      clearTimeout(markTimer.current);
      setMark(null);
    },
    onLive: (text) => place(text, false),
    onEnd: (text) => {
      if (text !== undefined && spot.current) place(endingText(text, spoken.current, spot.current), true);
      else setMark(null);
      spot.current = null;
    },
  });
  const [sending, setSending] = useState<{ alt: boolean } | null>(null);
  // A finger has no hover for the microphone's tooltip; a message that waited says it itself.
  useEffect(() => {
    if (FINGER && dictation.error && !sending) notice.current(dictation.error);
  }, [dictation.error]);
  const typed = (previous: string, next: string) => {
    // Still writing: the message is not done after all, and waits for another Send.
    setSending(null);
    heldHeight.current = 0;
    if (spot.current) spot.current = followEdit(previous, next, spot.current, spoken.current);
    clearTimeout(markTimer.current);
    setMark(spokenMark(spot.current));
  };

  const form = useFieldForm(input, { text: draft !== "", files: attachments.length > 0, dictating: dictation.state !== "idle" || sending !== null });

  // The field fits its text after every change: typing, a paste, a cut or undo, and the clear
  // after sending, and in the other form, where its lines have another width. Up to 40% of the
  // page, then it scrolls inside; empty, it is one line again.
  useLayoutEffect(() => {
    const element = input.current;
    if (!element) return;
    if (!draft) heldHeight.current = 0;
    element.style.height = "auto";
    const limit = Math.max(80, Math.round(window.innerHeight * 0.4));
    element.style.height = `${fieldHeight(element.scrollHeight, limit, heldHeight.current)}px`;
    element.style.overflowY = element.scrollHeight > limit ? "auto" : "hidden";
  }, [draft, form.slim]);

  const flyTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(flyTimer.current), []);
  const fly = () => {
    setFlying(true);
    clearTimeout(flyTimer.current);
    flyTimer.current = setTimeout(() => setFlying(false), 360);
  };

  return {
    draft, setDraft, attachments, setAttachments, input, dropping, attach, dictation, flying, fly, typed, mark, sending, setSending, form,
    notice: onNotice,
    ready: Boolean(draft.trim()) || attachments.length > 0 || dictation.state !== "idle",
  };
}

/** Files pasted or dropped into the field, waiting to go with the message. */
export function FieldAttachments({ attachments, remove }: { attachments: Attachment[]; remove: (id: string) => void }) {
  if (attachments.length === 0) return null;
  return (
    <div className="attachments">
      {shownAttachments(attachments).map((shown) => {
        // A picked element's two files are one chip, and go together.
        if ("pick" in shown) {
          const { name, details, picture } = shown.pick;
          return <PickChip key={details.id} name={name} picture={picture} title={details.path ?? details.name}
            onRemove={() => { remove(details.id); if (picture) remove(picture.id); }} />;
        }
        const attachment = shown.single;
        return (
          // A picture is its thumbnail alone, its name in the tooltip (Peter, 2026-12-05: "Pasted
          // image.png" says nothing); another file keeps its name.
          <span key={attachment.id} className={`att ${attachment.kind}${attachment.preview ? " pic" : ""}`} title={attachment.path ?? attachment.name}>
            {attachment.preview
              ? <img src={attachment.preview} alt={attachment.name} />
              : <svg viewBox="0 0 14 14" aria-hidden="true"><path d="M4 1.8h4l2.5 2.5v7.9H4z M8 1.8v2.5h2.5" fill="none" stroke="currentColor" strokeWidth="1.1" strokeLinejoin="round" /></svg>}
            {!attachment.preview && <span className="nm">{attachment.name}</span>}
            <button type="button" className="qx" aria-label={`Remove ${attachment.name}`} onClick={() => remove(attachment.id)}>
              <svg viewBox="0 0 10 10" aria-hidden="true"><path d="M2.5 2.5l5 5M7.5 2.5l-5 5" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" /></svg>
            </button>
          </span>
        );
      })}
    </div>
  );
}

/** The field's microphone, in a page shown in the app: a click (or ⇧⌘M) records, again writes it
 *  down. When a message waits for the words, Send shows the wait in its place. */
export function MicButton({ dictation, sending }: { dictation: Composer["dictation"]; sending: boolean }) {
  if (!dictation.available) return null;
  return (
    <button className={`icon mic${dictation.state === "recording" ? " rec" : ""}${dictation.error ? " failed" : ""}`} type="button"
      aria-label={dictation.state === "recording" ? "Stop dictating" : "Dictate"}
      title={dictation.error ?? (dictation.state === "recording" ? "Stop dictating (⇧⌘M)" : dictation.state === "transcribing" ? "Writing it down…" : "Dictate (⇧⌘M)")}
      disabled={dictation.state === "transcribing"}
      onClick={dictation.toggle}>
      {dictation.state === "transcribing" && !sending
        ? <span className="mic-wait" aria-hidden="true" />
        : <svg viewBox="0 0 14 14" aria-hidden="true"><rect x="5" y="1.6" width="4" height="7" rx="2" fill={dictation.state === "recording" ? "currentColor" : "none"} stroke="currentColor" strokeWidth="1.3" /><path d="M3 6.8a4 4 0 0 0 8 0M7 10.8v1.8" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" /></svg>}
    </button>
  );
}

/** A press on Send or Stop leaves the field the focus it has: without it a phone's keyboard starts
 *  down and comes up again as the page is drawn for what was sent (seen 2027-01-02, from far up). */
const keepsField = (event: React.MouseEvent) => event.preventDefault();

/** Send, which turns into Stop while the agent works and nothing is in the field. */
export function SendOrStop({ composer, busy, label, title, onStop, onHold }: { composer: Composer; busy: boolean; label: string; title?: string; onStop: () => void; onHold?: () => void }) {
  const hold = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const held = useRef(false);
  useEffect(() => () => clearTimeout(hold.current), []);
  if (busy && !composer.ready) {
    return (
      <button className="go stop" type="button" aria-label="Stop" title="Stop the turn (esc)" onMouseDown={keepsField} onClick={onStop}>
        <svg viewBox="0 0 14 14" aria-hidden="true"><rect x="3" y="3" width="8" height="8" rx="1.6" fill="currentColor" /></svg>
      </button>
    );
  }
  if (composer.sending) {
    return (
      <button className="go" type="submit" aria-label="Sending" title="Sends when your words are written down" disabled>
        <span className="mic-wait" aria-hidden="true" />
      </button>
    );
  }
  return (
    <button className={`go${composer.ready ? "" : " off"}${composer.flying ? " fly" : ""}`} type="submit" aria-label={label} title={title} disabled={!composer.ready && !composer.flying}
      onPointerDown={() => { held.current = false; if (onHold) hold.current = setTimeout(() => { held.current = true; onHold(); }, 420); }}
      onPointerUp={() => clearTimeout(hold.current)} onPointerCancel={() => clearTimeout(hold.current)} onMouseDown={keepsField}
      onClick={(event) => { if (held.current) event.preventDefault(); }}>
      <svg viewBox="0 0 14 14" aria-hidden="true"><path d="M7 11.5v-9M3 6.5l4-4 4 4" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" /></svg>
    </button>
  );
}

/** The composer's box: files waiting, the field, and its row (the page's chips, the microphone,
 *  the page's figures, Send or Stop). What the keys do while the agent works is said above the
 *  box, never in the row, where it would stand on the chips. */
export function ComposerBox({ composer, placeholder, className, busy, sendLabel, altLabel, keys, canStop, onSubmit, onStop, onChange, onSelect, onKeyDown, leading, chips, figures }: {
  composer: Composer;
  placeholder: string;
  /** More classes for the box (`answering`). */
  className?: string;
  /** The agent works: Send turns into Stop while the field is empty. */
  busy: boolean;
  sendLabel: string;
  /** What ⌥ makes of Send while the agent works; on a phone a long press on Send offers it. */
  altLabel?: string;
  /** What the keys do now, Send's tooltip in the one-row field, which has no line for them. */
  keys?: string;
  /** Esc stops the turn (not while the agent asks something the page shows). */
  canStop: boolean;
  /** Enter (or Send) with ⌥ held or not: each page says what ⌥ does. */
  onSubmit: (alt: boolean) => void;
  onStop: () => void;
  /** Called after the field took the new text. */
  onChange?: (event: ChangeEvent<HTMLTextAreaElement>) => void;
  onSelect?: (event: SyntheticEvent<HTMLTextAreaElement>) => void;
  /** The page's keys first: one it handles calls preventDefault. */
  onKeyDown?: (event: KeyboardEvent<HTMLTextAreaElement>) => void;
  /** Before the field, in the box (a compact page's way to its threads). */
  leading?: ReactNode;
  chips?: ReactNode;
  figures?: ReactNode;
}) {
  const { draft, setDraft, attachments, setAttachments, input, attach, dictation, sending, setSending, form } = composer;
  // Send during a dictation does what a click on the microphone does, and the message goes with
  // the words as they were written down (Peter, 2026-12-22).
  const submit = (alt: boolean) => {
    const what = sendDuring(dictation.state, sending !== null);
    if (composer.ready && !sending) feel("send");
    if (what === "send") { onSubmit(alt); return; }
    if (sending) return;
    setSending({ alt });
    if (what === "stop") dictation.toggle();
  };
  const [offersAlt, setOffersAlt] = useState(false);
  useEffect(() => {
    if (!offersAlt) return;
    const close = (event: Event) => { if (!(event.target as Element | null)?.closest?.(".hold-pop")) setOffersAlt(false); };
    document.addEventListener("pointerdown", close, true);
    return () => document.removeEventListener("pointerdown", close, true);
  }, [offersAlt]);
  // Before the page is drawn, so the final text is never seen in the field on its way out.
  useLayoutEffect(() => {
    if (!sending) return;
    const what = waitingSend(dictation.state, dictation.error);
    if (what === "wait") return;
    setSending(null);
    if (what === "send") onSubmit(sending.alt);
    else composer.notice(`Not sent: ${dictation.error}`);
  }, [sending, dictation.state, dictation.error]);
  // The words not final yet, drawn dimmed on a copy of the field's text behind it while the
  // field's own text is clear (a textarea colours all its text alike); its caret stays.
  const parts = markedParts(draft, composer.mark);
  const mirror = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (mirror.current && input.current) mirror.current.scrollTop = input.current.scrollTop;
  });
  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const data = event.clipboardData;
    const files = [...data.files];
    const uris = data.getData("text/uri-list");
    const way = pasteWay({ files: files.length, types: [...data.types], uris }, REMOTE_VIEW);
    if (way === "text") return;
    event.preventDefault();
    if (way === "files" || way === "uris") { attach(files, uris, "paste"); return; }
    void pasteFromApp().then((pasted) => {
      if (pasted.text) setDraft((current) => current + pasted.text);
      if (pasted.attachments.length) setAttachments((current) => [...current, ...pasted.attachments]);
      if (pasted.notice) composer.notice(pasted.notice);
    });
  };
  return (
    <form className={`box${form.slim ? " slim" : ""}${form.turning ? ` ${form.turning}` : ""}${composer.dropping ? " dropping" : ""}${className ? ` ${className}` : ""}`}
      onSubmit={(event) => { event.preventDefault(); submit(false); }}
      // Beside its buttons the one row is all field, and it is the click itself that brings a phone's keyboard.
      onClick={(event) => { if (form.slim && !(event.target as Element).closest("button, a, label, select, input, textarea, .pop, .attachments")) input.current?.focus(); }}>
      <FieldAttachments attachments={attachments} remove={(id) => setAttachments((current) => current.filter((entry) => entry.id !== id))} />
      {leading}
      <div className="field">
      {parts && (
        <div ref={mirror} className="spoken-mirror" aria-hidden="true">
          {parts[0]}<span className={`spoken${composer.mark?.done ? " done" : ""}`}>{parts[1]}</span>{parts[2]}{"\u200b"}
        </div>
      )}
      <textarea
        ref={input}
        className={`input${parts ? " masked" : ""}`}
        value={draft}
        rows={1}
        placeholder={placeholder}
        onChange={(event) => { composer.typed(draft, event.target.value); setDraft(event.target.value); onChange?.(event); }}
        onSelect={onSelect}
        onScroll={(event) => { if (mirror.current) mirror.current.scrollTop = event.currentTarget.scrollTop; }}
        onPaste={onPaste}
        onKeyDown={(event) => {
          onKeyDown?.(event);
          if (event.defaultPrevented) return;
          if (event.key === "Backspace" && !draft && attachments.length > 0) {
            event.preventDefault();
            setAttachments((current) => current.slice(0, -1));
          } else if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing && (!FINGER || event.metaKey)) {
            event.preventDefault();
            submit(event.altKey);
          } else if (event.key === "Escape" && busy && canStop) {
            event.preventDefault();
            onStop();
          }
        }}
      />
      </div>
      <div className="row">
        {(isHub || appHandler(APP_HANDLERS.pasteboard)) && <AttachButton composer={composer} />}
        {chips}
        <span className="sp" />
        <MicButton dictation={dictation} sending={sending !== null} />
        {figures}
        <SendOrStop composer={composer} busy={busy} label={sendLabel} title={form.slim ? keys : undefined} onStop={onStop} onHold={FINGER && altLabel ? () => { feel("hold"); setOffersAlt(true); } : undefined} />
        {offersAlt && altLabel && (
          <div className="pop hold-pop"><button type="button" className="it" onClick={() => { setOffersAlt(false); submit(true); }}>{altLabel}</button></div>
        )}
      </div>
    </form>
  );
}
