import { describe, expect, it } from 'vitest';
import {
  ARTIFACT_LIST_PAGE_SIZE,
  defaultListDirection,
  importArtifactVersion,
  importSuiteVersion,
  listArtifactIds,
  listArtifacts,
  type ArtifactListFilter,
  type ArtifactListSort,
  type ArtifactListView,
  type DatabaseHandle,
} from '../src/index';
import { artifactInput, seedRun, suiteInput } from './support/fixtures';
import { useTestDatabase } from './support/test-database';

const getHandle = useTestDatabase();

interface RunSpec {
  startedAt: string;
  finishedAt?: string | null;
  status?: string;
  verdict?: string | null;
  summary?: Record<string, unknown> | null;
  /** Fixed run id, to pin the tie-break on equal `started_at`. */
  id?: string;
}

/** Imports one artifact in its own repository folder and returns its ids. */
async function artifact(
  handle: DatabaseHandle,
  slug: string,
  options: { name?: string; type?: 'skill' | 'rule' } = {},
) {
  const imported = await importArtifactVersion(
    handle,
    artifactInput(slug, {
      path: `.agents/skills/${slug}`,
      slug,
      name: options.name ?? slug,
      type: options.type ?? 'skill',
    }),
  );
  return { id: imported.artifactId, versionId: imported.versionId };
}

async function suiteVersion(handle: DatabaseHandle): Promise<string> {
  return (await importSuiteVersion(handle, suiteInput('h'))).versionId;
}

/** Stores a run of `versionId` with the given timestamps and summary. */
async function run(
  handle: DatabaseHandle,
  versionId: string,
  suiteVersionId: string,
  spec: RunSpec,
): Promise<string> {
  const created = await seedRun(handle, { artifactVersionId: versionId, suiteVersionId });
  const id = spec.id ?? created;
  handle.sqlite
    .prepare(
      `update benchmark_runs set id = ?, started_at = ?, finished_at = ?, status = ?, verdict = ?,
         summary = ? where id = ?`,
    )
    .run(
      id,
      spec.startedAt,
      spec.finishedAt ?? null,
      spec.status ?? 'completed',
      spec.verdict === undefined ? 'improved' : spec.verdict,
      spec.summary === null ? null : JSON.stringify(spec.summary ?? {}),
      created,
    );
  return id;
}

function summary(score: number | null, delta: number | null, outcome = 'passed') {
  return { candidateOutcome: outcome, candidate: { meanScore: score }, delta };
}

async function slugs(handle: DatabaseHandle, view: ArtifactListView): Promise<string[]> {
  return (await listArtifacts(handle.db, {}, view)).items.map((item) => item.slug);
}

