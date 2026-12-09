import { describe, expect, it } from "vitest";
import { learn, pullRequestAddress, PULL_REQUEST, repositoryOfLink } from "./pull-requests";

describe("pull requests written as names", () => {
  it("knows the ways agents write one", () => {
    for (const text of ["product-hub #17", "product-hub#17", "acme/product-hub#17"]) expect(PULL_REQUEST.test(text)).toBe(true);
    for (const text of ["product-hub", "#17", "product hub #17", "npm run build"]) expect(PULL_REQUEST.test(text)).toBe(false);
  });

  it("learns a repository from a link to one of its pull requests or issues", () => {
    expect(repositoryOfLink("https://github.com/acme/product-hub/pull/17")).toBe("acme/product-hub");
    expect(repositoryOfLink("https://github.com/acme/order-service/issues/4#issuecomment-1")).toBe("acme/order-service");
    expect(repositoryOfLink("https://github.com/acme/product-hub")).toBeUndefined();
    expect(repositoryOfLink("https://example.com/acme/product-hub/pull/17")).toBeUndefined();
  });

  it("links the one repository of that name, and none when two owners have one", () => {
    const repositories = new Map<string, string | null>();
    expect(learn(repositories, "acme/product-hub")).toBe(true);
    expect(learn(repositories, "acme/product-hub")).toBe(false);
    expect(pullRequestAddress("product-hub #18", repositories)).toBe("https://github.com/acme/product-hub/issues/18");
    expect(pullRequestAddress("Product-Hub#18", repositories)).toBe("https://github.com/acme/product-hub/issues/18");
    expect(pullRequestAddress("beryl/product-hub#18", repositories)).toBeUndefined();
    expect(pullRequestAddress("platform-tools #2", repositories)).toBeUndefined();
    learn(repositories, "beryl/product-hub");
    expect(pullRequestAddress("product-hub #18", repositories)).toBeUndefined();
  });
});
