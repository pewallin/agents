import { expect, test } from "vitest";
import { threadsFolder } from "./thread-commands.js";

const view = (url: string) => Buffer.from(JSON.stringify({ surface: { web: { _0: { url: { _0: url } } } } })).toString("base64");

test("a Threads tab's view names its project's folder, any other view none", () => {
  expect(threadsFolder(view("agents-next-threads:/code/shop"))).toBe("/code/shop");
  expect(threadsFolder(view("http://127.0.0.1/threads"))).toBeUndefined();
  expect(threadsFolder("not base64 json")).toBeUndefined();
  expect(threadsFolder(undefined)).toBeUndefined();
});
