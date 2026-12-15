export class TerminalAgentError extends Error {}

const QUOTA_EXHAUSTED_RE = /individual quota reached|quota exceeded|insufficient_quota|usage limit|you['’]?ve hit your|rate[_\s-]?limit|too many requests/i;
const RESETS_IN_RE = /resets?\s+in\s+([^\n.,;]+)/i;

export function detectQuotaExhausted(text: string): { matched: boolean; resetsIn?: string } {
  if (!text || !QUOTA_EXHAUSTED_RE.test(text)) return { matched: false };
  const match = RESETS_IN_RE.exec(text);
  return { matched: true, resetsIn: match?.[1]?.trim() };
}

