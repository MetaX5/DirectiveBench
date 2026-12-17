import { describe, expect, it } from 'vitest';
import {
  LIFECYCLE_OPTIONS,
  STATUS_OPTIONS,
  artifactListHref,
  filterChips,
  listViewFields,
  missingMatchesHint,
  pageNotice,
  paginationModel,
  parseArtifactListView,
  sortHeader,
} from '../lib/artifact-list-view';

describe('parseArtifactListView (SPEC-129)', () => {
  it('reads sort, dir and page', () => {
    expect(parseArtifactListView({ sort: 'score', dir: 'asc', page: '3' })).toEqual({
      value: { sort: 'score', dir: 'asc', page: 3 },
      invalid: [],
    });
    expect(parseArtifactListView({})).toEqual({ value: {}, invalid: [] });
    expect(parseArtifactListView({ sort: '', dir: '', page: '' })).toEqual({
      value: {},
      invalid: [],
    });
  });

  it('ignores and names invalid or repeated values', () => {
    for (const page of ['0', '-1', '1.5', 'two', '01', '1e3']) {
      expect(parseArtifactListView({ page }).invalid, page).toEqual(['page']);
    }
    expect(parseArtifactListView({ sort: 'updated', dir: 'up', page: ['1', '2'] })).toEqual({
      value: {},
      invalid: ['sort', 'dir', 'page'],
    });
  });
});

describe('artifactListHref (SPEC-129)', () => {
  it('is the plain list for no filter and the default order', () => {
    expect(artifactListHref({})).toBe('/artifacts');
    expect(artifactListHref({}, { sort: 'name', dir: 'asc', page: 1 })).toBe('/artifacts');
  });

  it('keeps filters in list order, then the non-default order and the page', () => {
    expect(
      artifactListHref(
        { repository: 'repo_1', q: 'a b', type: 'skill' },
        { sort: 'score', dir: 'desc', page: 2 },
        '#filters',
      ),
    ).toBe('/artifacts?q=a+b&type=skill&repository=repo_1&sort=score&page=2#filters');
    expect(artifactListHref({}, { sort: 'score', dir: 'asc' })).toBe(
      '/artifacts?sort=score&dir=asc',
    );
    expect(artifactListHref({}, { dir: 'desc' })).toBe('/artifacts?sort=name&dir=desc');
  });
});

describe('listViewFields (SPEC-129)', () => {
  it('posts the order but never the page', () => {
    expect(listViewFields({ page: 4 })).toEqual([]);
    expect(listViewFields({ sort: 'delta', page: 4 })).toEqual([{ name: 'sort', value: 'delta' }]);
    expect(listViewFields({ sort: 'type', dir: 'desc' })).toEqual([
      { name: 'sort', value: 'type' },
      { name: 'dir', value: 'desc' },
    ]);
  });
});

describe('sortHeader (SPEC-129)', () => {
  const filter = { type: 'skill' as const };

  it('marks the active column and flips its direction, dropping the page', () => {
    expect(sortHeader('name', filter, { page: 3 })).toEqual({
      label: 'Name',
      href: '/artifacts?type=skill&sort=name&dir=desc',
      accessibleName: 'Name, sorted ascending',
      ariaSort: 'ascending',
      direction: 'asc',
    });
    expect(sortHeader('score', filter, { sort: 'score' })).toEqual({
      label: 'Latest score',
      href: '/artifacts?type=skill&sort=score&dir=asc',
      accessibleName: 'Latest score, sorted descending',
      ariaSort: 'descending',
      direction: 'desc',
    });
    expect(sortHeader('score', filter, { sort: 'score', dir: 'asc' }).href).toBe(
      '/artifacts?type=skill&sort=score',
    );
  });

  it('sorts another column in its default direction', () => {
    expect(sortHeader('evaluated', filter, { sort: 'name', page: 2 })).toEqual({
      label: 'Last evaluation',
      href: '/artifacts?type=skill&sort=evaluated',
      accessibleName: 'Last evaluation',
      ariaSort: undefined,
      direction: undefined,
    });
    expect(sortHeader('type', {}, {}).href).toBe('/artifacts?sort=type');
    expect(sortHeader('delta', {}, {}).label).toBe('vs. baseline');
  });
});

describe('parseArtifactListView page bounds', () => {
  it('caps a huge page number so it shows the last page, not an invalid-value notice (QA on PR #325)', () => {
    expect(parseArtifactListView({ page: '1234567890' }).value).toEqual({ page: 1234567890 });
    expect(parseArtifactListView({ page: '99999999999999999999' })).toEqual({
      value: { page: Number.MAX_SAFE_INTEGER },
      invalid: [],
    });
  });
});