describe('listArtifacts sorting (SPEC-129)', () => {
  async function seedSortable(handle: DatabaseHandle) {
    const suite = await suiteVersion(handle);
    const alpha = await artifact(handle, 'alpha', { type: 'skill' });
    const beta = await artifact(handle, 'beta', { type: 'rule' });
    const gamma = await artifact(handle, 'gamma', { type: 'skill' });
    // `delta-art` has a run without a score or delta; `epsilon` has no run at all.
    const deltaArt = await artifact(handle, 'delta-art', { type: 'rule' });
    await artifact(handle, 'epsilon', { type: 'skill' });
    await run(handle, alpha.versionId, suite, {
      startedAt: '2026-01-01T00:00:00.000Z',
      finishedAt: '2026-01-05T00:00:00.000Z',
      summary: summary(0.5, -0.1),
    });
    await run(handle, beta.versionId, suite, {
      startedAt: '2026-01-02T00:00:00.000Z',
      finishedAt: '2026-01-02T00:10:00.000Z',
      summary: summary(0.9, 0.3),
    });
    await run(handle, gamma.versionId, suite, {
      startedAt: '2026-01-03T00:00:00.000Z',
      summary: summary(0.1, 0),
    });
    await run(handle, deltaArt.versionId, suite, {
      startedAt: '2026-01-04T00:00:00.000Z',
      status: 'running',
      verdict: null,
      summary: null,
    });
  }

  it('orders by name ascending by default and by every key in both directions', async () => {
    const handle = getHandle();
    await seedSortable(handle);
    expect(await slugs(handle, {})).toEqual(['alpha', 'beta', 'delta-art', 'epsilon', 'gamma']);
    expect(await slugs(handle, { sort: 'name', dir: 'desc' })).toEqual([
      'gamma',
      'epsilon',
      'delta-art',
      'beta',
      'alpha',
    ]);
    // Ties on the type fall back to the name.
    expect(await slugs(handle, { sort: 'type' })).toEqual([
      'beta',
      'delta-art',
      'alpha',
      'epsilon',
      'gamma',
    ]);
    expect(await slugs(handle, { sort: 'type', dir: 'desc' })).toEqual([
      'alpha',
      'epsilon',
      'gamma',
      'beta',
      'delta-art',
    ]);
    // Empty values (no score, no run) sort last in both directions, by name among themselves.
    expect(await slugs(handle, { sort: 'score' })).toEqual([
      'beta',
      'alpha',
      'gamma',
      'delta-art',
      'epsilon',
    ]);
    expect(await slugs(handle, { sort: 'score', dir: 'asc' })).toEqual([
      'gamma',
      'alpha',
      'beta',
      'delta-art',
      'epsilon',
    ]);
    expect(await slugs(handle, { sort: 'delta' })).toEqual([
      'beta',
      'gamma',
      'alpha',
      'delta-art',
      'epsilon',
    ]);
    expect(await slugs(handle, { sort: 'delta', dir: 'asc' })).toEqual([
      'alpha',
      'gamma',
      'beta',
      'delta-art',
      'epsilon',
    ]);
    // "Last evaluation" is when the run finished, or started while it runs.
    expect(await slugs(handle, { sort: 'evaluated' })).toEqual([
      'alpha',
      'delta-art',
      'gamma',
      'beta',
      'epsilon',
    ]);
    expect(await slugs(handle, { sort: 'evaluated', dir: 'asc' })).toEqual([
      'beta',
      'gamma',
      'delta-art',
      'alpha',
      'epsilon',
    ]);
  });

  it('breaks ties on the sort key by name, then id', async () => {
    const handle = getHandle();
    const suite = await suiteVersion(handle);
    const first = await artifact(handle, 'same-b');
    const second = await artifact(handle, 'same-a');
    const other = await artifact(handle, 'other', { name: 'Other' });
    // Two artifacts with one name (the import would match them as one).
    handle.sqlite.exec("update artifacts set name = 'Same' where slug in ('same-a', 'same-b')");
    for (const target of [first, second, other]) {
      await run(handle, target.versionId, suite, {
        startedAt: '2026-01-01T00:00:00.000Z',
        summary: summary(0.5, 0.1),
      });
    }
    const byId = [first, second].map((a) => a.id).sort();
    const listed = (await listArtifacts(handle.db, {}, { sort: 'score' })).items.map((a) => a.id);
    expect(listed).toEqual([other.id, ...byId]);
    const desc = (await listArtifacts(handle.db, {}, { sort: 'name', dir: 'desc' })).items;
    expect(desc.map((a) => a.id)).toEqual([...byId, other.id]);
  });

  it('shows, sorts by and keeps the same latest run when two runs share a start time', async () => {
    const handle = getHandle();
    const suite = await suiteVersion(handle);
    const tied = await artifact(handle, 'tied');
    const peer = await artifact(handle, 'peer');
    const startedAt = '2026-01-01T00:00:00.000Z';
    await run(handle, tied.versionId, suite, {
      id: 'run_a',
      startedAt,
      summary: summary(0.9, 0.4),
    });
    await run(handle, tied.versionId, suite, {
      id: 'run_b',
      startedAt,
      verdict: 'regressed',
      summary: summary(0.1, -0.4, 'failed'),
    });
    await run(handle, peer.versionId, suite, { startedAt, summary: summary(0.5, 0) });
    // run_b wins the tie (run id descending): its score 0.1 sorts below the peer's 0.5 ...
    const listed = (await listArtifacts(handle.db, {}, { sort: 'score' })).items;
    expect(listed.map((a) => a.slug)).toEqual(['peer', 'tied']);
    // ... and the row shows that same run, not the other one with the same start time.
    expect(listed[1]?.latestEvaluation).toMatchObject({
      runId: 'run_b',
      verdict: 'regressed',
      candidateScore: 0.1,
    });
  });

  it('gives text keys an ascending and numeric keys a descending default', () => {
    const expected: Record<ArtifactListSort, 'asc' | 'desc'> = {
      name: 'asc',
      type: 'asc',
      score: 'desc',
      delta: 'desc',
      evaluated: 'desc',
    };
    for (const [sort, dir] of Object.entries(expected)) {
      expect(defaultListDirection(sort as ArtifactListSort)).toBe(dir);
    }
  });
});

