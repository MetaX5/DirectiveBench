import { sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { useTestDatabase } from './support/test-database';

// SPEC-129 Phase 3 step 1: the search index needs FTS5 with the `trigram` tokenizer (SQLite
// 3.34+) in node:sqlite on every supported Node, including 22.16.0 (oldest-node CI job), on
// Linux, macOS and Windows.

const getHandle = useTestDatabase();

describe('node:sqlite supports FTS5 with the trigram tokenizer (SPEC-129 Q2)', () => {
  it('matches a case-insensitive substring of three or more characters', async () => {
    const handle = getHandle();
    await handle.db.run(sql`create virtual table probe using fts5(body, tokenize='trigram')`);
    await handle.db.run(sql`insert into probe(body) values (${'Review the Zażółć gęślą jaźń'})`);
    const count = async (query: string) =>
      (
        await handle.db.all<[number]>(
          sql`select count(*) from probe where probe match ${`"${query}"`}`,
        )
      )[0]![0];
    expect(await count('view')).toBe(1);
    expect(await count('ŻÓŁ')).toBe(1);
    expect(await count('absent')).toBe(0);
  });
});
