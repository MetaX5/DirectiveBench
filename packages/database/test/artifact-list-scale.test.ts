import { describe, expect, it } from 'vitest';
import { listArtifacts, type ArtifactListView } from '../src/index';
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
});
