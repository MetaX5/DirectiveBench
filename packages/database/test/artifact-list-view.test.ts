import { describe, expect, it } from 'vitest';
import {
  ARTIFACT_LIST_PAGE_SIZE,
  defaultListDirection,
  importArtifactVersion,
  importSuiteVersion,
  listArtifactIds,
  listArtifacts,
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
    expect(await listArtifacts(handle.db)).toEqual({
      items: [],
      total: 0,
      page: 1,
      pageCount: 1,
      requestedPage: 1,
    });
    insertArtifacts(handle, ARTIFACT_LIST_PAGE_SIZE);
    expect(await listArtifacts(handle.db)).toMatchObject({ total: 50, pageCount: 1 });
    handle.sqlite.exec(
      `insert into artifacts (id, slug, name, type, created_at, updated_at)
       values ('art_zzz', 'zzz', 'zzz', 'rule', 'now', 'now')`,
    );
    const first = await listArtifacts(handle.db);
    expect(first).toMatchObject({ total: 51, page: 1, pageCount: 2 });
    expect(first.items).toHaveLength(50);
    const second = await listArtifacts(handle.db, {}, { page: 2 });
    expect(second.items.map((a) => a.slug)).toEqual(['zzz']);
  });

  it('shows the last page for a page past it and the first for one below 1', async () => {
    const handle = getHandle();
    insertArtifacts(handle, 120);
    const past = await listArtifacts(handle.db, {}, { page: 9 });
    expect(past).toMatchObject({ page: 3, pageCount: 3, requestedPage: 9, total: 120 });
    expect(past.items.map((a) => a.slug)).toEqual(
      Array.from({ length: 20 }, (_, i) => `a-${String(100 + i).padStart(3, '0')}`),
    );
    expect(await listArtifacts(handle.db, {}, { page: 0 })).toMatchObject({
      page: 1,
      requestedPage: 0,
    });
  });

  it('pages never overlap and together equal the bulk ids in any sort', async () => {
    const handle = getHandle();
    insertArtifacts(handle, 120);
    const bulk = await listArtifactIds(handle.db);
    for (const view of [{}, { sort: 'name', dir: 'desc' }, { sort: 'score' }] as const) {
      const pages = await Promise.all(
        [1, 2, 3].map(
          async (page) => (await listArtifacts(handle.db, {}, { ...view, page })).items,
        ),
      );
      const ids = pages.flat().map((a) => a.id);
      expect(new Set(ids).size).toBe(120);
      expect([...ids].sort()).toEqual([...bulk].sort());
    }
  });
});
