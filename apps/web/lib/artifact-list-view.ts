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
import { DISPLAY_STATUSES, type DisplayStatus } from '@directivebench/core/display-status';
import { z } from 'zod';
import {
  ARTIFACT_LIST_PARAMS,
  parseField,
  type ParsedParams,
  type SearchParams,
} from './artifacts';
import { DISPLAY_STATUS_LABELS } from './run-status';
import { formatCount } from './utils';

const viewParamSchemas = {
  sort: z.enum(ARTIFACT_LIST_SORTS),
  dir: z.enum(['asc', 'desc']),
  page: z
    .string()
    .regex(/^[1-9]\d*$/)
    // Any page past the last shows the last one, so a huge number is capped, not refused.
    .transform((value) => Math.min(Number(value), Number.MAX_SAFE_INTEGER)),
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

/**
 * The pagination under the table (SPEC-129 UI/UX); null when everything fits on one page. Its links
 * end in `#artifact-list`, the list's focus target.
 */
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
  const at = (target: number) =>
    artifactListHref(filter, { ...view, page: target }, `#${LIST_RESULTS_ID}`);
  return {
    summary: `Showing ${formatCount(first)}-${formatCount(last)} of ${formatCount(total)} artifacts`,
    position: `Page ${formatCount(page)} of ${formatCount(pageCount)}`,
    previousHref: page > 1 ? at(page - 1) : null,
    nextHref: page < pageCount ? at(page + 1) : null,
  };
}

/**
 * The notice for a page past the last one, which shows the last page instead; null otherwise. An
 * empty list has no last page to point at, so its notice only names the missing page.
 */
export function pageNotice(
  list: Pick<ArtifactListPage, 'total' | 'page' | 'requestedPage'>,
): string | null {
  if (list.requestedPage <= list.page) return null;
  const missing = `Page ${formatCount(list.requestedPage)} does not exist`;
  if (list.total === 0) return `${missing}.`;
  return `${missing}; showing page ${formatCount(list.page)}, the last.`;
}

/** The "Show" select (SPEC-129 Q4): the empty value is the default, active artifacts. */
export const LIFECYCLE_OPTIONS: readonly { value: '' | 'missing' | 'all'; label: string }[] = [
  { value: '', label: 'Active' },
  { value: 'missing', label: 'Missing' },
  { value: 'all', label: 'All' },
];

/** The "Evaluation status" select: every display status, labelled as its badge reads. */
export const STATUS_OPTIONS: readonly { value: DisplayStatus; label: string }[] =
  DISPLAY_STATUSES.map((value) => ({ value, label: DISPLAY_STATUS_LABELS[value] }));

/** The empty state's pointer to missing artifacts the default lifecycle hides (SPEC-129). */
export interface MissingMatchesHint {
  /** "No active artifacts match. 3 missing artifacts match:" */
  text: string;
  linkText: string;
  /** The same list with `lifecycle=all`. */
  href: string;
}

/**
 * The hint for an empty list under the default lifecycle when missing artifacts match the same
 * filters (also a registry that holds only missing artifacts); null otherwise.
 */
export function missingMatchesHint(
  filter: ArtifactListFilter,
  view: ArtifactListView,
  missingCount: number,
): MissingMatchesHint | null {
  if (filter.lifecycle !== undefined || missingCount === 0) return null;
  const matches = missingCount === 1 ? 'missing artifact matches' : 'missing artifacts match';
  return {
    text: `No active artifacts match. ${formatCount(missingCount)} ${matches}:`,
    linkText: 'show all',
    href: artifactListHref({ ...filter, lifecycle: 'all' }, { ...view, page: undefined }),
  };
}

/**
 * The fragment of the list itself, where focus lands after a Previous or Next link: the link may
 * be gone on the new page, which would drop focus to <body> (SPEC-129 UI/UX).
 */
export const LIST_RESULTS_ID = 'artifact-list';
/** The fragment of the chip list, where focus lands after a chip is removed (SPEC-129 UI/UX). */
export const FILTER_CHIPS_ID = 'filters';
/** The filter form's fragment, the focus target once no chip is left. */
export const FILTER_FORM_ID = 'artifact-filters';

const FILTER_LABELS: Record<keyof ArtifactListFilter, string> = {
  q: 'Search',
  type: 'Type',
  category: 'Category',
  repository: 'Repository',
  format: 'Format',
  tag: 'Tag',
  status: 'Evaluation status',
  lifecycle: 'Show',
};

/** One applied filter under the form, with a link that removes it (SPEC-129 Phase 4). */
export interface FilterChip {
  name: keyof ArtifactListFilter;
  /** "Type: skill". */
  label: string;
  /** "Remove filter Type: skill". */
  removeLabel: string;
  /** The same list without this filter, on page 1, in the same order. */
  removeHref: string;
}

/**
 * The chips of the applied filters, in `ARTIFACT_LIST_PARAMS` order. A value reads as its select
 * shows it: repositories and categories through their option labels (a shared repository name
 * adds its provider), statuses and lifecycles through their labels. The default lifecycle is no
 * filter and gets no chip. Each remove link keeps the other filters and the order, drops the page
 * and ends in the fragment that receives focus.
 */
export function filterChips(
  filter: ArtifactListFilter,
  view: ArtifactListView,
  options: {
    repositories: readonly { value: string; label: string }[];
    categories: readonly { value: string; label: string }[];
  },
): FilterChip[] {
  const optionLabel = (list: readonly { value: string; label: string }[], value: string) =>
    list.find((option) => option.value === value)?.label ?? value;
  const valueLabel = (name: keyof ArtifactListFilter, value: string): string => {
    switch (name) {
      case 'repository':
        return optionLabel(options.repositories, value);
      case 'category':
        return optionLabel(options.categories, value);
      case 'status':
        return optionLabel(STATUS_OPTIONS, value);
      case 'lifecycle':
        return optionLabel(LIFECYCLE_OPTIONS, value);
      default:
        return value;
    }
  };
  const applied = ARTIFACT_LIST_PARAMS.filter((name) => filter[name] !== undefined);
  const order = { sort: view.sort, dir: view.dir };
  return applied.map((name) => {
    const rest: ArtifactListFilter = { ...filter };
    delete rest[name];
    const label = `${FILTER_LABELS[name]}: ${valueLabel(name, filter[name] as string)}`;
    return {
      name,
      label,
      removeLabel: `Remove filter ${label}`,
      removeHref: artifactListHref(
        rest,
        order,
        `#${applied.length > 1 ? FILTER_CHIPS_ID : FILTER_FORM_ID}`,
      ),
    };
  });
}
