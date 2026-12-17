import { describe, expect, it } from 'vitest';
import {
  acquireNextJob,
  applyRepositoryScan,
  enqueueRepositoryScanJob,
  finishJob,
  listArtifacts,
  type ArtifactListFilter,
  type ArtifactListView,
  type ScannedArtifactInput,
} from '../src/index';
import { registerLocal } from './support/fixtures';
import { seedLargeRegistry } from './support/large-registry';
import { useTestDatabase } from './support/test-database';

const getHandle = useTestDatabase();
const SIZE = 10_000;
const REPETITIONS = 10;

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] as number;
}

describe('artifacts list at 10,000 artifacts (NFR-101-01, SPEC-129 Phase 1 step 7)', () => {
  it(
    'lists the default view, a score sort and the last page (timed, not enforced)',
    { timeout: 300_000 },
    async ({ annotate }) => {
      const handle = getHandle();
      await seedLargeRegistry(handle, SIZE);
      const views: Record<string, ArtifactListView> = {
        default: {},
        'sort by score': { sort: 'score' },
        'last page': { page: SIZE / 50 },
      };
      const timings: string[] = [];
      for (const [label, view] of Object.entries(views)) {
        const durations: number[] = [];
        for (let i = 0; i < REPETITIONS; i += 1) {
          const started = performance.now();
          const page = await listArtifacts(handle.db, {}, view);
          durations.push(performance.now() - started);
          expect(page.total).toBe(SIZE);
          expect(page.items).toHaveLength(50);
        }
        timings.push(`${label}: median ${median(durations).toFixed(0)} ms`);
      }
      await annotate(`listArtifacts at ${SIZE}: ${timings.join('; ')}`);
    },
  );

  it(
    'searches through the index (timed, not enforced; SPEC-129 Phase 3 step 4)',
    { timeout: 300_000 },
    async ({ annotate }) => {
      const handle = getHandle();
      await seedLargeRegistry(handle, SIZE);
      const searches: Record<string, [ArtifactListFilter, number]> = {
        'content, one match': [{ q: 'fixture body 04217' }, 1],
        'content, every artifact': [{ q: 'check the tests' }, SIZE],
        'short query, name': [{ q: '42' }, 299],
      };
      const timings: string[] = [];
      for (const [label, [filter, total]] of Object.entries(searches)) {
        const durations: number[] = [];
        for (let i = 0; i < REPETITIONS; i += 1) {
          const started = performance.now();
          const page = await listArtifacts(handle.db, filter);
          durations.push(performance.now() - started);
          expect(page.total, label).toBe(total);
        }
        timings.push(`${label}: median ${median(durations).toFixed(0)} ms`);
      }
      await annotate(`listArtifacts with q at ${SIZE}: ${timings.join('; ')}`);
    },
  );

  it(
    'measures the trigger cost of a first scan (timed, not enforced; SPEC-129 Phase 3 step 4)',
    { timeout: 600_000 },
    async ({ annotate }) => {
      const handle = getHandle();
      const found = Array.from({ length: SIZE }, (_, i): ScannedArtifactInput => {
        const n = String(i).padStart(5, '0');
        const content = `---\nname: scan-${n}\ndescription: Scan fixture ${n}\n---\n${'Review the diff. '.repeat(120)}`;
        return {
          path: `skills/scan-${n}`,
          name: `scan-${n}`,
          type: 'skill',
          description: `Scan fixture ${n}`,
          format: 'skill-md',
          primaryFile: 'SKILL.md',
          files: [{ path: 'SKILL.md', content }],
          parsedMetadata: {},
        };
      });
      const firstScan = async (name: string) => {
        const repositoryId = (
          await registerLocal(handle, {
            location: `/srv/${name}`,
            name,
            provider: 'local-directory',
          })
        ).repository.id;
        const { job } = await enqueueRepositoryScanJob(handle, { repositoryId });
        await acquireNextJob(handle.db, 'runner');
        const started = performance.now();
        await applyRepositoryScan(handle, {
          repositoryId,
          jobId: job.id,
          artifacts: found.map((artifact) => ({
            ...artifact,
            // Distinct content per repository, so each scan creates new artifacts.
            files: [{ path: 'SKILL.md', content: `${artifact.files[0]!.content} ${name}` }],
          })),
          unobserved: [],
          signal: new AbortController().signal,
          commitSha: null,
          branch: null,
        });
        const elapsed = performance.now() - started;
        await finishJob(handle.db, job.id, 'completed');
        return elapsed;
      };
      const withIndex = await firstScan('with-index');
      handle.sqlite.exec(`
        DROP TRIGGER artifact_search_artifact_insert;
        DROP TRIGGER artifact_search_artifact_update;
        DROP TRIGGER artifact_search_artifact_delete;
        DROP TRIGGER artifact_search_version_insert;
        DROP TRIGGER artifact_search_version_update;
        DROP TABLE artifact_search;
      `);
      const withoutIndex = await firstScan('without-index');
      await annotate(
        `first scan of ${SIZE} artifacts: with migration 0012 ${withIndex.toFixed(0)} ms; without its triggers and table ${withoutIndex.toFixed(0)} ms`,
      );
    },
  );
});
