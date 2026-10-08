import { describe, expect, it } from 'vitest';
import {
  tokenMatch,
  matchedKeywords,
  normalizeKeywords,
  findKeywordCollisions,
} from '../../../electron/teams/keywordMatch';

describe('tokenMatch', () => {
  it('matches a whole-word keyword, case-insensitively', () => {
    expect(tokenMatch('Please DEPLOY now', ['deploy'])).toBe(true);
    expect(tokenMatch('deploy', ['Deploy'])).toBe(true);
  });

  it('does not match a sub-word occurrence', () => {
    expect(tokenMatch('redeployment plan', ['deploy'])).toBe(false);
    expect(tokenMatch('undeploys', ['deploy'])).toBe(false);
  });

  it('matches at punctuation boundaries', () => {
    expect(tokenMatch('deploy, please', ['deploy'])).toBe(true);
    expect(tokenMatch('(bug) found', ['bug'])).toBe(true);
    expect(tokenMatch('status:deploy', ['deploy'])).toBe(true);
  });

  it('matches a multi-word phrase as a contiguous sequence', () => {
    expect(tokenMatch('can you deploy prod tonight', ['deploy prod'])).toBe(true);
    expect(tokenMatch('deploy   prod', ['deploy prod'])).toBe(true);
    expect(tokenMatch('deploy the prod', ['deploy prod'])).toBe(false);
  });

  it('matches when any keyword in the list hits', () => {
    expect(tokenMatch('investigate this bug', ['deploy', 'bug'])).toBe(true);
  });

  it('returns false for empty text or empty keywords', () => {
    expect(tokenMatch('', ['deploy'])).toBe(false);
    expect(tokenMatch('deploy', [])).toBe(false);
    expect(tokenMatch('deploy', ['   '])).toBe(false);
  });

  it('treats regex metacharacters in a keyword literally', () => {
    expect(tokenMatch('build c++ today', ['c++'])).toBe(true);
    expect(tokenMatch('a.b.c reference', ['a.b.c'])).toBe(true);
    expect(tokenMatch('axbxc reference', ['a.b.c'])).toBe(false);
  });

  it('handles unicode letters at boundaries', () => {
    expect(tokenMatch('déploie maintenant', ['déploie'])).toBe(true);
    expect(tokenMatch('redéploiement', ['déploie'])).toBe(false);
  });
});

describe('matchedKeywords', () => {
  it('returns the matched keywords, de-duplicated, order preserved', () => {
    expect(matchedKeywords('deploy the bug fix, deploy again', ['deploy', 'bug', 'deploy'])).toEqual([
      'deploy',
      'bug',
    ]);
  });
  it('returns empty when nothing matches', () => {
    expect(matchedKeywords('hello world', ['deploy'])).toEqual([]);
  });
});

describe('normalizeKeywords', () => {
  it('trims, drops empties, and de-duplicates case-insensitively (first casing wins)', () => {
    expect(normalizeKeywords([' Deploy ', 'deploy', '', '  ', 'BUG'])).toEqual(['Deploy', 'BUG']);
  });
  it('returns [] for null/undefined', () => {
    expect(normalizeKeywords(null)).toEqual([]);
    expect(normalizeKeywords(undefined)).toEqual([]);
  });
});

describe('findKeywordCollisions', () => {
  it('reports keywords shared by two or more agents (case-insensitive)', () => {
    const collisions = findKeywordCollisions({
      dan: ['deploy', 'Bug'],
      gene: ['bug', 'plan'],
      alice: ['DEPLOY'],
    });
    expect(collisions).toEqual({
      deploy: ['alice', 'dan'],
      bug: ['dan', 'gene'],
    });
  });
  it('returns {} when there are no collisions', () => {
    expect(findKeywordCollisions({ dan: ['deploy'], gene: ['bug'] })).toEqual({});
  });
});
