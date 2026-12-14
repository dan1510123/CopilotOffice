import { describe, expect, it } from 'vitest';
import { formatThreadLink, parseThreadLink } from '../../../electron/teams/threadLink';

const CHANNEL = '19%3A0123456789abcdef0123456789abcdef%40thread.tacv2';
const DECODED_CHANNEL = '19:0123456789abcdef0123456789abcdef@thread.tacv2';

describe('parseThreadLink', () => {
  it('parses a root-post message link (threadRootId from the path)', () => {
    const url =
      `https://teams.microsoft.com/l/message/${CHANNEL}/1700000000000` +
      `?tenantId=00000000-0000-0000-0000-000000000000&groupId=aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee`;
    expect(parseThreadLink(url)).toEqual({
      teamId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
      channelId: DECODED_CHANNEL,
      tenantId: '00000000-0000-0000-0000-000000000000',
      threadRootId: '1700000000000',
    });
  });

  it('prefers parentMessageId as the thread root for a reply link', () => {
    const url =
      `https://teams.microsoft.com/l/message/${CHANNEL}/1700000009999` +
      `?tenantId=t&groupId=g&parentMessageId=1700000000000`;
    expect(parseThreadLink(url)?.threadRootId).toBe('1700000000000');
  });

  it('ignores a zero parentMessageId and uses the path message id', () => {
    const url =
      `https://teams.microsoft.com/l/message/${CHANNEL}/1700000000000?tenantId=t&groupId=g&parentMessageId=0`;
    expect(parseThreadLink(url)?.threadRootId).toBe('1700000000000');
  });

  it('returns null for empty / non-url input', () => {
    expect(parseThreadLink('')).toBeNull();
    expect(parseThreadLink('   ')).toBeNull();
    expect(parseThreadLink('not a url')).toBeNull();
  });

  it('returns null for a channel link (no message id ⇒ no thread)', () => {
    const url =
      `https://teams.microsoft.com/l/channel/${CHANNEL}/Agent%20Hub?groupId=g&tenantId=t`;
    expect(parseThreadLink(url)).toBeNull();
  });

  it('returns null when groupId (teamId) is missing', () => {
    const url = `https://teams.microsoft.com/l/message/${CHANNEL}/1700000000000?tenantId=t`;
    expect(parseThreadLink(url)).toBeNull();
  });

  it('returns null when the channel id is not channel-shaped', () => {
    const url = 'https://teams.microsoft.com/l/message/48%3Anotes/1700000000000?groupId=g&tenantId=t';
    expect(parseThreadLink(url)).toBeNull();
  });

  it('formatThreadLink round-trips through parseThreadLink', () => {
    const coords = {
      teamId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
      channelId: DECODED_CHANNEL,
      tenantId: '00000000-0000-0000-0000-000000000000',
      threadRootId: '1700000000000',
    };
    const formatted = formatThreadLink(coords);
    expect(parseThreadLink(formatted)).toEqual(coords);
  });
});