describe('paginationModel (SPEC-129)', () => {
  it('is absent for one page', () => {
    expect(paginationModel({ total: 50, page: 1, pageCount: 1 }, {}, {})).toBeNull();
  });

  it('shows the range with a hyphen, the position and the neighbour links', () => {
    expect(
      paginationModel({ total: 1234, page: 2, pageCount: 25 }, { q: 'x' }, { sort: 'score' }),
    ).toEqual({
      summary: 'Showing 51-100 of 1,234 artifacts',
      position: 'Page 2 of 25',
      // The fragment moves focus to the list, since the link used may be gone (QA on PR #325).
      previousHref: '/artifacts?q=x&sort=score#artifact-list',
      nextHref: '/artifacts?q=x&sort=score&page=3#artifact-list',
    });
    expect(paginationModel({ total: 51, page: 2, pageCount: 2 }, {}, {})).toEqual({
      summary: 'Showing 51-51 of 51 artifacts',
      position: 'Page 2 of 2',
      previousHref: '/artifacts#artifact-list',
      nextHref: null,
    });
    expect(paginationModel({ total: 51, page: 1, pageCount: 2 }, {}, {})?.previousHref).toBeNull();
  });
});

describe('pageNotice (SPEC-129)', () => {
  it('names a page past the last one', () => {
    expect(pageNotice({ total: 160, page: 4, requestedPage: 9 })).toBe(
      'Page 9 does not exist; showing page 4, the last.',
    );
    expect(pageNotice({ total: 60, page: 2, requestedPage: 2 })).toBeNull();
  });

  it('does not call page 1 of an empty list "the last" (QA on PR #325)', () => {
    expect(pageNotice({ total: 0, page: 1, requestedPage: 3 })).toBe('Page 3 does not exist.');
  });
});

describe('filter options and missingMatchesHint (SPEC-129)', () => {
  it('offers Active as the default lifecycle and every status with its badge label', () => {
    expect(LIFECYCLE_OPTIONS.map((o) => o.label)).toEqual(['Active', 'Missing', 'All']);
    expect(LIFECYCLE_OPTIONS[0]?.value).toBe('');
    expect(STATUS_OPTIONS).toContainEqual({ value: 'not-tested', label: 'Not tested' });
    expect(STATUS_OPTIONS).toHaveLength(7);
  });

  it('points an empty active list at the missing artifacts that match', () => {
    expect(missingMatchesHint({ type: 'skill' }, { sort: 'score', page: 3 }, 3)).toEqual({
      text: 'No active artifacts match. 3 missing artifacts match:',
      linkText: 'show all',
      href: '/artifacts?type=skill&lifecycle=all&sort=score',
    });
    expect(missingMatchesHint({}, {}, 1)?.text).toBe(
      'No active artifacts match. 1 missing artifact matches:',
    );
  });

  it('is absent without missing matches or under another lifecycle', () => {
    expect(missingMatchesHint({}, {}, 0)).toBeNull();
    expect(missingMatchesHint({ lifecycle: 'missing' }, {}, 4)).toBeNull();
  });
});

describe('filterChips (SPEC-129 Phase 4)', () => {
  const options = {
    repositories: [
      { value: 'repo_a', label: 'team (local directory, /srv/team)' },
      { value: 'repo_b', label: 'team (local git, /srv/other)' },
    ],
    categories: [{ value: 'client-a', label: 'Client A' }],
  };

  it('labels every filter as its control does and drops it, the page and nothing else', () => {
    const filter = {
      q: 'reviewer',
      type: 'skill',
      category: 'client-a',
      repository: 'repo_b',
      format: 'skill-md',
      tag: 'review',
      status: 'not-tested',
      lifecycle: 'all',
    } as const;
    const chips = filterChips(filter, { sort: 'score', dir: 'asc', page: 4 }, options);
    expect(chips.map((chip) => chip.label)).toEqual([
      'Search: reviewer',
      'Type: skill',
      'Category: Client A',
      'Repository: team (local git, /srv/other)',
      'Format: skill-md',
      'Tag: review',
      'Evaluation status: Not tested',
      'Show: All',
    ]);
    expect(chips[1]).toEqual({
      name: 'type',
      label: 'Type: skill',
      removeLabel: 'Remove filter Type: skill',
      removeHref:
        '/artifacts?q=reviewer&category=client-a&repository=repo_b&format=skill-md&tag=review&status=not-tested&lifecycle=all&sort=score&dir=asc#filters',
    });
  });

  it('gives the default lifecycle no chip and sends focus to the form after the last chip', () => {
    expect(filterChips({}, {}, options)).toEqual([]);
    expect(filterChips({ lifecycle: 'missing' }, {}, options)).toEqual([
      {
        name: 'lifecycle',
        label: 'Show: Missing',
        removeLabel: 'Remove filter Show: Missing',
        removeHref: '/artifacts#artifact-filters',
      },
    ]);
  });

  it('falls back to the raw value for an option that is not offered', () => {
    expect(
      filterChips({ category: 'gone' }, {}, { repositories: [], categories: [] })[0]?.label,
    ).toBe('Category: gone');
  });
});
