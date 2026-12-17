import {
  ARTIFACT_LIST_PAGE_SIZE,
  ARTIFACT_LIST_SORTS,
  defaultListDirection,
  type ArtifactListDirection,
  type ArtifactListFilter,
  type ArtifactListPage,
  type ArtifactListSort,
  type ArtifactListView,
} from '@directivebench/database';
import { z } from 'zod';
import {
  ARTIFACT_LIST_PARAMS,
  parseField,
  type ParsedParams,
  type SearchParams,
} from './artifacts';
import { formatCount } from './utils';

const viewParamSchemas = {
  sort: z.enum(ARTIFACT_LIST_SORTS),
  dir: z.enum(['asc', 'desc']),
  page: z
    .string()
    .regex(/^[1-9]\d{0,8}$/)
    .transform(Number),
} as const;

/** The list's order and page from the URL (SPEC-129); invalid values are dropped and named. */
export function parseArtifactListView(params: SearchParams): ParsedParams<ArtifactListView> {
  const invalid: string[] = [];
  const sort = parseField(params, 'sort', viewParamSchemas.sort, invalid);
  const dir = parseField(params, 'dir', viewParamSchemas.dir, invalid);
  const page = parseField(params, 'page', viewParamSchemas.page, invalid);
  return {
    value: {
      ...(sort === undefined ? {} : { sort }),
      ...(dir === undefined ? {} : { dir }),
      ...(page === undefined ? {} : { page }),
    },
    invalid,
  };
}

/** The order a view lists in, with its defaults applied. */
function resolvedOrder(view: ArtifactListView): {
  sort: ArtifactListSort;
  dir: ArtifactListDirection;
} {
  const sort = view.sort ?? 'name';
  return { sort, dir: view.dir ?? defaultListDirection(sort) };
}

/**
 * A link to the artifacts list: the filters in `ARTIFACT_LIST_PARAMS` order, then the order only
 * when it is not the default (name ascending) and the page only after the first, so the plain
 * list stays `/artifacts`. A fragment is appended as given.
 */
export function artifactListHref(
  filter: ArtifactListFilter,
  view: ArtifactListView = {},
  fragment = '',
): string {
  const query = new URLSearchParams();
  for (const name of ARTIFACT_LIST_PARAMS) {
    const value = filter[name];
    if (value !== undefined) query.set(name, value);
  }
  const { sort, dir } = resolvedOrder(view);
  if (sort !== 'name' || dir !== 'asc') {
    query.set('sort', sort);
    if (dir !== defaultListDirection(sort)) query.set('dir', dir);
  }
  if (view.page !== undefined && view.page > 1) query.set('page', String(view.page));
  const search = query.toString();
  return `/artifacts${search ? `?${search}` : ''}${fragment}`;
}

/**
 * The hidden fields that keep the order when the filter form is applied; the page is not kept, so
 * new filters start on page 1 (SPEC-129 UI/UX).
 */
export function listViewFields(view: ArtifactListView): { name: string; value: string }[] {
  const { sort, dir } = resolvedOrder(view);
  if (sort === 'name' && dir === 'asc') return [];
  return [
    { name: 'sort', value: sort },
    ...(dir === defaultListDirection(sort) ? [] : [{ name: 'dir', value: dir }]),
  ];
}

const SORT_LABELS: Record<ArtifactListSort, string> = {
  name: 'Name',
  type: 'Type',
  score: 'Latest score',
  delta: 'vs. baseline',
  evaluated: 'Last evaluation',
};

/** A sortable column header (SPEC-129 UI/UX): a link, its accessible name and `aria-sort`. */
export interface SortHeader {
  label: string;
  href: string;
  /** "Name, sorted ascending" on the active column; the label alone otherwise. */
  accessibleName: string;
  /** Set on the active column only. */
  ariaSort: 'ascending' | 'descending' | undefined;
  /** The active column's direction, for its arrow icon. */
  direction: ArtifactListDirection | undefined;
}

/**
 * The header of a sortable column. Its link keeps the filters and drops the page; on the active
 * column it flips the direction, on another it sorts by that column in its default direction.
 */
export function sortHeader(
  column: ArtifactListSort,
  filter: ArtifactListFilter,
  view: ArtifactListView,
): SortHeader {
  const { sort, dir } = resolvedOrder(view);
  const label = SORT_LABELS[column];
  if (column !== sort) {
    return {
      label,
      href: artifactListHref(filter, { sort: column }),
      accessibleName: label,
      ariaSort: undefined,
      direction: undefined,
    };
  }
  const ariaSort = dir === 'asc' ? 'ascending' : 'descending';
  return {
    label,
    href: artifactListHref(filter, { sort, dir: dir === 'asc' ? 'desc' : 'asc' }),
    accessibleName: `${label}, sorted ${ariaSort}`,
    ariaSort,
    direction: dir,
  };
}

/** The pagination under the table (SPEC-129 UI/UX); null when everything fits on one page. */
export interface PaginationModel {
  /** "Showing 51-100 of 1,234 artifacts": a hyphen, never an en dash (AGENTS.md §7). */
  summary: string;
  /** "Page 2 of 25". */
  position: string;
  /** Absent on the first page. */
  previousHref: string | null;
  /** Absent on the last page. */
  nextHref: string | null;
}

export function paginationModel(
  list: Pick<ArtifactListPage, 'total' | 'page' | 'pageCount'>,
  filter: ArtifactListFilter,
  view: ArtifactListView,
): PaginationModel | null {
  const { total, page, pageCount } = list;
  if (pageCount <= 1) return null;
  const first = (page - 1) * ARTIFACT_LIST_PAGE_SIZE + 1;
  const last = Math.min(page * ARTIFACT_LIST_PAGE_SIZE, total);
  const at = (target: number) => artifactListHref(filter, { ...view, page: target });
  return {
    summary: `Showing ${formatCount(first)}-${formatCount(last)} of ${formatCount(total)} artifacts`,
    position: `Page ${formatCount(page)} of ${formatCount(pageCount)}`,
    previousHref: page > 1 ? at(page - 1) : null,
    nextHref: page < pageCount ? at(page + 1) : null,
  };
}

/** The notice for a page past the last one, which shows the last page instead; null otherwise. */
export function pageNotice(list: Pick<ArtifactListPage, 'page' | 'requestedPage'>): string | null {
  if (list.requestedPage <= list.page) return null;
  return `Page ${formatCount(list.requestedPage)} does not exist; showing page ${formatCount(list.page)}, the last.`;
}
