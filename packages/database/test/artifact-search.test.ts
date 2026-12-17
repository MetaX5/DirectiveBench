import { parseArtifactFile } from '@directivebench/core';
import { describe, expect, it } from 'vitest';
import {
  acquireNextJob,
  addArtifactTag,
  applyRepositoryScan,
  enqueueRepositoryScanJob,
  finishJob,
  importArtifactVersion,
  listArtifactIds,
  listArtifacts,
  refreshSourceFields,
  removeArtifactTag,
  removeRepository,
  setArtifactNotes,
  setCategoryForListedArtifacts,
  withTransaction,
  type DatabaseHandle,
  type ScannedArtifactInput,
} from '../src/index';
import { artifactInput, registerLocal } from './support/fixtures';
import { useTestDatabase } from './support/test-database';

// SPEC-129 Q2, migration 0012 (ADR 0016): `artifact_search` is derived from `artifacts` and the
// chosen version's files and kept in sync by triggers, so no writer can forget it (§Edge Cases
// "Index drift").

const getHandle = useTestDatabase();
const signal = new AbortController().signal;

/** The backfill expression of migration 0012, read straight from the source tables. */
const EXPECTED = `
  select a.rowid as id, a.name, a.slug, a.description,
    (select group_concat(value, char(10)) from json_each(a.tags)) as tags,
    (select group_concat(json_extract(f.value, '$.content'), char(10))
     from artifact_versions v, json_each(replace(replace(replace(v.files, '\\\\', char(1)), '\\u0000', '\\ufffd'), char(1), '\\\\')) f
     where v.id = a.source_version_id) as content
  from artifacts a order by a.rowid`;
const INDEXED = `select rowid as id, name, slug, description, tags, content from artifact_search order by rowid`;

function expectInSync(handle: DatabaseHandle, step: string) {
  const expected = handle.sqlite.prepare(EXPECTED).all();
  expect(handle.sqlite.prepare(INDEXED).all(), step).toEqual(expected);
  return expected;
}

/** Artifact ids whose index row matches `query` as one quoted FTS5 string. */
function search(handle: DatabaseHandle, query: string): string[] {
  return handle.sqlite
    .prepare(
      `select a.slug from artifacts a where a.rowid in
       (select rowid from artifact_search where artifact_search match ?) order by a.slug`,
    )
    .all(`"${query.replaceAll('"', '""')}"`)
    .map((row) => String(row.slug));
}

function skill(dir: string, content: string, extra: { path: string; content: string }[] = []) {
  const parsed = parseArtifactFile(`${dir}/SKILL.md`, content);
  return {
    path: dir,
    name: parsed.name,
    type: parsed.type,
    description: parsed.description,
    format: parsed.format,
    primaryFile: 'SKILL.md',
    files: [{ path: 'SKILL.md', content }, ...extra],
    parsedMetadata: { frontmatter: parsed.frontmatter, skipped: [] },
  } satisfies ScannedArtifactInput;
}

const skillMd = (name: string, body: string, description = 'Reviews code') =>
  `---\nname: ${name}\ndescription: ${description}\n---\n${body}\n`;

async function local(handle: DatabaseHandle, name: string) {
  return (
    await registerLocal(handle, { location: `/srv/${name}`, name, provider: 'local-directory' })
  ).repository.id;
}

async function scan(handle: DatabaseHandle, repositoryId: string, found: ScannedArtifactInput[]) {
  const { job } = await enqueueRepositoryScanJob(handle, { repositoryId });
  await acquireNextJob(handle.db, 'runner');
  try {
    await applyRepositoryScan(handle, {
      repositoryId,
      jobId: job.id,
      artifacts: found,
      unobserved: [],
      signal,
      commitSha: null,
      branch: null,
    });
  } finally {
    await finishJob(handle.db, job.id, 'completed');
  }
}

function artifactId(handle: DatabaseHandle, slug: string): string {
  return String(handle.sqlite.prepare('select id from artifacts where slug = ?').get(slug)?.id);
}

