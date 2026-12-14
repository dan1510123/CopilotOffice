// Spec 023 (Teams Listener Office) — keyword matching + validation.
//
// A listener-office agent can be "keyword-gated": it responds only to messages whose text
// token-matches one of its tracked keywords. Matching is WHOLE-WORD and case-insensitive
// (a keyword `deploy` matches "please deploy now" but not "redeployment"). A keyword may be
// a multi-word phrase (`deploy prod`), matched as a contiguous, boundary-delimited sequence.
//
// Pure module — no I/O. Fully unit-tested.

/** Unicode word character class (letters, numbers, underscore) for boundary checks. */
const WORD = '\\p{L}\\p{N}_';

/** Escape a string for safe literal inclusion in a RegExp. */
function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Build a case-insensitive, unicode-aware whole-word matcher for one keyword/phrase.
 * Interior runs of whitespace in a phrase match any whitespace run. Boundaries use
 * lookarounds against the word-character class so punctuation-adjacent hits still match
 * but sub-word hits (e.g. `deploy` inside `redeployment`) do not.
 */
function keywordRegExp(keyword: string): RegExp | null {
  const trimmed = keyword.trim();
  if (!trimmed) return null;
  const core = trimmed
    .split(/\s+/)
    .map(escapeRegExp)
    .join('\\s+');
  return new RegExp(`(?<![${WORD}])${core}(?![${WORD}])`, 'iu');
}

/** True when `text` token-matches ANY of `keywords` (whole-word, case-insensitive). */
export function tokenMatch(text: string, keywords: string[]): boolean {
  if (!text || !keywords || keywords.length === 0) return false;
  for (const kw of keywords) {
    const re = keywordRegExp(kw);
    if (re && re.test(text)) return true;
  }
  return false;
}

/** Return the subset of `keywords` that token-match `text` (order preserved, de-duplicated). */
export function matchedKeywords(text: string, keywords: string[]): string[] {
  const out: string[] = [];
  if (!text || !keywords) return out;
  const seen = new Set<string>();
  for (const kw of keywords) {
    const key = kw.trim().toLowerCase();
    if (!key || seen.has(key)) continue;
    const re = keywordRegExp(kw);
    if (re && re.test(text)) {
      seen.add(key);
      out.push(kw.trim());
    }
  }
  return out;
}

/**
 * Normalize a raw keyword list: trim each, drop empties, and de-duplicate
 * case-insensitively while preserving the first-seen original casing/order.
 */
export function normalizeKeywords(raw: string[] | null | undefined): string[] {
  if (!raw) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const kw of raw) {
    if (typeof kw !== 'string') continue;
    const trimmed = kw.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

/**
 * Find keywords shared by two or more agents (case-insensitive). Returned so the config
 * UI can warn that a channel message will fan out to every sharing agent (intentional per
 * spec, but worth surfacing). Keyed by the lowercased keyword → sorted list of agent ids.
 */
export function findKeywordCollisions(
  perAgent: Record<string, string[]>,
): Record<string, string[]> {
  const byKeyword = new Map<string, Set<string>>();
  for (const [agentId, keywords] of Object.entries(perAgent)) {
    for (const kw of normalizeKeywords(keywords)) {
      const key = kw.toLowerCase();
      if (!byKeyword.has(key)) byKeyword.set(key, new Set());
      byKeyword.get(key)!.add(agentId);
    }
  }
  const collisions: Record<string, string[]> = {};
  for (const [key, agents] of byKeyword) {
    if (agents.size > 1) collisions[key] = [...agents].sort();
  }
  return collisions;
}
