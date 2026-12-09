// Pull requests and issues an agent writes as `product-hub #17`, `product-hub#17` or
// `acme/product-hub#17`, often in backticks: links, never code (Peter, 2026-12-09). The page
// learns which GitHub repository a name stands for from the pull requests and issues it links;
// else the host looks for it among the folders' origins (pullRequestAddress in src/acp-peek.ts).

/** `name #N`, `name#N`, `owner/name#N` (PULL_REQUEST_PATTERN in the host). */
export const PULL_REQUEST = /^(?:([\w.-]+)\/)?([\w.-]+) ?#(\d+)$/;

/** The repository (`owner/name`) of a link to one of its pull requests or issues on GitHub. */
export function repositoryOfLink(href: string): string | undefined {
  const match = href.match(/^https?:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/(?:pull|issues)\/\d+/i);
  return match ? `${match[1]}/${match[2]}` : undefined;
}

/** Repositories by name (lower case): `owner/name`, or null when two owners have one of that name. */
export type KnownRepositories = ReadonlyMap<string, string | null>;

/** Adds a repository; false when the map already says all it can about its name. */
export function learn(repositories: Map<string, string | null>, full: string): boolean {
  const key = full.split("/")[1].toLowerCase();
  const known = repositories.get(key);
  if (known === full || known === null) return false;
  repositories.set(key, known === undefined ? full : null);
  return true;
}

/** The address of a pull request written as `name #N` when the one repository of that name is
 *  known (and is the owner's, when the text names one). GitHub sends /issues/N on to a pull
 *  request. */
export function pullRequestAddress(text: string, repositories: KnownRepositories): string | undefined {
  const match = text.match(PULL_REQUEST);
  if (!match) return undefined;
  const full = repositories.get(match[2].toLowerCase());
  if (!full || (match[1] && full.split("/")[0].toLowerCase() !== match[1].toLowerCase())) return undefined;
  return `https://github.com/${full}/issues/${match[3]}`;
}