describe('artifact_search follows every writer (SPEC-129 Q2)', () => {
  it('stays equal to its backfill expression through scans, moves, links, edits and removal', async () => {
    const handle = getHandle();
    const a = await local(handle, 'a');
    const b = await local(handle, 'b');
    expectInSync(handle, 'empty');

    // Scan apply: two new artifacts, one with a supporting file.
    await scan(handle, a, [
      skill('skills/review', skillMd('review', 'Review the diff.'), [
        { path: 'checklist.md', content: 'Look for quokka patterns.' },
      ]),
      skill('skills/lint', skillMd('lint', 'Run the linter.')),
    ]);
    expectInSync(handle, 'first scan');
    expect(search(handle, 'quokka')).toEqual(['review']);

    // New content: a new version becomes the chosen one.
    await scan(handle, a, [
      skill('skills/review', skillMd('review', 'Review the diff.'), [
        { path: 'checklist.md', content: 'Look for wombat patterns.' },
      ]),
      skill('skills/lint', skillMd('lint', 'Run the linter.', 'Lints everything')),
    ]);
    expectInSync(handle, 'content and description change');
    expect(search(handle, 'quokka')).toEqual([]);
    expect(search(handle, 'wombat')).toEqual(['review']);

    // Rule 2: the same content at a new path in the same repository (a move).
    await scan(handle, a, [
      skill('moved/review', skillMd('review', 'Review the diff.'), [
        { path: 'checklist.md', content: 'Look for wombat patterns.' },
      ]),
      skill('skills/lint', skillMd('lint', 'Run the linter.', 'Lints everything')),
    ]);
    expectInSync(handle, 'move');

    // Rule 3: the same content in another repository links to the same artifact.
    await scan(handle, b, [
      skill('skills/lint', skillMd('lint', 'Run the linter.', 'Lints everything')),
    ]);
    expectInSync(handle, 'link');

    // A rename through a rescan.
    await scan(handle, b, [
      skill('skills/lint', skillMd('linter', 'Run the linter.', 'Lints everything')),
    ]);
    expectInSync(handle, 'rename');

    // Missing: `review` leaves repository a; the source fields are refreshed.
    await scan(handle, a, [
      skill('skills/lint', skillMd('lint', 'Run the linter.', 'Lints everything')),
    ]);
    const review = artifactId(handle, 'review');
    await withTransaction(handle, (db) => refreshSourceFields(db, [review]));
    expectInSync(handle, 'missing and refresh');
    expect(search(handle, 'wombat')).toEqual(['review']);

    // Tags: decoded and joined by a line feed, never the JSON text.
    await addArtifactTag(handle, review, 'needs "quotes"');
    await addArtifactTag(handle, review, 'back\\slash');
    await addArtifactTag(handle, review, 'a,b');
    expectInSync(handle, 'tags added');
    expect(search(handle, 'needs "quotes"')).toEqual(['review']);
    expect(search(handle, 'back\\slash')).toEqual(['review']);
    expect(search(handle, 'a,b')).toEqual(['review']);
    expect(search(handle, '["needs')).toEqual([]);
    expect(search(handle, 'h"]')).toEqual([]);
    await removeArtifactTag(handle, review, 'a,b');
    expectInSync(handle, 'tag removed');
    expect(search(handle, 'a,b')).toEqual([]);

    // A bundled import: a new artifact, then a new version of it.
    await importArtifactVersion(handle, artifactInput('First body with platypus.'));
    expectInSync(handle, 'import');
    await importArtifactVersion(handle, artifactInput('Second body with echidna.'));
    expectInSync(handle, 'import update');
    expect(search(handle, 'platypus')).toEqual([]);
    expect(search(handle, 'echidna')).toEqual(['validate']);

    // Removing a repository keeps its artifacts (missing) and the index with them.
    expect((await removeRepository(handle, b)).status).toBe('removed');
    expectInSync(handle, 'repository removal');
  });

  it('leaves the index row alone when only an unindexed column changes', async () => {
    const handle = getHandle();
    await importArtifactVersion(handle, artifactInput('Body.'));
    const id = artifactId(handle, 'validate');
    const changes = () => Number(handle.sqlite.prepare('select total_changes() as n').get()?.n);
    const before = changes();
    await setArtifactNotes(handle.db, id, 'A note.');
    // total_changes() counts trigger writes too: only the artifacts row was written.
    expect(changes() - before).toBe(1);
    // A write of the same values (a rescan refreshing unchanged source fields) re-indexes nothing.
    const same = changes();
    handle.sqlite.exec(
      `update artifacts set name = name, slug = slug, description = description, tags = tags, source_version_id = source_version_id`,
    );
    handle.sqlite.exec('update artifact_versions set files = files');
    expect(changes() - same).toBe(2);
    expectInSync(handle, 'notes');
  });

  it('indexes a version inserted after its artifact points at it, and an edit of its files', () => {
    const handle = getHandle();
    handle.sqlite.exec(
      "insert into artifacts (id, slug, name, type, source_version_id, created_at, updated_at) values ('art_x', 'x', 'x', 'skill', 'artv_x', 't', 't')",
    );
    expect(handle.sqlite.prepare(INDEXED).all()).toEqual([
      { id: 1, name: 'x', slug: 'x', description: null, tags: null, content: null },
    ]);
    const files = (content: string) =>
      JSON.stringify([{ path: 'SKILL.md', sha256: 'h', size: content.length, content }]);
    handle.sqlite
      .prepare(
        "insert into artifact_versions (id, artifact_id, version, content_hash, format, primary_file, files, parsed_metadata, created_at) values ('artv_x', 'art_x', 1, 'h', 'skill-md', 'SKILL.md', ?, '{}', 't')",
      )
      .run(files('A narwhal appears.'));
    expectInSync(handle, 'version after pointer');
    expect(search(handle, 'narwhal')).toEqual(['x']);
    handle.sqlite
      .prepare("update artifact_versions set files = ? where id = 'artv_x'")
      .run(files('A walrus appears.'));
    expectInSync(handle, 'files edited');
    expect(search(handle, 'narwhal')).toEqual([]);
    expect(search(handle, 'walrus')).toEqual(['x']);
  });

  it('indexes text after a NUL and the next file; a literal \\u0000 stays stored as it was', async () => {
    const handle = getHandle();
    const long = `${'x'.repeat(9 * 1024)}\0after the nul`;
    await importArtifactVersion(
      handle,
      artifactInput('Primary body.', {
        files: [
          { path: 'SKILL.md', sha256: '', size: 0, content: 'Primary body.' },
          { path: 'big.txt', sha256: '', size: 0, content: long },
          { path: 'next.md', sha256: '', size: 0, content: 'The next file mentions a dugong.' },
          { path: 'escape.md', sha256: '', size: 0, content: 'literal \\u0000 then a manatee' },
          { path: 'both.md', sha256: '', size: 0, content: 'slash \\\0 nul' },
        ],
      }),
    );
    expectInSync(handle, 'nul');
    expect(search(handle, 'after the nul')).toEqual(['validate']);
    expect(search(handle, '\ufffdafter')).toEqual(['validate']);
    expect(search(handle, 'dugong')).toEqual(['validate']);
    expect(search(handle, 'manatee')).toEqual(['validate']);
    // The six characters `\u0000` are indexed as written, never as U+FFFD (Codex review).
    expect(search(handle, 'literal \\u0000 then')).toEqual(['validate']);
    expect(search(handle, 'literal \\ufffd')).toEqual([]);
    expect(search(handle, 'literal \ufffd')).toEqual([]);
    // The stored files are unchanged: the replacement happens in the index only.
    const stored = JSON.parse(
      String(handle.sqlite.prepare('select files from artifact_versions').get()?.files),
    ) as { content: string }[];
    expect(stored.map((file) => file.content)).toContain(long);
    expect(stored.map((file) => file.content)).toContain('literal \\u0000 then a manatee');
    // A backslash right before a real NUL: both survive in the index.
    expect(search(handle, 'slash \\\ufffd nul')).toEqual(['validate']);
  });
});

