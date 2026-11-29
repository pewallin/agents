import { expect, test } from "vitest";
import { ordinarySession, threadsFolder } from "./thread-commands.js";

const view = (url: string) => Buffer.from(JSON.stringify({ surface: { web: { _0: { url: { _0: url } } } } })).toString("base64");

test("a Threads tab's view names its project's folder, any other view none", () => {
  expect(threadsFolder(view("agents-next-threads:/code/shop"))).toBe("/code/shop");
  expect(threadsFolder(view("http://127.0.0.1/threads"))).toBeUndefined();
  expect(threadsFolder("not base64 json")).toBeUndefined();
  expect(threadsFolder(undefined)).toBeUndefined();
});

test("a reopened coordinator's window stays in a session of the user's, not the app's control session", () => {
  const listing = "%7\t_agents_next_control_42\t\n%7\tagents\t\n%8\tshop · parked\t1";
  expect(ordinarySession(listing, "%7")).toBe("agents");
  expect(ordinarySession(listing, "%8")).toBeUndefined();
  expect(ordinarySession("", "%7")).toBeUndefined();
});