describe('listArtifacts pagination (SPEC-129)', () => {
  function insertArtifacts(handle: DatabaseHandle, count: number): void {
    const now = new Date().toISOString();
    const insert = handle.sqlite.prepare(
      `insert into artifacts (id, slug, name, type, description, created_at, updated_at)
       values (?, ?, ?, 'skill', null, ?, ?)`,
    );
    handle.sqlite.exec('begin');
    for (let i = 0; i < count; i += 1) {
      const n = String(i).padStart(3, '0');
      insert.run(`art_${n}`, `a-${n}`, `a-${n}`, now, now);
    }
    handle.sqlite.exec('commit');
  }

  it('counts pages for 0, 50 and 51 matches', async () => {
    const handle = getHandle();
    expect(await listArtifacts(handle.db, { lifecycle: 'all' })).toEqual({
      items: [],
      total: 0,
      page: 1,
      pageCount: 1,
      requestedPage: 1,
    });
    insertArtifacts(handle, ARTIFACT_LIST_PAGE_SIZE);
    expect(await listArtifacts(handle.db, { lifecycle: 'all' })).toMatchObject({
      total: 50,
      pageCount: 1,
    });
    handle.sqlite.exec(
      `insert into artifacts (id, slug, name, type, created_at, updated_at)
       values ('art_zzz', 'zzz', 'zzz', 'rule', 'now', 'now')`,
    );
    const first = await listArtifacts(handle.db, { lifecycle: 'all' });
    expect(first).toMatchObject({ total: 51, page: 1, pageCount: 2 });
    expect(first.items).toHaveLength(50);
    const second = await listArtifacts(handle.db, { lifecycle: 'all' }, { page: 2 });
    expect(second.items.map((a) => a.slug)).toEqual(['zzz']);
  });

  it('shows the last page for a page past it and the first for one below 1', async () => {
    const handle = getHandle();
    insertArtifacts(handle, 120);
    const past = await listArtifacts(handle.db, { lifecycle: 'all' }, { page: 9 });
    expect(past).toMatchObject({ page: 3, pageCount: 3, requestedPage: 9, total: 120 });
    expect(past.items.map((a) => a.slug)).toEqual(
      Array.from({ length: 20 }, (_, i) => `a-${String(100 + i).padStart(3, '0')}`),
    );
    expect(await listArtifacts(handle.db, { lifecycle: 'all' }, { page: 0 })).toMatchObject({
      page: 1,
      requestedPage: 0,
    });
  });

  it('pages never overlap and together equal the bulk ids in any sort', async () => {
    const handle = getHandle();
    insertArtifacts(handle, 120);
    const bulk = await listArtifactIds(handle.db, { lifecycle: 'all' });
    for (const view of [{}, { sort: 'name', dir: 'desc' }, { sort: 'score' }] as const) {
      const pages = await Promise.all(
        [1, 2, 3].map(
          async (page) =>
            (await listArtifacts(handle.db, { lifecycle: 'all' }, { ...view, page })).items,
        ),
      );
      const ids = pages.flat().map((a) => a.id);
      expect(new Set(ids).size).toBe(120);
      expect([...ids].sort()).toEqual([...bulk].sort());
    }
  });
});

