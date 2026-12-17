/**
 * Secret redaction, token estimation, and context cost helpers.
 * All processing is 100% local and deterministic.
 */

const SECRET_PATTERNS: Array<[RegExp, string]> = [
  // OpenAI / Anthropic / Stripe-style sk- keys
  [/\bsk-[A-Za-z0-9_-]{12,}\b/g, "sk-[REDACTED]"],
  // GitHub personal access tokens
  [/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, "gh_[REDACTED]"],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, "github_pat_[REDACTED]"],
  // Slack tokens
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, "xox-[REDACTED]"],
  // Google API keys
  [/\bAIza[0-9A-Za-z_-]{30,}\b/g, "AIza[REDACTED]"],
  // AWS access key IDs
  [/\bAKIA[0-9A-Z]{16}\b/g, "AKIA[REDACTED]"],
  // Bearer tokens in headers/strings
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi, "Bearer [REDACTED]"],
  // JSON key-value secrets: "password": "...", "api_key": "...", "token": "..."
  [
    /("(?:password|passwd|pwd|secret|api_?key|access_?token|refresh_?token|auth_?token|authorization|private_?key)"\s*:\s*")([^"]{4,})(")/gi,
    "$1[REDACTED]$3",
  ],
];

export function redactSecrets(input: string): string {
  let out = input;
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

export function estimateTokens(value: unknown): number {
  try {
    const raw = typeof value === "string" ? value : JSON.stringify(value ?? "");
    if (!raw) return 0;
    return Math.ceil(raw.length / 4);
  } catch {
    return 0;
  }
}

/**
 * Estimates USD context cost for MCP tool payloads.
 * Both request arguments and returned tool payloads occupy LLM input context
 * on subsequent turns; defaults to $3.00 / 1M tokens (override via MCP_INPUT_PRICE_PER_M).
 */
export function estimateCostUsd(
  totalTokens: number,
  inputPricePerMillion?: number
): number {
  const envPrice = Number(process.env.MCP_INPUT_PRICE_PER_M);
  const pricePerM =
    inputPricePerMillion ??
    (Number.isFinite(envPrice) && envPrice > 0 ? envPrice : 3.0);
  return Number(((totalTokens / 1_000_000) * pricePerM).toFixed(6));
}

export function truncatePreview(value: unknown, maxLen = 400): string {
  try {
    const raw = typeof value === "string" ? value : JSON.stringify(value ?? "");
    const redacted = redactSecrets(raw);
    if (redacted.length <= maxLen) return redacted;
    return `${redacted.slice(0, maxLen)}…`;
  } catch {
    return "";
  }
}
