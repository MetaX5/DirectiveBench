import { ARTIFACT_FORMATS, ARTIFACT_TYPES } from '@directivebench/core';
import {
  hasArtifacts,
  listActiveCategoryNames,
  listArtifactIds,
  listArtifacts,
  listCategories,
  listRepositories,
  MIN_CONTENT_SEARCH_LENGTH,
  withReadTransaction,
  type ArtifactListItem,
  type ArtifactListSort,
} from '@directivebench/database';
import { ArrowDownIcon, ArrowUpIcon } from 'lucide-react';
import type { Metadata } from 'next';
import Link from 'next/link';
import {
  EmptyState,
  MockBadge,
  NotInitialized,
  PageHeader,
  StatusBadge,
  runDisplayStatus,
} from '@/components/common';
import {
  Badge,
  Button,
  Card,
  CardContent,
  TBody,
  TD,
  TH,
  THead,
  TR,
  Table,
} from '@/components/ui/primitives';
import { buttonVariants } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select';
import { Pagination } from '@/components/ui/pagination';
import {
  artifactListHref,
  FILTER_CHIPS_ID,
  FILTER_FORM_ID,
  LIFECYCLE_OPTIONS,
  LIST_RESULTS_ID,
  filterChips,
  STATUS_OPTIONS,
  listViewFields,
  missingMatchesHint,
  pageNotice,
  paginationModel,
  parseArtifactListView,
  sortHeader,
} from '@/lib/artifact-list-view';
import {
  MAX_SEARCH_LENGTH,
  dropUnknownFilters,
  filterNotice,
  parseArtifactListParams,
  repositoriesLabel,
  repositoryOptions,
  type SearchParams,
} from '@/lib/artifacts';
import { bulkCategoryModel, categoryChipLabel, categoryFilterOptions } from '@/lib/categories';
import { metadataLimits } from '@/lib/artifact-metadata';
import { getDatabase } from '@/lib/db';
import { isMockAgent } from '@/lib/mock-agent';
import { artifactLinkName, latestRunStatusName } from '@/lib/row-names';
import { formatDate, formatDelta, formatScore } from '@/lib/utils';
import { BulkCategoryForm } from './bulk-category-form';
import { FocusFragment } from './focus-fragment';

const FOCUS_TARGETS = [FILTER_CHIPS_ID, FILTER_FORM_ID, LIST_RESULTS_ID];

export const metadata: Metadata = { title: 'Artifacts' };

