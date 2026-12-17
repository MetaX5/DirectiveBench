import { importSuiteVersion, upsertRepository, type DatabaseHandle } from '../../src/index';
import { suiteInput } from './fixtures';

/**
 * Seeds `count` artifacts the way a large registry looks (SPEC-129 Phase 1 step 7, NFR-101-01):
 * each with a version, an active occurrence in one of five repositories, a category, and for two
 * thirds a completed run with a score and delta. The repository, the categories and the suite go
 * through repository functions; the rows go through prepared statements in one transaction, so a
 * 10,000-row registry seeds in seconds.
 */
export async function seedLargeRegistry(handle: DatabaseHandle, count: number): Promise<void> {
  const suite = await importSuiteVersion(handle, suiteInput('large'));
  const repositories: string[] = [];
  for (let r = 0; r < 5; r += 1) {
    repositories.push(
      await upsertRepository(handle.db, {
        provider: 'local-directory',
        name: `large-${r}`,
        location: `/srv/large-${r}`,
      }),
    );
  }
  const { sqlite } = handle;
  const now = '2026-01-01T00:00:00.000Z';
  const insertCategory = sqlite.prepare(
    `insert into categories (id, slug, name, name_key, created_at, updated_at)
     values (?, ?, ?, ?, ?, ?)`,
  );
  for (let c = 0; c < 5; c += 1) {
    insertCategory.run(`cat_large${c}`, `large-${c}`, `Large ${c}`, `large ${c}`, now, now);
  }
  const artifact = sqlite.prepare(
    `insert into artifacts (id, slug, name, type, description, format, tags, created_at, updated_at)
     values (?, ?, ?, 'skill', ?, 'skill-md', '["large"]', ?, ?)`,
  );
  const version = sqlite.prepare(
    `insert into artifact_versions (id, artifact_id, version, content_hash, format, primary_file,
       files, parsed_metadata, created_at)
     values (?, ?, 1, ?, 'skill-md', 'SKILL.md', ?, '{}', ?)`,
  );
  const pointer = sqlite.prepare('update artifacts set source_version_id = ? where id = ?');
  const occurrence = sqlite.prepare(
    `insert into artifact_occurrences (id, artifact_id, repository_id, path, latest_version_id,
       status, last_seen_at, created_at, updated_at)
     values (?, ?, ?, ?, ?, 'active', ?, ?, ?)`,
  );
  const category = sqlite.prepare(
    'insert into artifact_categories (artifact_id, category_id, created_at) values (?, ?, ?)',
  );
  const run = sqlite.prepare(
    `insert into benchmark_runs (id, suite_version_id, artifact_version_id, agent_adapter_id,
       environment, status, verdict, summary, started_at, finished_at)
     values (?, ?, ?, 'mock', '{}', 'completed', 'improved', ?, ?, ?)`,
  );
  sqlite.exec('BEGIN');
  for (let i = 0; i < count; i += 1) {
    const n = String(i).padStart(5, '0');
    const id = `art_large${n}`;
    const versionId = `ver_large${n}`;
    artifact.run(id, `large-${n}`, `large-${n}`, `Large fixture ${n}`, now, now);
    // About 2 KB of text per version, so the search index has realistic content (SPEC-129 Phase 3).
    const content = `# large-${n}\n\nLarge fixture body ${n}. ${'Review the diff and check the tests. '.repeat(50)}`;
    const files = JSON.stringify([
      { path: 'SKILL.md', sha256: `h${n}`, size: content.length, content },
    ]);
    version.run(versionId, id, `h${n}`, files, now);
    pointer.run(versionId, id);
    occurrence.run(
      `occ_large${n}`,
      id,
      repositories[i % 5] as string,
      `skills/large-${n}`,
      versionId,
      now,
      now,
      now,
    );
    category.run(id, `cat_large${i % 5}`, now);
    if (i % 3 !== 0) {
      const started = new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString();
      const summary = JSON.stringify({
        candidateOutcome: i % 2 ? 'passed' : 'failed',
        candidate: { meanScore: (i % 100) / 100 },
        baseline: { meanScore: 0.5 },
        delta: (i % 100) / 100 - 0.5,
      });
      run.run(`run_large${n}`, suite.versionId, versionId, summary, started, started);
    }
  }
  sqlite.exec('COMMIT');
}
