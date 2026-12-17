import { ARTIFACT_TYPES } from '@directivebench/core';
import {
  hasArtifacts,
  listActiveCategoryNames,
  listArtifactIds,
  listArtifacts,
  listCategories,
  listRepositories,
  withReadTransaction,
  type ArtifactListItem,
} from '@directivebench/database';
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
import { Input } from '@/components/ui/input';
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select';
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
import { getDatabase } from '@/lib/db';
import { isMockAgent } from '@/lib/mock-agent';
import { artifactLinkName, latestRunStatusName } from '@/lib/row-names';
import { formatDate, formatDelta, formatScore } from '@/lib/utils';
import { BulkCategoryForm } from './bulk-category-form';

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
  const { value: requested, invalid } = parseArtifactListParams(await searchParams);
  // Listed before the artifacts: a well-formed repository id or category slug that names nothing
  // is dropped and named in the notice, like an invalid value (issue 216, E2 and E5).
  const registered = await listRepositories(handle.db);
  const allCategories = await listCategories(handle.db);
  const { value: filter, unknown } = dropUnknownFilters(requested, {
    repositoryIds: registered.map((r) => r.id),
    categorySlugs: allCategories.map((c) => c.slug),
  });
  const ignored = [...invalid, ...unknown];
  const filtered = Object.keys(filter).length > 0;
  // The page and the bulk row's ids come from one snapshot (SPEC-124 §19, SPEC-129).
  const { list, listedIds } = await withReadTransaction(handle, async (db) => ({
    list: await listArtifacts(db, filter),
    listedIds: await listArtifactIds(db, filter),
  }));
  const artifacts = list.items;
  const registryEmpty = artifacts.length === 0 && (!filtered || !(await hasArtifacts(handle.db)));
  const repositories = repositoryOptions(registered);
  // Active categories, plus the filtered one when it is archived (FR-124-15).
  const categories = categoryFilterOptions(allCategories, filter.category);
  const notice = filterNotice(invalid, unknown);
  // The bulk row's count and fingerprint cover every match on every page, read in the same
  // snapshot as the table (SPEC-124 FR-124-13, §19).
  const bulk = bulkCategoryModel({
    listedIds,
    filter,
    invalid: ignored,
    active: await listActiveCategoryNames(handle.db),
  });

  // The table has eleven columns; the wide layout fits them at 1920px with the sidebar (issue 122).
  return (
    <div data-layout="wide">
      <PageHeader
        title="Artifacts"
        description="Skills, instructions and rules from every registered repository."
      />
      <Card>
        <CardContent>
          <form className="mb-4 flex flex-wrap items-end gap-inline" role="search">
            <label className="flex flex-col gap-1 text-ui text-muted-foreground">
              Search
              <Input
                name="q"
                defaultValue={filter.q ?? ''}
                maxLength={MAX_SEARCH_LENGTH}
                placeholder="Name or description"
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
            <Button type="submit" variant="outline">
              Filter
            </Button>
            {filtered || ignored.length ? (
              <Link href="/artifacts" className="h-8 px-2 text-body leading-8 underline">
                Clear filters
              </Link>
            ) : null}
          </form>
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

          {artifacts.length === 0 ? (
            <EmptyState
              title={registryEmpty ? 'No artifacts yet' : 'No artifacts match the filters'}
            >
              {registryEmpty ? (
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
                  <TH>Name</TH>
                  <TH>Type</TH>
                  <TH>Description</TH>
                  <TH>Categories</TH>
                  <TH>Repository</TH>
                  <TH className="text-right">Occurrences</TH>
                  <TH>Compatibility</TH>
                  <TH className="text-right">Latest score</TH>
                  <TH className="text-right">vs. baseline</TH>
                  <TH>Last evaluation</TH>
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
                        title={a.missing ? undefined : a.repositories.map((r) => r.name).join(', ')}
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
        </CardContent>
      </Card>
    </div>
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