export default async function ArtifactsPage({
  searchParams,
}: {
  searchParams: Promise<SearchParams>;
}) {
  const handle = getDatabase();
  if (!handle)
    return (
      <>
        <PageHeader title="Artifacts" />
        <NotInitialized />
      </>
    );
  const params = await searchParams;
  const { value: requested, invalid: invalidFilters } = parseArtifactListParams(params);
  const { value: view, invalid: invalidView } = parseArtifactListView(params);
  const invalid = [...invalidFilters, ...invalidView];
  // Listed before the artifacts: a well-formed repository id or category slug that names nothing
  // is dropped and named in the notice, like an invalid value (issue 216, E2 and E5).
  const registered = await listRepositories(handle.db);
  const allCategories = await listCategories(handle.db);
  const { value: filter, unknown } = dropUnknownFilters(requested, {
    repositoryIds: registered.map((r) => r.id),
    categorySlugs: allCategories.map((c) => c.slug),
  });
  // The bulk row is refused for an ignored filter value only; the order and page never reach it.
  const ignoredFilters = [...invalidFilters, ...unknown];
  const filtered = Object.keys(filter).length > 0;
  // The page, the bulk row's ids and the empty-state counts come from one snapshot (SPEC-124 §19,
  // SPEC-129), without blocking the runner's writes.
  const { list, listedIds, missingCount, anyArtifact } = await withReadTransaction(
    handle,
    async (db) => {
      const page = await listArtifacts(db, filter, view);
      const empty = page.total === 0;
      return {
        list: page,
        listedIds: await listArtifactIds(db, filter),
        // Only an empty list under the default lifecycle points at missing matches.
        missingCount:
          empty && filter.lifecycle === undefined
            ? (await listArtifactIds(db, { ...filter, lifecycle: 'missing' })).length
            : 0,
        anyArtifact: !empty || (await hasArtifacts(db)),
      };
    },
  );
  const artifacts = list.items;
  const registryEmpty = !anyArtifact;
  const hint = missingMatchesHint(filter, view, missingCount);
  const repositories = repositoryOptions(registered);
  // Active categories, plus the filtered one when it is archived (FR-124-15).
  const categories = categoryFilterOptions(allCategories, filter.category);
  const notice = [filterNotice(invalid, unknown), pageNotice(list)].filter(Boolean).join(' ');
  // The bulk row's count and fingerprint cover every match on every page (SPEC-124 FR-124-13,
  // §19).
  const bulk = bulkCategoryModel({
    listedIds,
    filter,
    invalid: ignoredFilters,
    active: await listActiveCategoryNames(handle.db),
    pageCount: list.pageCount,
  });
  const pagination = paginationModel(list, filter, view);
  const chips = filterChips(filter, view, { repositories, categories });
  const header = (column: ArtifactListSort, className?: string) => (
    <SortableHeader model={sortHeader(column, filter, view)} className={className} />
  );

  // The table has eleven columns; the wide layout fits them at 1920px with the sidebar (issue 122).
  return (
    <div data-layout="wide">
      <PageHeader
        title="Artifacts"
        description="Skills, instructions and rules from every registered repository."
      />
      <Card>
        <CardContent>
          {/* Keyed by the applied list: a chip's Remove link navigates on the client, where an
              uncontrolled field keeps its old value, so the form remounts with the URL's values. */}
          <form
            key={artifactListHref(filter, view)}
            id={FILTER_FORM_ID}
            tabIndex={-1}
            className="mb-4 flex flex-wrap items-end gap-inline outline-none"
            role="search"
          >
            {listViewFields(view).map((field) => (
              <input key={field.name} type="hidden" name={field.name} value={field.value} />
            ))}
            <label className="flex flex-col gap-1 text-ui text-muted-foreground">
              Search
              <Input
                name="q"
                defaultValue={filter.q ?? ''}
                maxLength={MAX_SEARCH_LENGTH}
                placeholder="Name, tag or content"
                aria-describedby="search-hint"
                className="w-56"
              />
            </label>
            <label className="flex flex-col gap-1 text-ui text-muted-foreground">
              Repository
              <NativeSelect name="repository" defaultValue={filter.repository ?? ''}>
                <NativeSelectOption value="">All</NativeSelectOption>
                {repositories.map((r) => (
                  <NativeSelectOption key={r.value} value={r.value}>
                    {r.label}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </label>
            <label className="flex flex-col gap-1 text-ui text-muted-foreground">
              Type
              <NativeSelect name="type" defaultValue={filter.type ?? ''}>
                <NativeSelectOption value="">All</NativeSelectOption>
                {ARTIFACT_TYPES.map((t) => (
                  <NativeSelectOption key={t} value={t}>
                    {t}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </label>
            <label className="flex flex-col gap-1 text-ui text-muted-foreground">
              Category
              <NativeSelect name="category" defaultValue={filter.category ?? ''}>
                <NativeSelectOption value="">All</NativeSelectOption>
                {categories.map((c) => (
                  <NativeSelectOption key={c.value} value={c.value}>
                    {c.label}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </label>
            <label className="flex flex-col gap-1 text-ui text-muted-foreground">
              Format
              <NativeSelect name="format" defaultValue={filter.format ?? ''}>
                <NativeSelectOption value="">All</NativeSelectOption>
                {ARTIFACT_FORMATS.map((f) => (
                  <NativeSelectOption key={f} value={f}>
                    {f}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </label>
            <label className="flex flex-col gap-1 text-ui text-muted-foreground">
              Tag
              <Input
                name="tag"
                defaultValue={filter.tag ?? ''}
                maxLength={metadataLimits.tagLength}
                className="w-32"
              />
            </label>
            <label className="flex flex-col gap-1 text-ui text-muted-foreground">
              Evaluation status
              <NativeSelect name="status" defaultValue={filter.status ?? ''}>
                <NativeSelectOption value="">All</NativeSelectOption>
                {STATUS_OPTIONS.map((o) => (
                  <NativeSelectOption key={o.value} value={o.value}>
                    {o.label}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </label>
            <label className="flex flex-col gap-1 text-ui text-muted-foreground">
              Show
              <NativeSelect name="lifecycle" defaultValue={filter.lifecycle ?? ''}>
                {LIFECYCLE_OPTIONS.map((o) => (
                  <NativeSelectOption key={o.value} value={o.value}>
                    {o.label}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </label>
            <Button type="submit" variant="outline">
              Filter
            </Button>
            {filtered || invalid.length || unknown.length ? (
              // Clearing the filters keeps the order, as a chip's Remove link does.
              <Link
                href={artifactListHref({}, { sort: view.sort, dir: view.dir })}
                className="h-8 px-2 text-body leading-8 underline"
              >
                Clear filters
              </Link>
            ) : null}
          </form>
          {/* SPEC-129 Q2: shorter queries match name, slug, description and tags only. */}
          <p id="search-hint" className="-mt-2 mb-4 text-ui text-muted-foreground">
            Content is searched from {MIN_CONTENT_SEARCH_LENGTH} characters.
          </p>
          <FocusFragment targets={FOCUS_TARGETS} state={artifactListHref(filter, view)} />
          {chips.length > 0 ? (
            // Focus lands here after a chip's Remove link (its URL ends in #filters).
            <ul
              id={FILTER_CHIPS_ID}
              tabIndex={-1}
              aria-label="Applied filters"
              className="mb-4 flex flex-wrap gap-inline outline-none"
            >
              {chips.map((chip) => (
                <li
                  key={chip.name}
                  className="flex max-w-full min-w-0 items-center gap-inline-tight"
                >
                  <Badge variant="secondary" className="min-w-0 shrink break-all">
                    {chip.label}
                  </Badge>
                  <Link
                    href={chip.removeHref}
                    aria-label={chip.removeLabel}
                    className={buttonVariants({ variant: 'outline', size: 'sm' })}
                  >
                    Remove
                  </Link>
                </li>
              ))}
            </ul>
          ) : null}
          {notice ? (
            <p
              role="status"
              data-testid="filter-notice"
              className="mb-4 text-body text-muted-foreground"
            >
              {notice}
            </p>
          ) : null}
          <BulkCategoryForm model={bulk} />

          {/* Focus lands here after a Previous or Next link (its URL ends in #artifact-list). */}
          <div id={LIST_RESULTS_ID} tabIndex={-1} className="outline-none">
            {artifacts.length === 0 ? (
              <EmptyState
                title={registryEmpty ? 'No artifacts yet' : 'No artifacts match the filters'}
              >
                {hint ? (
                  <span data-testid="missing-hint">
                    {hint.text}{' '}
                    <Link href={hint.href} className="underline">
                      {hint.linkText}
                    </Link>
                    .
                  </span>
                ) : registryEmpty ? (
                  <>
                    Register and scan a repository on the{' '}
                    <Link href="/repositories" className="underline">
                      Repositories
                    </Link>{' '}
                    page, or run <code className="font-mono">npx directivebench demo</code> to load
                    the bundled example skill.
                  </>
                ) : null}
              </EmptyState>
            ) : (
              <Table>
                <THead>
                  <TR>
                    {header('name')}
                    {header('type')}
                    <TH>Description</TH>
                    <TH>Categories</TH>
                    <TH>Repository</TH>
                    <TH className="text-right">Occurrences</TH>
                    <TH>Compatibility</TH>
                    {header('score', 'text-right')}
                    {header('delta', 'text-right')}
                    {header('evaluated')}
                    <TH>Status</TH>
                  </TR>
                </THead>
                <TBody>
                  {artifacts.map((a) => {
                    const e = a.latestEvaluation;
                    return (
                      <TR key={a.id} data-artifact-id={a.id}>
                        {/* Names can be paths (`dir/AGENTS.md`) or snake_case and repository names
                          one long word: they wrap anywhere, within a minimum width. */}
                        <TD className="min-w-40 font-medium wrap-anywhere">
                          <Link
                            href={`/artifacts/${a.id}`}
                            className="hover:underline"
                            aria-label={artifactLinkName(a)}
                          >
                            {a.name}
                          </Link>
                          <span className="ml-1 text-ui text-muted-foreground">
                            v{a.latestVersion}
                          </span>
                          {/* A name another artifact has, of any type, adds the slug (issue 236,
                            L2). It wraps at its hyphens inside the cell (issue 122). */}
                          {a.nameShared ? (
                            <span
                              className="text-ui font-normal text-muted-foreground"
                              data-testid="artifact-slug"
                            >
                              , slug <span className="font-mono">{a.slug}</span>
                            </span>
                          ) : null}
                          {/* Same name and format as another artifact (SPEC-126 §11.4 G1, G2):
                            on its own line, so it never widens the column (issue 122). */}
                          {a.possibleDuplicates > 0 ? (
                            <div className="mt-1">
                              <Badge
                                variant="outline"
                                className="whitespace-nowrap"
                                data-testid="possible-duplicate"
                              >
                                Possible duplicate
                              </Badge>
                            </div>
                          ) : null}
                        </TD>
                        <TD>
                          <Badge variant="outline">{a.type}</Badge>
                        </TD>
                        <TD
                          className="max-w-60 truncate text-muted-foreground"
                          title={a.description ?? ''}
                        >
                          {a.description ?? 'No description'}
                        </TD>
                        <TD>
                          <div className="flex flex-wrap gap-1">
                            {/* Active categories first, then archived ones, muted (FR-124-14).
                              Badges break only between words (SPEC-101, issue 122). */}
                            {a.categories.map((c) => (
                              <Badge key={c.slug} variant={c.archived ? 'muted' : 'secondary'}>
                                {/* Same chip text as another category: the slug tells them apart
                                  (issue 227, K5). One inline span, since the Badge is a flex box. */}
                                {c.chipShared ? (
                                  <span className="min-w-0" data-testid="category-slug">
                                    {categoryChipLabel(c)}, slug{' '}
                                    <span className="font-mono">{c.slug}</span>
                                  </span>
                                ) : (
                                  categoryChipLabel(c)
                                )}
                              </Badge>
                            ))}
                          </div>
                        </TD>
                        <TD
                          className="min-w-32 text-ui text-muted-foreground wrap-anywhere"
                          title={
                            a.missing ? undefined : a.repositories.map((r) => r.name).join(', ')
                          }
                        >
                          {/* No active occurrence anywhere: missing (SPEC-125 FR-125-11, D5). */}
                          {a.missing ? (
                            <Badge variant="muted">Missing</Badge>
                          ) : (
                            repositoriesLabel(a.repositories)
                          )}
                        </TD>
                        <TD className="text-right tabular-nums">{a.occurrenceCount}</TD>
                        <TD
                          className="text-ui text-muted-foreground"
                          title="Agent compatibility validation is planned"
                        >
                          Not validated
                        </TD>
                        <TD className="text-right tabular-nums" data-testid="latest-score">
                          {/* min-w-max keeps the mock label on one line in the table. */}
                          <div className="flex min-w-max flex-col items-end gap-1">
                            <span>{formatScore(e?.candidateScore)}</span>
                            {isMockAgent(e?.agentAdapterId) ? <MockBadge /> : null}
                          </div>
                        </TD>
                        <TD className="text-right tabular-nums">{formatDelta(e?.delta)}</TD>
                        <TD className="text-ui text-muted-foreground">
                          {e ? formatDate(e.finishedAt ?? e.startedAt) : 'Not run'}
                        </TD>
                        <TD>
                          {e ? (
                            <LatestRunLink artifact={a} evaluation={e} />
                          ) : (
                            <StatusBadge status="not-tested" />
                          )}
                        </TD>
                      </TR>
                    );
                  })}
                </TBody>
              </Table>
            )}
            {pagination ? <Pagination {...pagination} className="mt-4" /> : null}
          </div>
        </CardContent>
      </Card>
    </div>
  );
}

/**
 * A sortable column header (SPEC-129): a link that sorts by the column, `aria-sort` and an arrow
 * on the active one. The link's name carries the order ("Name, sorted ascending").
 */
function SortableHeader({
  model,
  className,
}: {
  model: ReturnType<typeof sortHeader>;
  className?: string;
}) {
  const Arrow = model.direction === 'desc' ? ArrowDownIcon : ArrowUpIcon;
  return (
    <TH className={className} aria-sort={model.ariaSort}>
      <Link
        href={model.href}
        aria-label={model.accessibleName}
        className="inline-flex items-center gap-1 outline-none hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-solid focus-visible:outline-ring"
      >
        {model.label}
        {model.direction ? <Arrow aria-hidden className="size-3.5" /> : null}
      </Link>
    </TH>
  );
}

/** The Status cell's link to the latest run, named for its artifact (issue 227, extra scope). */
function LatestRunLink({
  artifact,
  evaluation,
}: {
  artifact: { name: string; slug: string };
  evaluation: NonNullable<ArtifactListItem['latestEvaluation']>;
}) {
  const status = runDisplayStatus({
    ...evaluation,
    summary: { candidateOutcome: evaluation.candidateOutcome },
  });
  return (
    <Link href={`/results/${evaluation.runId}`} aria-label={latestRunStatusName(status, artifact)}>
      <StatusBadge status={status} />
    </Link>
  );
}
