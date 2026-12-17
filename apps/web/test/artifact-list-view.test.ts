import { describe, expect, it } from 'vitest';
import {
  artifactListHref,
  listViewFields,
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
    for (const page of ['0', '-1', '1.5', 'two', '01', '1234567890']) {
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
      previousHref: '/artifacts?q=x&sort=score',
      nextHref: '/artifacts?q=x&sort=score&page=3',
    });
    expect(paginationModel({ total: 51, page: 2, pageCount: 2 }, {}, {})).toEqual({
      summary: 'Showing 51-51 of 51 artifacts',
      position: 'Page 2 of 2',
      previousHref: '/artifacts',
      nextHref: null,
    });
    expect(paginationModel({ total: 51, page: 1, pageCount: 2 }, {}, {})?.previousHref).toBeNull();
  });
});

describe('pageNotice (SPEC-129)', () => {
  it('names a page past the last one', () => {
    expect(pageNotice({ page: 4, requestedPage: 9 })).toBe(
      'Page 9 does not exist; showing page 4, the last.',
    );
    expect(pageNotice({ page: 2, requestedPage: 2 })).toBeNull();
  });
});
