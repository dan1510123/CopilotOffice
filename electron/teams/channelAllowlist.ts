// Outbound channel allowlist (hard gate on where the app may POST).
//
// Teams "send" must be restricted to the channels the operator configured: the
// global default channel, per-office overrides, and configured listener threads.
// This is enforced at the GraphSender
// boundary so EVERY outbound path — thread creation, replies, acks, check-ins,
// offline/orphaned notices, and any future sender — is validated in one place,
// independent of the calling code. A blocked send throws (callers already handle
// send failures: register() surfaces an error; safeReply() logs and moves on).

import type { GraphSender, CreateThreadParams, ReplyParams } from './graphClient';
import { parseChannelLink } from './channelLink';
import { parseThreadLink } from './threadLink';

/**
 * Build the set of allowed channelIds from configured channel and listener-thread links.
 * Unparseable/empty URLs are skipped.
 */
export function allowedChannelIdSet(
  defaultChannelUrl: string | null | undefined,
  overrideUrls: readonly (string | null | undefined)[] = [],
): Set<string> {
  const set = new Set<string>();
  for (const url of [defaultChannelUrl, ...overrideUrls]) {
    const trimmed = (url ?? '').trim();
    if (!trimmed) continue;
    const coords = parseChannelLink(trimmed) ?? parseThreadLink(trimmed);
    if (coords?.channelId) set.add(coords.channelId);
  }
  return set;
}

/**
 * Wrap a GraphSender so createThread/replyToThread refuse any channel not in the
 * currently-allowed set. `getAllowed` is evaluated per-call so it always reflects
 * the latest settings/overrides (a channel removed from config is blocked at once).
 */
export function createAllowlistedGraphSender(
  inner: GraphSender,
  getAllowed: (requiredChannelId?: string) => Set<string>,
): GraphSender {
  const assertAllowed = (channelId: string, op: string): void => {
    if (!getAllowed(channelId).has(channelId)) {
      throw new Error(
        `Teams outbound blocked: channel ${channelId} is not in the settings/overrides allowlist (${op}).`,
      );
    }
  };
  const wrapped: GraphSender = {
    createThread: async (p: CreateThreadParams) => {
      assertAllowed(p.channelId, 'createThread');
      return inner.createThread(p);
    },
    replyToThread: async (p: ReplyParams) => {
      assertAllowed(p.channelId, 'replyToThread');
      return inner.replyToThread(p);
    },
  };
  // Preserve the optional read-only capabilities verbatim (no channel target to gate).
  if (inner.listChannels) {
    wrapped.listChannels = (teamId: string) => inner.listChannels!(teamId);
  }
  if (inner.getChannel) {
    wrapped.getChannel = (teamId: string, channelId: string) => inner.getChannel!(teamId, channelId);
  }
  return wrapped;
}

/**
 * Extract per-office channel overrides and enabled listener-thread URLs from persisted offices.
 * Best-effort: returns [] on any parse/shape error.
 */
export function officeChannelOverridesFromJson(json: string | null | undefined): string[] {
  if (!json) return [];
  try {
    const record = JSON.parse(json) as { offices?: Array<{ teamsChannelUrl?: unknown; teamsListener?: unknown; teamsAgents?: unknown }> };
    const offices = Array.isArray(record?.offices) ? record.offices : [];
    const urls: string[] = [];
    for (const o of offices) {
      const u = o?.teamsChannelUrl;
      if (typeof u === 'string' && u.trim()) urls.push(u.trim());
      if (o?.teamsListener === true && o.teamsAgents && typeof o.teamsAgents === 'object') {
        for (const agent of Object.values(o.teamsAgents)) {
          if (!agent || typeof agent !== 'object' || !('threadUrl' in agent)) continue;
          const threadUrl = agent.threadUrl;
          if (typeof threadUrl === 'string' && threadUrl.trim()) urls.push(threadUrl.trim());
        }
      }
    }
    return urls;
  } catch {
    return [];
  }
}

/**
 * Wrap an allowed-channel-set computation with a short in-memory TTL cache so the
 * underlying (synchronous, disk-backed) settings/office reads run at most once per
 * `ttlMs` instead of on every outbound send. This keeps bursts of replies/chunks off
 * the event loop and shrinks the window in which a mid-write file lock could be hit.
 *
 * Resilience: if `compute` throws (e.g. a transient read error), the last known-good
 * set is retained rather than collapsing to empty and falsely blocking a legitimate
 * send; the retry happens on the next call (the cache timestamp is not advanced on
 * error). A cache miss for a requested channel refreshes immediately so a newly configured
 * listener thread can be registered without waiting for the TTL.
 */
export function createCachedAllowedChannels(
  compute: () => Set<string>,
  ttlMs = 2000,
  now: () => number = Date.now,
): (requiredChannelId?: string) => Set<string> {
  let cached: Set<string> | null = null;
  let computedAt = 0;
  return (requiredChannelId?: string) => {
    const t = now();
    if (cached && t - computedAt < ttlMs && (!requiredChannelId || cached.has(requiredChannelId))) return cached;
    try {
      cached = compute();
      computedAt = t;
    } catch {
      if (!cached) cached = new Set(); // fail closed if we never had a good set
      // keep the old timestamp so the next call retries instead of trusting stale
    }
    return cached;
  };
}
