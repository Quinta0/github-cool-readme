import { describe, expect, it } from 'vitest';
import { addHistoryCommits } from '../src/collect.ts';
import type { ContributionWindow } from '../src/types.ts';

const window = (): ContributionWindow => ({
  from: '2026-01-01T00:00:00.000Z',
  to: '2026-12-31T23:59:59.000Z',
  totals: { commits: 10, pullRequests: 2, reviews: 0, issues: 0 },
  restricted: 0,
  byRepo: { 'me/listed': { commits: 10, pullRequests: 2, reviews: 0, issues: 0 } },
});

describe('commits from repo histories', () => {
  it('adds the commits the contributions API missed, to the repo and the total', () => {
    const w = window();
    expect(addHistoryCommits(w, 'me/listed', 25)).toBe(15);
    expect(addHistoryCommits(w, 'me/unlisted', 7)).toBe(7);
    expect(w.byRepo['me/listed']).toEqual({ commits: 25, pullRequests: 2, reviews: 0, issues: 0 });
    expect(w.byRepo['me/unlisted'].commits).toBe(7);
    expect(w.totals.commits).toBe(32);
  });

  it('never lowers a count, nor lists a repo without commits', () => {
    const w = window();
    expect(addHistoryCommits(w, 'me/listed', 4)).toBe(0);
    expect(addHistoryCommits(w, 'me/empty', 0)).toBe(0);
    expect(w.byRepo['me/listed'].commits).toBe(10);
    expect(w.byRepo['me/empty']).toBeUndefined();
    expect(w.totals.commits).toBe(10);
  });
});