describe('the list searches through the index from 3 code points (SPEC-129 Q2)', () => {
  /** A bundled-style artifact with its own name, description, tags and files. */
  async function seed(
    handle: DatabaseHandle,
    slug: string,
    options: { description?: string; files?: string[]; tags?: string[] } = {},
  ) {
    const files = options.files ?? [`Body of ${slug}.`];
    await importArtifactVersion(
      handle,
      artifactInput(files[0]!, {
        slug,
        name: slug,
        path: `skills/${slug}`,
        description: options.description ?? `About ${slug}`,
        files: files.map((content, i) => ({
          path: i === 0 ? 'SKILL.md' : `extra-${i}.md`,
          sha256: '',
          size: 0,
          content,
        })),
      }),
    );
    for (const tag of options.tags ?? [])
      await addArtifactTag(handle, artifactId(handle, slug), tag);
  }
  const slugs = async (handle: DatabaseHandle, q: string) =>
    (await listArtifacts(handle.db, { q })).items.map((item) => item.slug);

  it('finds content, slugs and tags; tags and files never run into each other', async () => {
    const handle = getHandle();
    await seed(handle, 'reviewer', {
      files: ['Primary.', 'A supporting file about kangaroos.'],
      tags: ['needs "quotes"', 'back\\slash', 'a,b', '[x]', 'first'],
    });
    await seed(handle, 'other', { tags: ['second'] });
    expect(await slugs(handle, 'kangaroo')).toEqual(['reviewer']);
    expect(await slugs(handle, 'KANGAROOS')).toEqual(['reviewer']);
    expect(await slugs(handle, 'viewe')).toEqual(['reviewer']);
    expect(await slugs(handle, 'needs "quotes"')).toEqual(['reviewer']);
    expect(await slugs(handle, 'back\\slash')).toEqual(['reviewer']);
    expect(await slugs(handle, 'a,b')).toEqual(['reviewer']);
    expect(await slugs(handle, '[x]')).toEqual(['reviewer']);
    // Never the JSON text of the tags, never across two tags or two files.
    expect(await slugs(handle, '","')).toEqual([]);
    expect(await slugs(handle, 'stsec')).toEqual([]);
    expect(await slugs(handle, 'y.A sup')).toEqual([]);
    expect(await slugs(handle, 'Body of')).toEqual(['other']);
    // The bulk recomputation lists the same artifacts.
    expect(await listArtifactIds(handle.db, { q: 'kangaroo' })).toEqual([
      artifactId(handle, 'reviewer'),
    ]);
  });

  it('treats FTS5 syntax as text', async () => {
    const handle = getHandle();
    await seed(handle, 'syntax', {
      files: ['Use a*b, "quoted", x AND y, NEAR(a b), col:umn and pre-fix here.'],
    });
    await seed(handle, 'plain', { files: ['Use ab or fix or column.'] });
    for (const q of ['a*b', '"quoted"', 'x AND y', 'NEAR(a b)', 'col:umn', 'pre-fix', '"']) {
      expect(await slugs(handle, q), q).toEqual(q === '"' ? [] : ['syntax']);
    }
    expect(await slugs(handle, 'quoted"')).toEqual(['syntax']);
  });

  it('matches shorter queries in name, slug, description and tags only, by code points', async () => {
    const handle = getHandle();
    await seed(handle, 'zz-content', { description: 'Plain', files: ['Holds ąę and 😀a inside.'] });
    await seed(handle, 'ąę-name', { description: 'Plain' });
    await seed(handle, 'emoji', { description: 'Starts 😀ab here' });
    await seed(handle, 'tagged', { description: 'Plain', tags: ['qx'] });
    // No description at all.
    await importArtifactVersion(
      handle,
      artifactInput('Body.', {
        slug: 'bare',
        name: 'bare',
        path: 'skills/bare',
        description: null,
      }),
    );
    // 2 code points: no content, so `zz-content` is not found.
    expect(await slugs(handle, 'ąę')).toEqual(['ąę-name']);
    expect(await slugs(handle, 'ĄĘ')).toEqual(['ąę-name']);
    expect(await slugs(handle, '😀a')).toEqual(['emoji']);
    expect(await slugs(handle, 'qx')).toEqual(['tagged']);
    expect(await slugs(handle, 'zz')).toEqual(['zz-content']);
    expect(await slugs(handle, 'ba')).toEqual(['bare']);
    // 3 code points: content too.
    expect(await slugs(handle, ' ąę a ')).toEqual(['zz-content']);
    expect(await slugs(handle, '😀ab')).toEqual(['emoji']);
    expect(await slugs(handle, 'ds ą')).toEqual(['zz-content']);
  });

  it('folds case with SQLite for 3+ code points: Polish folds, German ß does not become ss', async () => {
    const handle = getHandle();
    await seed(handle, 'polish', { description: 'Zażółć gęślą jaźń' });
    await seed(handle, 'german', { description: 'Die Straße' });
    expect(await slugs(handle, 'ZAŻÓŁĆ')).toEqual(['polish']);
    expect(await slugs(handle, 'GĘŚLĄ')).toEqual(['polish']);
    expect(await slugs(handle, 'STRASSE')).toEqual([]);
    expect(await slugs(handle, 'straße')).toEqual(['german']);
  });

  it('refuses a control character in the list, the bulk ids and the bulk action', async () => {
    const handle = getHandle();
    await seed(handle, 'one');
    for (const q of ['a\nb', 'one\t', 'x\u007fy', 'a\u0001b', 'a\u0085b']) {
      await expect(listArtifacts(handle.db, { q }), JSON.stringify(q)).rejects.toThrow(
        'The artifacts list search must not contain control characters',
      );
      await expect(listArtifactIds(handle.db, { q })).rejects.toThrow(RangeError);
      await expect(
        setCategoryForListedArtifacts(handle, {
          categoryId: 'cat_x',
          mode: 'assign',
          filter: { q },
          listFingerprint: 'x',
        }),
      ).rejects.toThrow(RangeError);
    }
  });
});
