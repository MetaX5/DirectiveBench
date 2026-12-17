import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { DEMO_ARTIFACT, e2eTmpRoot, withDatabase } from './support';

// SPEC-129 Phases 1, 2 and 4: the artifacts list sorts by its column headers, pages 50 rows at a
// time, filters by format, tag, evaluation status and lifecycle (missing artifacts hidden by
// default), shows the applied filters as removable chips, and keeps all of it in the URL. The
// fixture repository has 51 skills, one more than a page.

const RUNNER_TIMEOUT = 30_000;
const REPOSITORY = 'list-e2e';
const COUNT = 51;
const CATEGORY = 'List Pages E2E';
const sources = realpathSync(mkdtempSync(join(e2eTmpRoot(), 'list-')));
const root = join(sources, REPOSITORY);

const names = Array.from({ length: COUNT }, (_, i) => `list-e2e-${String(i).padStart(3, '0')}`);
const FIRST = names[0] as string;
const LAST = names[COUNT - 1] as string;

function write(relPath: string, content: string): void {
  mkdirSync(dirname(join(root, relPath)), { recursive: true });
  writeFileSync(join(root, relPath), content);
}

function rowNames(page: Page) {
  return page.locator('tbody tr td:first-child a').allTextContents();
}

test.describe.serial('artifacts list sorting, pagination, filters and chips (SPEC-129)', () => {
  let jobsBefore = new Set<string>();
  let repositoryId = '';
  let listUrl = '';

  test.beforeAll(async ({ browser }) => {
    jobsBefore = await withDatabase(
      (db) =>
        new Set((db.prepare('select id from jobs').all() as { id: string }[]).map((j) => j.id)),
    );
    for (const name of names) {
      write(
        `.agents/skills/${name}/SKILL.md`,
        `---\nname: ${name}\ndescription: List fixture ${name}.\n---\n# ${name}\n`,
      );
    }
    const page = await browser.newPage();
    await page.goto('/repositories');
    await page.getByLabel('Path').fill(root);
    await page.getByRole('button', { name: 'Register' }).click();
    await expect(page.getByTestId('registration-status')).toContainText(
      `Registered ${REPOSITORY}`,
      { timeout: RUNNER_TIMEOUT },
    );
    await page.getByRole('button', { name: `Scan ${REPOSITORY}` }).click();
    await expect(page.getByTestId('scan-status')).toContainText(`Scanned ${REPOSITORY}:`, {
      timeout: RUNNER_TIMEOUT,
    });
    await page.close();
    repositoryId = await withDatabase(
      (db) =>
        (db.prepare('select id from repositories where name = ?').get(REPOSITORY) as { id: string })
          .id,
    );
    listUrl = `/artifacts?repository=${repositoryId}`;
    await withDatabase((db) => {
      db.prepare(
        `insert into categories (id, slug, name, name_key, created_at, updated_at)
         values ('cat_list_e2e', 'list-pages-e2e', ?, 'list pages e2e', 'now', 'now')`,
      ).run(CATEGORY);
      // Tags for the tag filter and the chips (setup only).
      db.prepare(`update artifacts set tags = '["paged"]' where name = ?`).run(FIRST);
    });
  });

  // Other spec files count artifacts, categories and jobs: leave the database as found.
  test.afterAll(async () => {
    await withDatabase((db) => {
      db.prepare(
        `delete from artifacts where id in (
           select artifact_id from artifact_occurrences where repository_id = ?)`,
      ).run(repositoryId);
      db.prepare('delete from repositories where id = ?').run(repositoryId);
      db.prepare(`delete from categories where id = 'cat_list_e2e'`).run();
      db.prepare(
        `update artifact_occurrences set status = 'active' where artifact_id in (
        select id from artifacts where slug = ?)`,
      ).run(DEMO_ARTIFACT);
      const remove = db.prepare('delete from jobs where id = ?');
      for (const { id } of db.prepare('select id from jobs').all() as { id: string }[]) {
        if (!jobsBefore.has(id)) remove.run(id);
      }
    });
    rmSync(sources, { recursive: true, force: true });
  });

  test('pages 50 rows at a time and sorts by a header; reload keeps both', async ({ page }) => {
    await page.goto(listUrl);
    const pages = page.getByRole('navigation', { name: 'Pages' });
    await expect(pages).toContainText('Showing 1-50 of 51 artifacts');
    await expect(pages).toContainText('Page 1 of 2');
    await expect(pages.getByRole('link', { name: 'Previous page' })).toHaveCount(0);
    expect(await rowNames(page)).toHaveLength(50);

    const nameHeader = page.getByRole('columnheader', { name: 'Name, sorted ascending' });
    await expect(nameHeader).toHaveAttribute('aria-sort', 'ascending');
    await nameHeader.getByRole('link').click();
    await expect(page).toHaveURL(/sort=name&dir=desc$/);
    await expect(
      page.getByRole('columnheader', { name: 'Name, sorted descending' }),
    ).toHaveAttribute('aria-sort', 'descending');
    expect((await rowNames(page))[0]).toBe(LAST);

    await pages.getByRole('link', { name: 'Next page' }).click();
    await expect(page).toHaveURL(/sort=name&dir=desc&page=2#artifact-list$/);
    expect(await rowNames(page)).toEqual([FIRST]);
    await page.reload();
    expect(await rowNames(page)).toEqual([FIRST]);
    await expect(page.getByRole('navigation', { name: 'Pages' })).toContainText('Page 2 of 2');
    await expect(
      page.getByRole('navigation', { name: 'Pages' }).getByRole('link', { name: 'Next page' }),
    ).toHaveCount(0);

    // A page past the last shows the last one and says so.
    await page.goto(`${listUrl}&page=9`);
    await expect(page.getByTestId('filter-notice')).toHaveText(
      'Page 9 does not exist; showing page 2, the last.',
    );
    // An invalid order is ignored and named.
    await page.goto(`${listUrl}&sort=updated&page=0`);
    await expect(page.getByTestId('filter-notice')).toHaveText(
      'Ignored invalid values in the URL: sort, page.',
    );
  });

  test('keyboard paging keeps focus in the list when the link used is gone (QA on PR #325)', async ({
    page,
  }) => {
    await page.goto(listUrl);
    const pages = page.getByRole('navigation', { name: 'Pages' });
    await pages.getByRole('link', { name: 'Next page' }).focus();
    await page.keyboard.press('Enter');
    await expect(pages).toContainText('Page 2 of 2');
    // "Next page" is gone on the last page; focus moves to the list instead of <body>.
    await expect(page.locator('#artifact-list')).toBeFocused();
    await pages.getByRole('link', { name: 'Previous page' }).focus();
    await page.keyboard.press('Enter');
    await expect(pages).toContainText('Page 1 of 2');
    await expect(page.locator('#artifact-list')).toBeFocused();
  });

  test('Clear filters keeps the order; the Tag field takes at most a valid tag (QA on PR #325)', async ({
    page,
  }) => {
    await page.goto(`${listUrl}&sort=name&dir=desc`);
    await expect(page.locator('input[name="tag"]')).toHaveAttribute('maxlength', '64');
    await page.getByRole('link', { name: 'Clear filters' }).click();
    await expect(page).toHaveURL(/\/artifacts\?sort=name&dir=desc$/);
    await expect(
      page.getByRole('columnheader', { name: 'Name, sorted descending' }),
    ).toHaveAttribute('aria-sort', 'descending');
  });

  test('search finds a word only in the content and explains the 3-character rule (SPEC-129 Phase 3)', async ({
    page,
  }) => {
    await page.goto('/artifacts');
    const search = page.getByRole('textbox', { name: 'Search' });
    await expect(search).toHaveAttribute('placeholder', 'Name, tag or content');
    await expect(search).toHaveAccessibleDescription('Content is searched from 3 characters.');
    // "allow-list" is only in the demo skill's SKILL.md body, not in its name or description.
    await search.fill('allow-list');
    await search.press('Enter');
    await expect(page).toHaveURL(/q=allow-list/);
    const rows = page.locator('tbody tr td:first-child a');
    await expect(rows).toHaveText([DEMO_ARTIFACT]);
    // The bulk row counts what the search found.
    await expect(
      page.getByTestId('bulk-category').getByText('Category for the 1 listed artifact'),
    ).toBeVisible();
    // A control character is never searched: ignored and named, not a page error.
    await page.goto('/artifacts?q=allow%0Alist');
    await expect(page.getByTestId('filter-notice')).toHaveText(
      'Ignored invalid value in the URL: q.',
    );
  });

  test('the bulk category action counts and changes every page', async ({ page }) => {
    await page.goto(`${listUrl}&sort=name&dir=desc&page=2`);
    const area = page.getByTestId('bulk-category');
    await expect(area.getByText(`Category for the ${COUNT} listed artifacts`)).toBeVisible();
    await area.locator('select[name="categoryId"]').selectOption({ label: CATEGORY });
    await area.getByRole('button', { name: 'Assign to all listed' }).click();
    await expect(area.getByRole('alert')).toContainText(
      `This is all ${COUNT} artifacts that match the filters, on every page.`,
    );
    await area.getByRole('button', { name: `Assign to ${COUNT} artifacts` }).click();
    await expect(area.getByRole('status')).toHaveText(
      `Assigned ${CATEGORY} to ${COUNT} artifacts.`,
    );
    const assigned = await withDatabase(
      (db) =>
        (
          db
            .prepare(`select count(*) as n from artifact_categories where category_id = ?`)
            .get('cat_list_e2e') as { n: number }
        ).n,
    );
    expect(assigned).toBe(COUNT);
  });

  test('format, tag, status and lifecycle filters narrow the list and survive a reload', async ({
    page,
  }) => {
    await page.goto(listUrl);
    await page.getByLabel('Tag').fill('Paged');
    await page.getByRole('button', { name: 'Filter' }).click();
    // The form posts the tag as typed; the list reads it as stored (trimmed, lower-cased).
    await expect(page).toHaveURL(/tag=Paged/);
    expect(await rowNames(page)).toEqual([FIRST]);
    await page.reload();
    expect(await rowNames(page)).toEqual([FIRST]);

    await page.goto(`${listUrl}&format=cursor-rule`);
    await expect(page.getByText('No artifacts match the filters')).toBeVisible();
    await page.goto(`${listUrl}&format=skill-md&status=not-tested`);
    await expect(page.getByRole('navigation', { name: 'Pages' })).toContainText('of 51 artifacts');
    await page.goto(`${listUrl}&status=passed`);
    await expect(page.getByText('No artifacts match the filters')).toBeVisible();
    await page.goto(`${listUrl}&format=nope&status=regressed&lifecycle=removed`);
    await expect(page.getByTestId('filter-notice')).toHaveText(
      'Ignored invalid values in the URL: format, status, lifecycle.',
    );
  });

  test('a missing artifact is hidden by default and shown under Missing and All', async ({
    page,
  }) => {
    await withDatabase((db) =>
      db
        .prepare(
          `update artifact_occurrences set status = 'removed' where artifact_id in (
             select id from artifacts where name = ?)`,
        )
        .run(FIRST),
    );
    await page.goto(`/artifacts?q=${FIRST}`);
    // The hint points at the hidden match.
    const hint = page.getByTestId('missing-hint');
    await expect(hint).toHaveText(
      'No active artifacts match. 1 missing artifact matches: show all.',
    );
    await hint.getByRole('link', { name: 'show all' }).click();
    await expect(page).toHaveURL(new RegExp(`q=${FIRST}&lifecycle=all$`));
    await expect(page.locator('tbody tr')).toHaveCount(1);
    await expect(page.locator('tbody tr').getByText('Missing')).toBeVisible();

    await page.goto(`${listUrl}&lifecycle=missing`);
    expect(await rowNames(page)).toEqual([FIRST]);
    await page.goto(listUrl);
    await expect(page.getByRole('navigation', { name: 'Pages' })).toHaveCount(0);
    expect(await rowNames(page)).toHaveLength(50);
    expect(await rowNames(page)).not.toContain(FIRST);
  });

  test('a chip removes its filter and keeps the others and the order; focus lands on the chips', async ({
    page,
  }) => {
    await page.goto(`${listUrl}&type=skill&tag=paged&lifecycle=all&sort=name&dir=desc`);
    const chips = page.getByRole('list', { name: 'Applied filters' });
    await expect(chips.getByRole('listitem')).toHaveText([
      /^Type: skill/,
      /^Repository: list-e2e/,
      /^Tag: paged/,
      /^Show: All/,
    ]);
    const remove = chips.getByRole('link', { name: 'Remove filter Tag: paged' });
    // Keyboard only: tab to the link and follow it.
    await remove.focus();
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(
      new RegExp(`type=skill&repository=${repositoryId}&lifecycle=all&sort=name&dir=desc#filters$`),
    );
    await expect(chips).toBeFocused();
    await expect(chips.getByRole('listitem')).toHaveCount(3);
    await expect(page.getByRole('columnheader', { name: 'Name, sorted descending' })).toBeVisible();

    // The form shows what the URL applies after a client-side removal, and submitting it does not
    // bring a removed filter back (Codex review round 1).
    await chips.getByRole('link', { name: 'Remove filter Type: skill' }).click();
    await expect(chips.getByRole('listitem')).toHaveCount(2);
    await expect(page.locator('select[name="type"]')).toHaveValue('');
    await expect(page.locator('select[name="lifecycle"]')).toHaveValue('all');
    await page.getByRole('button', { name: 'Filter' }).click();
    await expect(page).toHaveURL(/type=&/);
    await expect(chips.getByRole('listitem')).toHaveText([/^Repository: list-e2e/, /^Show: All/]);
    // Submitting the form keeps the order (hidden fields).
    await expect(page).toHaveURL(/sort=name&dir=desc/);

    await chips.getByRole('link', { name: 'Remove filter Show: All' }).click();
    await expect(chips.getByRole('listitem')).toHaveCount(1);
    await expect(page.locator('select[name="lifecycle"]')).toHaveValue('');
    await chips.getByRole('link', { name: /Remove filter Repository/ }).click();
    await expect(page).toHaveURL(/\/artifacts\?sort=name&dir=desc#artifact-filters$/);
    await expect(page.getByRole('list', { name: 'Applied filters' })).toHaveCount(0);
    await expect(page.getByRole('search')).toBeFocused();
  });

  test('chips and pagination fit at 320px', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 640 });
    await page.goto(`${listUrl}&type=skill&lifecycle=all`);
    await expect(page.getByRole('list', { name: 'Applied filters' })).toBeVisible();
    await expect(page.getByRole('navigation', { name: 'Pages' })).toBeVisible();
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(overflow).toBe(0);
  });
});
