// List prices per million tokens, for the estimates `agents project usage` prints beside the
// numbers ("≈ $… est."). Never for credits (Kiro), AIU (Copilot) or a subscription's limit: those
// are said as they are. A cost the agent itself reports (ACP usage_update) is used before these.
// A wrong or missing price fixes old days too, since the lines keep tokens, not dollars.
//
// Sources, 2026-12-21: Anthropic's model table (cache reads as listed; cache writes at the 1 h
// rate, 2x input, which Claude Code uses, checked against a Haiku call's total_cost_usd) and
// OpenAI's pricing page (standard tier, short context; cache writes at the 30 min rate).

export interface ModelPrice {
  input: number;
  cachedRead: number;
  cacheWrite: number;
  output: number;
}

const p = (input: number, cachedRead: number, cacheWrite: number, output: number): ModelPrice => ({ input, cachedRead, cacheWrite, output });

export const MODEL_PRICES: Record<string, ModelPrice> = {
  "claude-fable-5-2": p(8, 0.2, 16, 40),
  "claude-fable-5-1": p(10, 1, 20, 50),
  "claude-fable-5": p(10, 1, 20, 50),
  "claude-opus-5-6": p(4, 0.2, 8, 20),
  "claude-opus-5-5": p(4, 0.2, 8, 20),
  "claude-opus-5": p(5, 0.5, 10, 25),
  "claude-opus-4-8": p(5, 0.5, 10, 25),
  "claude-opus-4-7": p(5, 0.5, 10, 25),
  "claude-opus-4-6": p(5, 0.5, 10, 25),
  "claude-sonnet-5-5": p(2, 0.1, 4, 10),
  "claude-sonnet-5": p(2, 0.2, 4, 10),
  "claude-sonnet-4-6": p(3, 0.3, 6, 15),
  "claude-sonnet-4-5": p(3, 0.3, 6, 15),
  "claude-haiku-5-5": p(0.1, 0.01, 0.2, 0.5),
  "claude-haiku-4-5": p(1, 0.1, 2, 5),
  "gpt-6.3-astra": p(8, 0.4, 10, 40),
  "gpt-6.2-astra": p(8, 0.4, 10, 40),
  "gpt-6-astra": p(10, 1, 12.5, 50),
  "gpt-6.2-sol": p(2, 0.1, 2.5, 10),
  "gpt-6.1-sol": p(2, 0.1, 2.5, 10),
  "gpt-6-sol": p(2, 0.2, 2.5, 10),
  "gpt-6.1-terra": p(1, 0.05, 1.25, 5),
  "gpt-6-luna": p(0.1, 0.01, 0.125, 0.5),
  "gpt-5.6-sol": p(5, 0.5, 6.25, 30),
  "gpt-5.6-terra": p(2, 0.2, 2.5, 12),
  "gpt-5.6-luna": p(0.2, 0.02, 0.25, 1.2),
  "gpt-5.5": p(5, 0.5, 5, 30),
  "gpt-5.4": p(2.5, 0.25, 2.5, 15),
  "gpt-5.4-mini": p(0.75, 0.075, 0.75, 4.5),
  "gpt-5.3-codex": p(1.75, 0.175, 1.75, 14),
  "gpt-5.2": p(1.75, 0.175, 1.75, 14),
  "gpt-5.1": p(1.25, 0.125, 1.25, 10),
};

/** The price of a model as an agent names it: a date or context suffix ("[1m]", "-20261101") and a
 *  provider prefix ("anthropic/", "us.anthropic.") are left off; Claude Code's short names are its
 *  current models. */
export function modelPrice(model: string | undefined): ModelPrice | undefined {
  if (!model) return undefined;
  let name = model.toLowerCase().trim().replace(/\[[^\]]*\]$/, "").replace(/^.*[/:]/, "").replace(/^(global|us|eu)\.anthropic\./, "").replace(/^anthropic\./, "");
  const short: Record<string, string> = { opus: "claude-opus-5-5", sonnet: "claude-sonnet-5-5", haiku: "claude-haiku-5-5", fable: "claude-fable-5-2" };
  name = short[name] ?? name;
  if (MODEL_PRICES[name]) return MODEL_PRICES[name];
  const undated = name.replace(/-\d{8}$/, "").replace(/\./g, name.startsWith("claude-") ? "-" : ".");
  if (MODEL_PRICES[undated]) return MODEL_PRICES[undated];
  // The longest known name it begins with (gpt-6.3-astra-2026-12 → gpt-6.3-astra).
  const known = Object.keys(MODEL_PRICES).filter((key) => undated.startsWith(`${key}-`)).sort((a, b) => b.length - a.length)[0];
  return known ? MODEL_PRICES[known] : undefined;
}

/** What `tokens` cost at the model's list price, in USD; nothing when the model's price is not known. */
export function estimateUSD(model: string | undefined, tokens: { input: number; cachedRead: number; cacheWrite: number; output: number } | undefined): number | undefined {
  const price = modelPrice(model);
  if (!price || !tokens) return undefined;
  return (tokens.input * price.input + tokens.cachedRead * price.cachedRead + tokens.cacheWrite * price.cacheWrite + tokens.output * price.output) / 1e6;
}
