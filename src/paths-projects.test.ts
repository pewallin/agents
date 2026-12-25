import { describe, expect, it } from "vitest";
import { getProgramsDir } from "./paths.js";

describe("the projects folder", () => {
  it("is the shared home's, or a private instance's own (it never acts on the user's projects)", () => {
    expect(getProgramsDir({ HOME: "/Users/me" })).toBe("/Users/me/.local/share/agents-next/projects");
    expect(getProgramsDir({ HOME: "/Users/me", AGENTS_PROJECTS_DIR: "/tmp/eval8/projects" })).toBe("/tmp/eval8/projects");
    expect(getProgramsDir({ HOME: "/Users/me", AGENTS_PROJECTS_DIR: "  " })).toBe("/Users/me/.local/share/agents-next/projects");
    expect(getProgramsDir({ HOME: "/Users/me", AGENTS_PRODUCT_DIRNAME: "agents-logintest" })).toBe("/Users/me/.local/share/agents-logintest/projects");
    expect(getProgramsDir({ HOME: "/Users/me", AGENTS_PRODUCT_DIRNAME: "agents-next" })).toBe("/Users/me/.local/share/agents-next/projects");
  });
});
