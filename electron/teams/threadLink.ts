// Spec 023 (Teams Listener Office) — parse a Teams *message/thread* deep-link.
//
// Unlike a channel deep-link (`/l/channel/<channelId>/<name>?groupId=...`), a listener-office
// agent binds to a SPECIFIC existing thread. The "Copy link to message" action on a channel
// root post yields a message link:
//
//   https://teams.microsoft.com/l/message/19%3A<hex>%40thread.tacv2/1700000000000
//     ?tenantId=<guid>&groupId=<guid>&parentMessageId=1700000000000&teamName=...&channelName=...
//
// The channel id sits in the path segment after `/l/message/` (URL-encoded); the team id is
// the `groupId` query param and the tenant is `tenantId`. The thread ROOT id is the
// `parentMessageId` when present and non-zero (a reply link), otherwise the message id in the
// path (a root-post link). This yields the same `threadRootId` the Trouter firehose reports
// via the conversation link's `;messageid=` suffix, so routing keys line up.

import type { ThreadCoords } from './types';

/** Parse a Teams channel *message/thread* deep-link into thread coordinates, or null. */
export function parseThreadLink(url: string): ThreadCoords | null {
  if (!url || typeof url !== 'string') return null;
  const trimmed = url.trim();
  if (!trimmed) return null;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  const teamId = (parsed.searchParams.get('groupId') || '').trim();
  const tenantId = (parsed.searchParams.get('tenantId') || '').trim();

  // Path shape: /l/message/<channelId>/<messageId>
  const marker = '/l/message/';
  const idx = parsed.pathname.indexOf(marker);
  if (idx < 0) return null;
  const rest = parsed.pathname.slice(idx + marker.length);
  const segments = rest.split('/').filter((s) => s.length > 0);
  if (segments.length < 1) return null;

  let channelId = '';
  try {
    channelId = decodeURIComponent(segments[0]).trim();
  } catch {
    channelId = segments[0].trim();
  }

  const pathMessageId = segments[1] ? segments[1].trim() : '';
  const parentMessageId = (parsed.searchParams.get('parentMessageId') || '').trim();

  // Prefer the explicit thread root (parentMessageId) when it is present and non-zero;
  // otherwise the path message id is itself the root post.
  const threadRootId =
    parentMessageId && parentMessageId !== '0' ? parentMessageId : pathMessageId;

  if (!teamId || !channelId || !threadRootId) return null;
  // Channel ids look like `19:...@thread.tacv2`.
  if (!/^19:.+@thread\./.test(channelId)) return null;

  return { teamId, channelId, tenantId, threadRootId };
}

/** Build a canonical Teams channel message/thread deep-link that round-trips through {@link parseThreadLink}. */
export function formatThreadLink(coords: ThreadCoords): string {
  const channelEnc = encodeURIComponent(coords.channelId);
  const rootEnc = encodeURIComponent(coords.threadRootId);
  const params = new URLSearchParams({
    tenantId: coords.tenantId,
    groupId: coords.teamId,
    parentMessageId: coords.threadRootId,
  });
  return `https://teams.microsoft.com/l/message/${channelEnc}/${rootEnc}?${params.toString()}`;
}
