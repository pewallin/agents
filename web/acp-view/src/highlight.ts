// Syntax colours for the review: Shiki, loaded when a review opens (never before the view's first
// paint), with a light and a dark theme in one pass. A line is a list of coloured spans.
export interface Token { content: string; color?: string; dark?: string }
export type Lines = Token[][];

const EXTENSIONS: Record<string, string> = {
  ts: "typescript", tsx: "tsx", js: "javascript", jsx: "jsx", mjs: "javascript", cjs: "javascript",
  json: "json", md: "markdown", py: "python", rb: "ruby", go: "go", rs: "rust", swift: "swift",
  kt: "kotlin", java: "java", c: "c", h: "c", cc: "cpp", cpp: "cpp", hpp: "cpp", cs: "csharp",
  sh: "shellscript", bash: "shellscript", zsh: "shellscript", yml: "yaml", yaml: "yaml", toml: "toml",
  html: "html", css: "css", scss: "scss", sql: "sql", php: "php", lua: "lua", vue: "vue", svelte: "svelte",
};

export function languageOf(path: string): string | undefined {
  const name = path.split("/").pop() ?? "";
  if (name === "Dockerfile") return "dockerfile";
  if (name === "Makefile") return "make";
  return EXTENSIONS[name.split(".").pop()?.toLowerCase() ?? ""];
}

const ALIASES: Record<string, string> = {
  ts: "typescript", typescript: "typescript", tsx: "tsx", js: "javascript", javascript: "javascript", jsx: "jsx",
  sh: "shellscript", bash: "shellscript", zsh: "shellscript", shell: "shellscript", console: "shellscript", shellscript: "shellscript",
  py: "python", python: "python", rb: "ruby", ruby: "ruby", go: "go", rust: "rust", rs: "rust", swift: "swift", kotlin: "kotlin",
  java: "java", c: "c", cpp: "cpp", "c++": "cpp", csharp: "csharp", cs: "csharp", json: "json", jsonc: "json", yaml: "yaml", yml: "yaml",
  toml: "toml", html: "html", css: "css", scss: "scss", sql: "sql", md: "markdown", markdown: "markdown", diff: "diff", patch: "diff",
  dockerfile: "dockerfile", make: "make", makefile: "make", lua: "lua", php: "php", vue: "vue", svelte: "svelte", xml: "xml", ini: "ini",
};

/** A fenced block's language as Shiki names it (its info string, or the file it names). */
export function languageNamed(language: string | undefined, path?: string): string | undefined {
  const named = language ? ALIASES[language.toLowerCase()] : undefined;
  return named ?? (path ? languageOf(path) : undefined);
}

type Highlighter = Awaited<ReturnType<typeof import("shiki")["createHighlighter"]>>;
const highlighters = new Map<string, Promise<Highlighter>>();

// The JavaScript regex engine, as Streamdown's code blocks use: the view's CSP allows no WebAssembly.
function highlighterFor(lang: string): Promise<Highlighter> {
  let highlighter = highlighters.get(lang);
  if (!highlighter) {
    highlighter = Promise.all([import("shiki"), import("shiki/engine/javascript")]).then(([shiki, engine]) =>
      shiki.createHighlighter({
        themes: ["github-light", "github-dark"],
        langs: [lang],
        engine: engine.createJavaScriptRegexEngine({ forgiving: true }),
      }));
    highlighters.set(lang, highlighter);
  }
  return highlighter;
}

export async function highlightLines(code: string, path: string, language?: string): Promise<Lines | null> {
  const lang = language ?? languageOf(path);
  if (!lang || !code) return null;
  const highlighter = await highlighterFor(lang);
  const result = highlighter.codeToTokens(code, { lang: lang as never, themes: { light: "github-light", dark: "github-dark" } });
  return result.tokens.map((line) => line.map((token) => {
    const style = (token.htmlStyle ?? {}) as Record<string, string>;
    const light = style.color ?? token.color;
    return { content: token.content, color: light && readableOnLight(light), dark: style["--shiki-dark"] };
  }));
}

/** The light ground code sits on: `codebg` over the pane's light backdrop, about `#ededef`. */
const LIGHT_CODE_GROUND = 0.846;
/** The text the light colours deepen toward: `fg` light. */
const LIGHT_TEXT = [0x1d, 0x1d, 0x1f];

/** A light theme's colour deepened toward `fg`, in steps of 5 %, until it reads at 4.5:1 on the
 *  light code ground (light-mode review 2026-12-11: github-light's red, green and comment grey
 *  were 3.9 to 4.1:1 there). A colour that already reads is returned as it is. */
export function readableOnLight(hex: string): string {
  const rgb = parseHex(hex);
  if (!rgb) return hex;
  const ratio = (c: number[]) => (LIGHT_CODE_GROUND + 0.05) / (luminance(c) + 0.05);
  if (ratio(rgb) >= 4.5) return hex;
  let mixed = rgb;
  for (let fraction = 0.05; fraction <= 1.0001 && ratio(mixed) < 4.5; fraction += 0.05) {
    mixed = rgb.map((channel, i) => Math.round(channel + (LIGHT_TEXT[i] - channel) * fraction));
  }
  return "#" + mixed.map((channel) => channel.toString(16).padStart(2, "0")).join("");
}

function parseHex(hex: string): number[] | null {
  const match = /^#([0-9a-f]{6})([0-9a-f]{2})?$/i.exec(hex);
  if (!match) return null;
  return [0, 2, 4].map((i) => parseInt(match[1].slice(i, i + 2), 16));
}

function luminance(rgb: number[]): number {
  const [r, g, b] = rgb.map((channel) => {
    const c = channel / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