describe('listArtifacts filters format, tag, status and lifecycle (SPEC-129)', () => {
  const team = { provider: 'local-directory', name: 'team', location: '/srv/team' } as const;
  const client = { provider: 'local-git', name: 'client', location: '/srv/client' } as const;

  async function seedFilterable(handle: DatabaseHandle) {
    const suite = await suiteVersion(handle);
    const imported = async (
      slug: string,
      repository: typeof team | typeof client,
      format: 'skill-md' | 'cursor-rule' = 'skill-md',
    ) =>
      importArtifactVersion(
        handle,
        artifactInput(slug, {
          repository,
          path: `.agents/skills/${slug}`,
          slug,
          format,
          ...(format === 'cursor-rule' ? { type: 'rule' as const } : {}),
        }),
      );
    const passing = await imported('passing', team);
    const regressed = await imported('regressed', team, 'cursor-rule');
    await imported('untested', client);
    const gone = await imported('gone', team);
    await run(handle, passing.versionId, suite, {
      startedAt: '2026-01-01T00:00:00.000Z',
      summary: summary(1, 0.2),
    });
    await run(handle, regressed.versionId, suite, {
      startedAt: '2026-01-01T00:00:00.000Z',
      verdict: 'regressed',
      summary: summary(0.2, -0.5, 'failed'),
    });
    // `gone` is missing: its only occurrence, in team, was removed.
    handle.sqlite
      .prepare(`update artifact_occurrences set status = 'removed' where artifact_id = ?`)
      .run(gone.artifactId);
    handle.sqlite
      .prepare(`update artifacts set tags = ? where slug = ?`)
      .run(JSON.stringify(['review', 'a"b\\c,[d']), 'passing');
    handle.sqlite
      .prepare(`update artifacts set tags = ? where slug = ?`)
      .run(JSON.stringify(['review-2']), 'gone');
    const repositoryIds = Object.fromEntries(
      handle.sqlite
        .prepare('select name, id from repositories')
        .all()
        .map((row) => [String(row.name), String(row.id)]),
    );
    return { team: repositoryIds.team as string, client: repositoryIds.client as string };
  }

  async function matched(handle: DatabaseHandle, filter: ArtifactListFilter): Promise<string[]> {
    const listed = (await listArtifacts(handle.db, filter)).items.map((item) => item.slug);
    // The bulk recomputation matches exactly the listed artifacts for every key (SPEC-124 §19).
    const bulk = await listArtifactIds(handle.db, filter);
    const ids = (await listArtifacts(handle.db, filter)).items.map((item) => item.id);
    expect(bulk, JSON.stringify(filter)).toEqual(ids);
    return listed;
  }

  it('hides missing artifacts by default and shows them under missing and all', async () => {
    const handle = getHandle();
    await seedFilterable(handle);
    expect(await matched(handle, {})).toEqual(['passing', 'regressed', 'untested']);
    expect(await matched(handle, { lifecycle: 'active' })).toEqual([
      'passing',
      'regressed',
      'untested',
    ]);
    expect(await matched(handle, { lifecycle: 'missing' })).toEqual(['gone']);
    expect(await matched(handle, { lifecycle: 'all' })).toEqual([
      'gone',
      'passing',
      'regressed',
      'untested',
    ]);
    const [gone] = (await listArtifacts(handle.db, { lifecycle: 'missing' })).items;
    expect(gone).toMatchObject({ missing: true, occurrenceCount: 0 });
  });

  it('matches a repository through active occurrences, or any occurrence for missing and all', async () => {
    const handle = getHandle();
    const repositories = await seedFilterable(handle);
    expect(await matched(handle, { repository: repositories.team })).toEqual([
      'passing',
      'regressed',
    ]);
    expect(await matched(handle, { repository: repositories.team, lifecycle: 'missing' })).toEqual([
      'gone',
    ]);
    expect(await matched(handle, { repository: repositories.team, lifecycle: 'all' })).toEqual([
      'gone',
      'passing',
      'regressed',
    ]);
    expect(await matched(handle, { repository: repositories.client, lifecycle: 'all' })).toEqual([
      'untested',
    ]);
    expect(
      await matched(handle, { repository: repositories.client, lifecycle: 'missing' }),
    ).toEqual([]);
  });

  it('filters by format and by one exact tag', async () => {
    const handle = getHandle();
    await seedFilterable(handle);
    expect(await matched(handle, { format: 'cursor-rule' })).toEqual(['regressed']);
    expect(await matched(handle, { format: 'skill-md' })).toEqual(['passing', 'untested']);
    expect(await matched(handle, { tag: 'review' })).toEqual(['passing']);
    // A tag is compared whole and literally: no substring, no JSON text, no match across tags.
    expect(await matched(handle, { tag: 'a"b\\c,[d' })).toEqual(['passing']);
    expect(await matched(handle, { tag: 'revi' })).toEqual([]);
    expect(await matched(handle, { tag: 'review","a' })).toEqual([]);
    expect(await matched(handle, { tag: 'review-2', lifecycle: 'all' })).toEqual(['gone']);
  });

  it('filters by the display status of the latest run, not tested without one', async () => {
    const handle = getHandle();
    await seedFilterable(handle);
    expect(await matched(handle, { status: 'passed' })).toEqual(['passing']);
    expect(await matched(handle, { status: 'regression' })).toEqual(['regressed']);
    expect(await matched(handle, { status: 'not-tested' })).toEqual(['untested']);
    expect(await matched(handle, { status: 'not-tested', lifecycle: 'missing' })).toEqual(['gone']);
    expect(await matched(handle, { status: 'error' })).toEqual([]);
  });

  it('combines every filter with AND', async () => {
    const handle = getHandle();
    const repositories = await seedFilterable(handle);
    expect(
      await matched(handle, {
        repository: repositories.team,
        format: 'skill-md',
        tag: 'review',
        status: 'passed',
        type: 'skill',
        q: 'pass',
      }),
    ).toEqual(['passing']);
    expect(await matched(handle, { repository: repositories.team, status: 'not-tested' })).toEqual(
      [],
    );
  });

  it('filters the status in every batch of the bulk path', async () => {
    const handle = getHandle();
    const suite = await suiteVersion(handle);
    // More artifacts than one batch of the bulk path (1,000), every third one with a passing run.
    const passing: string[] = [];
    for (let i = 0; i < 1_005; i += 1) {
      const slug = `bulk-${String(i).padStart(4, '0')}`;
      handle.sqlite
        .prepare(
          `insert into artifacts (id, slug, name, type, created_at, updated_at)
           values (?, ?, ?, 'skill', 'now', 'now')`,
        )
        .run(`art_${slug}`, slug, slug);
      if (i % 3 === 0) {
        handle.sqlite
          .prepare(
            `insert into artifact_versions (id, artifact_id, version, content_hash, format,
               primary_file, files, parsed_metadata, created_at)
             values (?, ?, 1, 'h', 'skill-md', 'SKILL.md', '[]', '{}', 'now')`,
          )
          .run(`ver_${slug}`, `art_${slug}`);
        await run(handle, `ver_${slug}`, suite, {
          startedAt: '2026-01-01T00:00:00.000Z',
          summary: summary(1, 0),
        });
        passing.push(`art_${slug}`);
      }
    }
    expect(await listArtifactIds(handle.db, { status: 'passed', lifecycle: 'all' })).toEqual(
      passing,
    );
    expect(
      await listArtifactIds(handle.db, { status: 'not-tested', lifecycle: 'all' }),
    ).toHaveLength(1_005 - passing.length);
  }, 60_000);
});
