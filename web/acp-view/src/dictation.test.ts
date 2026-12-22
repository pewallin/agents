import { describe, expect, it } from "vitest";
import { caretAfterPlacing, endingText, fieldHeight, followEdit, markedParts, placeSpoken, sendDuring, spokenMark, spotAt, waitingSend } from "./dictation";

describe("dictation into the field", () => {
  it("goes in at the caret, a space joining it to the text around", () => {
    expect(placeSpoken("", spotAt("", null), " Fix the build ").draft).toBe("Fix the build");
    expect(placeSpoken("Look at", spotAt("Look at", null), "the tests").draft).toBe("Look at the tests");
    expect(placeSpoken("First line\n", spotAt("First line\n", null), "second").draft).toBe("First line\nsecond");
    expect(placeSpoken("Keep", spotAt("Keep", null), "  ").draft).toBe("Keep");
    const middle = placeSpoken("Look at please", spotAt("Look at please", 7), "the tests");
    expect(middle.draft).toBe("Look at the tests please");
    expect(middle.caret).toBe("Look at the tests".length);
    expect(placeSpoken("x", spotAt("x", 0), "Before").draft).toBe("Before x");
  });

  it("replaces the words said so far as more come, the text around kept", () => {
    let spot = spotAt("Look at please", 7);
    let draft = "Look at please";
    for (const said of ["the", "the test", "the tests", "The tests."]) {
      const placed = placeSpoken(draft, spot, said);
      draft = placed.draft;
      spot = placed.spot;
    }
    expect(draft).toBe("Look at The tests. please");
  });

  it("moves the caret with the words when it was at them, and along when it was after", () => {
    const spot = spotAt("ab cd", 2);
    const placed = placeSpoken("ab cd", spot, "xyz");
    expect(placed.draft).toBe("ab xyz cd");
    expect(caretAfterPlacing(2, spot, placed.caret, placed.spot)).toBe(6);
    expect(caretAfterPlacing(1, spot, placed.caret, placed.spot)).toBe(1);
    expect(caretAfterPlacing(5, spot, placed.caret, placed.spot)).toBe(9);
  });

  it("follows an edit before the words, and leaves them be for one after", () => {
    const first = placeSpoken("one two", spotAt("one two", 3), "spoken");
    expect(first.draft).toBe("one spoken two");
    const typedBefore = "ONE! spoken two";
    const moved = followEdit(first.draft, "ONE!" + first.draft.slice(3), first.spot, "spoken");
    expect(moved.start).toBe(4);
    expect(placeSpoken(typedBefore, moved, "spoken more").draft).toBe("ONE! spoken more two");
    const after = followEdit(first.draft, first.draft + "!", first.spot, "spoken");
    expect(after).toEqual(first.spot);
  });

  it("settles the words an edit touched, and goes on where the edit ended", () => {
    const first = placeSpoken("", spotAt("", 0), "fix the bild");
    expect(first.draft).toBe("fix the bild");
    const corrected = "fix the build";
    const spot = followEdit(first.draft, corrected, first.spot, "fix the bild");
    expect(spot).toEqual({ start: corrected.length, placed: "", consumed: 3 });
    expect(placeSpoken(corrected, spot, "fix the bild and the tests").draft).toBe("fix the build and the tests");
  });

  it("puts the typed text first when typed at the caret before any word came", () => {
    const spot = followEdit("", "Hi", spotAt("", 0), "");
    expect(placeSpoken("Hi", spot, "there").draft).toBe("Hi there");
  });
});

describe("the end of a dictation", () => {
  it("replaces the live words with the final text of the whole recording", () => {
    let spot = spotAt("Look at", null);
    let draft = "Look at";
    for (const said of ["the", "the test pussar"]) {
      const placed = placeSpoken(draft, spot, said);
      draft = placed.draft;
      spot = placed.spot;
    }
    const ended = placeSpoken(draft, spot, endingText("the tests pass.", "the test pussar", spot));
    expect(ended.draft).toBe("Look at the tests pass.");
    expect(ended.caret).toBe(ended.draft.length);
  });

  it("keeps the live words once an edit of the user's settled some of them", () => {
    let spot = spotAt("", null);
    let draft = placeSpoken("", spot, "fix the bild").draft;
    spot = placeSpoken("", spot, "fix the bild").spot;
    const edited = "fix the build";
    spot = followEdit(draft, edited, spot, "fix the bild");
    draft = edited;
    const placed = placeSpoken(draft, spot, "fix the bild and run");
    draft = placed.draft;
    spot = placed.spot;
    const ended = placeSpoken(draft, spot, endingText("Fix the build, then run.", "fix the bild and run", spot));
    expect(ended.draft).toBe("fix the build and run");
  });

  it("holds the field's height when the final text is shorter, up to the limit", () => {
    expect(fieldHeight(40, 300, 60)).toBe(60);
    expect(fieldHeight(80, 300, 60)).toBe(80);
    expect(fieldHeight(500, 300, 0)).toBe(300);
    expect(fieldHeight(40, 300, 400)).toBe(300);
    expect(fieldHeight(40, 300, 0)).toBe(40);
  });

  it("marks the words not final yet, without the spaces that join them to the text around", () => {
    const placed = placeSpoken("Look at please", spotAt("Look at please", 7), "the tests");
    const mark = spokenMark(placed.spot);
    expect(mark).toEqual({ start: 8, end: 17, done: false });
    expect(markedParts(placed.draft, mark)).toEqual(["Look at ", "the tests", " please"]);
    expect(spokenMark(placed.spot, true)?.done).toBe(true);
    expect(spokenMark(spotAt("x", null))).toBeNull();
    expect(spokenMark(null)).toBeNull();
  });

  it("drops the mark once the field no longer holds it", () => {
    expect(markedParts("", { start: 0, end: 4, done: false })).toBeNull();
    expect(markedParts("abc", null)).toBeNull();
  });

  it("moves the mark with an edit before the words, and drops it once an edit settled them", () => {
    const placed = placeSpoken("ab", spotAt("ab", null), "hello there");
    const moved = followEdit(placed.draft, "abc hello there", placed.spot, "hello there");
    expect(markedParts("abc hello there", spokenMark(moved))).toEqual(["abc ", "hello there", ""]);
    const touched = followEdit(placed.draft, "ab hellothere", placed.spot, "hello there");
    expect(spokenMark(touched)).toBeNull();
  });
});

describe("Send during a dictation", () => {
  it("closes the microphone and waits for the words", () => {
    expect(sendDuring("idle", false)).toBe("send");
    expect(sendDuring("recording", false)).toBe("stop");
    expect(sendDuring("transcribing", false)).toBe("wait");
  });

  it("asks once, however often Send is pressed", () => {
    expect(sendDuring("recording", true)).toBe("wait");
    expect(sendDuring("transcribing", true)).toBe("wait");
  });

  it("goes when the words are written down, and stays in the field when they could not be", () => {
    expect(waitingSend("recording", null)).toBe("wait");
    expect(waitingSend("transcribing", null)).toBe("wait");
    expect(waitingSend("idle", null)).toBe("send");
    expect(waitingSend("idle", "OpenAI did not answer.")).toBe("keep");
  });
});
