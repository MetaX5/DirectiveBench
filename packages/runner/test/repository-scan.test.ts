import * as childProcess from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as core from '@directivebench/core';
import {
  discoverArtifacts,
  MAX_FRONTMATTER_JSON_BYTES,
  MAX_FRONTMATTER_SOURCE_BYTES,
} from '@directivebench/core';
import {
  enqueueRepositoryScanJob,
  getJob,
  getRepository,
  getRepositoryScan,
  importArtifactVersion,
  MAX_SKIPPED_USER_LEVEL_FOLDERS,
  migrateDatabase,
  openDatabase,
  registerLocalRepository,
  schema,
  withTransaction,
  type DatabaseHandle,
} from '@directivebench/database';
import { LocalRunner } from '../src/index';
import { userLevelAgentFolders } from '../src/repository-scan';
import {
  ASSIGNED_METADATA,
  assignUserMetadata,
  userMetadata,
  versionHistory,
  withOneNewVersion,
} from './support/rescan';

// Every process-spawning function stays real but observable: a scan must call none of them.
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof childProcess>();
  return {
    ...actual,
    spawn: vi.fn(actual.spawn),
    spawnSync: vi.fn(actual.spawnSync),
    exec: vi.fn(actual.exec),
    execSync: vi.fn(actual.execSync),
    execFile: vi.fn(actual.execFile),
    execFileSync: vi.fn(actual.execFileSync),
    fork: vi.fn(actual.fork),
  };
});

// The scan's discovery stays real; a test can lower its limits (FR-102-16).
// `afterDiscovery` runs when discovery has finished, before the scan stores its results.
const discoveryHooks = vi.hoisted(() => ({
  limits: undefined as Partial<core.DiscoveryLimits> | undefined,
  afterDiscovery: null as ((signal: AbortSignal | undefined) => void) | null,
}));
vi.mock('@directivebench/core', async (importOriginal) => {
  const actual = await importOriginal<typeof core>();
  return {
    ...actual,
    discoverArtifacts: async (root: string, options?: core.DiscoveryOptions) => {
      const result = await actual.discoverArtifacts(root, {
        ...options,
        limits: discoveryHooks.limits,
      });
      discoveryHooks.afterDiscovery?.(options?.signal);
      return result;
    },
  };
});

/** Scanning a 1 MB primary file takes ~0.7 s locally and up to ~2 s on a loaded CI runner. */
const LARGE_SOURCE_TIMEOUT_MS = 20_000;

const migrations = fileURLToPath(new URL('../../database/migrations', import.meta.url));

/** Fixture git commands ignore the developer's system and global config. */
const FIXTURE_GIT_ENV = {
  ...process.env,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
};

let handle: DatabaseHandle;
let dataDir: string;
let sources: string;
let marker: string;

beforeEach(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'directivebench-scan-data-'));
  // realpath: on macOS the temp directory is behind the /var → /private/var symlink. `.native`
  // also expands Windows 8.3 names (RUNNER~1) as the runner's own realpath does (issue 160).
  sources = realpathSync.native(mkdtempSync(join(tmpdir(), 'directivebench-scan-sources-')));
  marker = join(sources, 'executed.marker');
  handle = openDatabase(join(dataDir, 'directivebench.db'));
  await migrateDatabase(handle, migrations);
});

afterEach(() => {
  discoveryHooks.limits = undefined;
  discoveryHooks.afterDiscovery = null;
  vi.unstubAllEnvs();
  handle.close();
  rmSync(dataDir, { recursive: true, force: true });
  for (const name of readdirSync(sources)) chmodSync(join(sources, name), 0o755);
  rmSync(sources, { recursive: true, force: true });
});

function write(root: string, files: Record<string, string>): void {
  for (const [relPath, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, relPath)), { recursive: true });
    writeFileSync(join(root, relPath), content);
  }
}

/**
 * Points the runner's home directory at `home`. The runner passes `os.homedir()`, which reads
 * `HOME` on POSIX and `USERPROFILE` on Windows (issue #301), so both are stubbed.
 */
function stubHome(home: string): void {
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
}

/** chmod cannot make a directory unreadable on Windows (issue #301): those tests are POSIX-only. */
const posixOnly = it.skipIf(process.platform === 'win32');

const touch = (path: string) => `#!/bin/sh\ntouch "${path}"\n`;

/**
 * A git work tree with every artifact format of the issue, a multi-file skill, decoys, skipped
 * directories, symlinks and hostile content: hooks, an fsmonitor, a filter driver, package
 * scripts and executable files that all create `marker` if anything ever runs them.
 */
function buildRepository(name = 'team-skills'): string {
  const repo = join(sources, name);
  mkdirSync(repo);
  childProcess.execFileSync('git', ['init', '-q', '-b', 'main'], {
    cwd: repo,
    env: FIXTURE_GIT_ENV,
  });
  write(repo, {
    '.agents/skills/review/SKILL.md':
      '---\nname: review\ndescription: Review pull requests.\n---\n# Review\nSee [checklist](references/checklist.md).\n',
    '.agents/skills/review/references/checklist.md': '# Checklist\n',
    '.agents/skills/review/scripts/run.sh': touch(marker),
    '.agents/skills/review/templates/report.md': '# Report\n',
    'AGENTS.md': '# Repository rules\n',
    '.cursor/rules/react.mdc': '---\nglobs: "src/**/*.tsx"\nalwaysApply: false\n---\n# React\n',
    '.github/copilot-instructions.md': '# Copilot\n',
    'README.md': '# Not an artifact\n',
    'package.json': JSON.stringify({ scripts: { postinstall: `touch ${marker}` } }),
    '.gitattributes': '*.md filter=evil\n',
    'node_modules/pkg/SKILL.md': '---\nname: hidden\n---\n',
    '.git/hooks/post-checkout': touch(marker),
    '.git/hooks/post-index-change': touch(marker),
    '.git/fsmonitor.sh': touch(marker),
  });
  for (const script of [
    '.agents/skills/review/scripts/run.sh',
    '.git/hooks/post-checkout',
    '.git/hooks/post-index-change',
    '.git/fsmonitor.sh',
  ]) {
    chmodSync(join(repo, script), 0o755);
  }
  chmodSync(join(repo, 'AGENTS.md'), 0o755);
  const hostileConfig: [string, string][] = [
    ['core.fsmonitor', join(repo, '.git/fsmonitor.sh')],
    ['filter.evil.smudge', touch(marker)],
    ['filter.evil.clean', touch(marker)],
  ];
  for (const [key, value] of hostileConfig) {
    childProcess.execFileSync('git', ['config', key, value], { cwd: repo, env: FIXTURE_GIT_ENV });
  }
  // Symlinks: one at a candidate path (an error), one inside the skill (skipped), both pointing
  // outside the repository.
  const outside = join(sources, 'outside');
  write(outside, { 'CLAUDE.md': '# Outside\n', 'secret.md': 'secret\n' });
  symlinkSync(join(outside, 'CLAUDE.md'), join(repo, 'CLAUDE.md'));
  symlinkSync(join(outside, 'secret.md'), join(repo, '.agents/skills/review/secret.md'));
  return repo;
}

async function register(location: string, provider: 'local-git' | 'local-directory') {
  const outcome = await registerLocalRepository(
    handle,
    { provider, name: location.split('/').pop() ?? location, location, defaultBranch: null },
    { homeDirectory: join(sources, 'home'), confirmedLocation: location, userLevel: null },
  );
  if (outcome.status !== 'registered') throw new Error('not registered');
  return outcome.repository;
}

function createRunner(overrides: Partial<ConstructorParameters<typeof LocalRunner>[0]> = {}) {
  return new LocalRunner({
    handle,
    fixtureStore: join(dataDir, 'fixtures'),
    cacheDir: join(dataDir, 'cache'),
    adapters: new Map(),
    workspaceRoot: join(dataDir, 'workspaces'),
    ...overrides,
  });
}

async function scan(repositoryId: string) {
  const { job } = await enqueueRepositoryScanJob(handle, { repositoryId });
  const [execution] = await createRunner().runUntilIdle();
  const result = await getRepositoryScan(handle.db, job.id);
  if (!result?.result) throw new Error('scan has no result');
  // A scan that could not run is a failed job; its typed outcome stays in `jobs.result`.
  expect(execution).toMatchObject(
    result.result.ok
      ? { jobId: job.id, status: 'completed', error: null }
      : { jobId: job.id, status: 'failed', error: result.result.message },
  );
  return result.result;
}

interface StoredOccurrence {
  path: string;
  commitSha: string | null;
  type: string;
  format: string;
  primaryFile: string;
  sourceCommitSha: string | null;
  files: { path: string }[];
  parsedMetadata: Record<string, unknown>;
}

/** Occurrences joined with their artifact and latest version, by path (plain SQL for tests). */
function storedOccurrences(): StoredOccurrence[] {
  const rows = handle.sqlite
    .prepare(
      `select o.path, o.commit_sha as commitSha, a.type, v.format, v.primary_file as primaryFile,
              v.source_commit_sha as sourceCommitSha, v.files, v.parsed_metadata as parsedMetadata
         from artifact_occurrences o
         join artifacts a on a.id = o.artifact_id
         join artifact_versions v on v.id = o.latest_version_id
        order by o.path`,
    )
    .all() as unknown as (Omit<StoredOccurrence, 'files' | 'parsedMetadata'> & {
    files: string;
    parsedMetadata: string;
  })[];
  return rows.map((row) => ({
    ...row,
    files: JSON.parse(row.files) as { path: string }[],
    parsedMetadata: JSON.parse(row.parsedMetadata) as Record<string, unknown>,
  }));
}

describe('repository-scan jobs', () => {
  it('discovers every artifact of a repository with type, format, occurrence path and manifest', async () => {
    const repo = buildRepository();
    const repository = await register(repo, 'local-git');
    vi.clearAllMocks();

    const result = await scan(repository.id);

    expect(result).toMatchObject({
      ok: true,
      discovered: 4,
      createdArtifacts: 4,
      createdVersions: 4,
      errorCount: 1,
      errors: [
        {
          path: 'CLAUDE.md',
          code: 'symlink',
          message: 'CLAUDE.md is a symbolic link and is not followed',
        },
      ],
    });
    const occurrences = storedOccurrences();
    expect(occurrences.map((o) => [o.path, o.type, o.format, o.primaryFile])).toEqual([
      ['.agents/skills/review', 'skill', 'skill-md', 'SKILL.md'],
      ['.cursor/rules/react.mdc', 'rule', 'cursor-rule', 'react.mdc'],
      [
        '.github/copilot-instructions.md',
        'instruction',
        'copilot-instructions',
        'copilot-instructions.md',
      ],
      ['AGENTS.md', 'instruction', 'agents-md', 'AGENTS.md'],
    ]);
    // Every regular file of the skill is in the manifest (FR-102-12); the symlink is skipped.
    expect(occurrences[0]?.files.map((file) => file.path)).toEqual([
      'SKILL.md',
      'references/checklist.md',
      'scripts/run.sh',
      'templates/report.md',
    ]);
    expect(occurrences[0]?.parsedMetadata).toMatchObject({
      skipped: [{ path: 'secret.md', reason: 'symlink' }],
    });
    // The working tree is scanned: no commit is attributed.
    expect(occurrences.every((o) => o.commitSha === null && o.sourceCommitSha === null)).toBe(true);
    const stored = await getRepository(handle.db, repository.id);
    expect(stored).toMatchObject({ syncStatus: 'ok', syncError: null, lastCommitSha: null });
    expect(stored?.lastSyncAt).not.toBeNull();

    // Nothing ran: no process was spawned, no hook, filter, fsmonitor or script left a marker.
    expect(existsSync(marker)).toBe(false);
    for (const spawned of [
      childProcess.spawn,
      childProcess.spawnSync,
      childProcess.exec,
      childProcess.execSync,
      childProcess.execFile,
      childProcess.execFileSync,
      childProcess.fork,
    ]) {
      expect(spawned).not.toHaveBeenCalled();
    }
  });

  it('gives identical artifacts, order, hashes and warnings when the same tree is scanned twice', async () => {
    const repo = buildRepository();
    const repository = await register(repo, 'local-git');
    const first = await discoverArtifacts(repo);
    const firstResult = await scan(repository.id);
    const second = await discoverArtifacts(repo);
    const secondResult = await scan(repository.id);

    expect(second).toEqual(first);
    const { durationMs: _a, ...firstRest } = firstResult as Extract<
      typeof firstResult,
      { ok: true }
    >;
    const { durationMs: _b, ...secondRest } = secondResult as Extract<
      typeof secondResult,
      { ok: true }
    >;
    expect(secondRest).toEqual({ ...firstRest, createdArtifacts: 0, createdVersions: 0 });
    expect(await handle.db.$count(schema.artifactVersions)).toBe(4);
  });

  // Issue #19 (SPEC-013 M1 AC2, SPEC-103 FR-103-06/07, SPEC-001 principle 15).
  it.each(['local-git', 'local-directory'] as const)(
    'versions only changed content on a %s rescan and keeps what the user assigned',
    async (provider) => {
      const repo = join(sources, `rescan-${provider}`);
      write(repo, {
        '.agents/skills/review/SKILL.md': '---\nname: review\n---\n# Review\n',
        '.agents/skills/review/references/checklist.md': '# Checklist\n',
        'AGENTS.md': '# Repository rules\n',
        '.cursor/rules/react.mdc': '---\nglobs: "src/**/*.tsx"\n---\n# React\n',
        'README.md': '# Not an artifact\n',
      });
      if (provider === 'local-git') {
        const gitIn = (args: string[]) =>
          childProcess.execFileSync('git', args, { cwd: repo, env: FIXTURE_GIT_ENV });
        gitIn(['init', '-q', '-b', 'main']);
        gitIn(['add', '-A']);
        gitIn(['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'init']);
      }
      const repository = await register(repo, provider);
      expect(await scan(repository.id)).toMatchObject({ ok: true, createdVersions: 3 });
      const first = versionHistory(handle);
      const skill = first['.agents/skills/review']?.artifactId ?? '';
      await assignUserMetadata(handle, skill);

      // Unchanged, and changed only outside the artifacts: 0 new versions, nothing renumbered.
      expect(await scan(repository.id)).toMatchObject({
        ok: true,
        createdArtifacts: 0,
        createdVersions: 0,
      });
      write(repo, { 'README.md': '# Edited, still not an artifact\n' });
      expect(await scan(repository.id)).toMatchObject({ ok: true, createdVersions: 0 });
      expect(versionHistory(handle)).toEqual(first);

      // One edited file — a supporting file of the skill, left uncommitted: the working tree is
      // what a local scan versions — is one new version of that artifact.
      write(repo, { '.agents/skills/review/references/checklist.md': '# Checklist, edited\n' });
      expect(await scan(repository.id)).toMatchObject({
        ok: true,
        createdArtifacts: 0,
        createdVersions: 1,
      });
      const second = versionHistory(handle);
      expect(second).toEqual(withOneNewVersion(first, '.agents/skills/review'));
      expect(await userMetadata(handle, skill)).toEqual(ASSIGNED_METADATA);

      // A revert reuses the earlier version (FR-103-07); the edit's version is kept.
      write(repo, { '.agents/skills/review/references/checklist.md': '# Checklist\n' });
      expect(await scan(repository.id)).toMatchObject({ ok: true, createdVersions: 0 });
      expect(versionHistory(handle)).toEqual({
        ...second,
        '.agents/skills/review': { ...second['.agents/skills/review'], latest: 1 },
      });
      expect(await userMetadata(handle, skill)).toEqual(ASSIGNED_METADATA);
    },
  );

  it('reads nothing outside the registered repository, including user-level skill folders', async () => {
    const home = join(sources, 'home');
    write(home, { '.claude/skills/global/SKILL.md': '---\nname: global\n---\n' });
    stubHome(home);
    write(sources, { 'sibling/AGENTS.md': '# Sibling\n' });
    const project = join(sources, 'project');
    write(project, { 'AGENTS.md': '# Project\n' });
    symlinkSync(join(sources, 'sibling'), join(project, 'linked-dir'));
    const repository = await register(project, 'local-directory');

    const result = await scan(repository.id);
    expect(result).toMatchObject({ ok: true, discovered: 1, errorCount: 0 });
    expect(storedOccurrences().map((o) => o.path)).toEqual(['AGENTS.md']);
  });

  it('always skips user-level agent folders, even in a confirmed home directory scan (D05)', async () => {
    const home = join(sources, 'home');
    write(home, {
      'AGENTS.md': '# Home rules\n',
      '.claude/skills/global/SKILL.md': '---\nname: global\n---\n',
      '.claude/CLAUDE.md': '# User-level Claude\n',
      '.codex/AGENTS.md': '# User-level Codex\n',
      '.agents/skills/user/SKILL.md': '---\nname: user\n---\n',
      '.cursor/rules/user.mdc': '---\nalwaysApply: true\n---\n',
      '.config/cursor/rules/x.mdc': '---\nalwaysApply: true\n---\n',
      // A project's own `.claude/skills` is not user-level and is scanned.
      'project/.claude/skills/local/SKILL.md': '---\nname: local\n---\n',
    });
    stubHome(home);
    vi.stubEnv('XDG_CONFIG_HOME', '');
    vi.stubEnv('CLAUDE_CONFIG_DIR', '');
    vi.stubEnv('CODEX_HOME', '');
    const repository = await register(home, 'local-directory');

    const result = await scan(repository.id);
    expect(result).toMatchObject({
      ok: true,
      discovered: 2,
      errorCount: 0,
      skippedUserLevelFolders: ['.agents', '.claude', '.codex', '.config/cursor', '.cursor'],
      skippedUserLevelFolderCount: 5,
    });
    expect(storedOccurrences().map((o) => o.path)).toEqual([
      'AGENTS.md',
      'project/.claude/skills/local',
    ]);
  });

  it('skips the user-level folders below an ancestor, behind symlinks and from the environment', async () => {
    const home = join(sources, 'home');
    write(home, { '.claude/skills/global/SKILL.md': '---\nname: global\n---\n' });
    // `~/.codex` is a symlink into a dotfiles folder that the scanned ancestor also contains.
    write(sources, {
      'dotfiles/codex/AGENTS.md': '# User-level Codex\n',
      'claude-config/CLAUDE.md': '# CLAUDE_CONFIG_DIR\n',
      'codex-home/AGENTS.md': '# CODEX_HOME\n',
      'xdg/cursor/rules/x.mdc': '---\nalwaysApply: true\n---\n',
      'projects/app/AGENTS.md': '# App\n',
      // Another user's home next to this one (as in /home/<user>), and a plain file.
      'other-user/.claude/skills/theirs/SKILL.md': '---\nname: theirs\n---\n',
      'other-user/.config/cursor/rules/y.mdc': '---\nalwaysApply: true\n---\n',
      'other-user/AGENTS.md': '# Their project rules\n',
      'notes.txt': 'not a directory\n',
    });
    symlinkSync(join(sources, 'dotfiles/codex'), join(home, '.codex'));
    stubHome(home);
    vi.stubEnv('XDG_CONFIG_HOME', join(sources, 'xdg'));
    vi.stubEnv('CLAUDE_CONFIG_DIR', join(sources, 'claude-config'));
    vi.stubEnv('CODEX_HOME', join(sources, 'codex-home'));
    const repository = await register(sources, 'local-directory');

    const result = await scan(repository.id);
    expect(result).toMatchObject({
      ok: true,
      skippedUserLevelFolders: [
        'claude-config',
        'codex-home',
        'dotfiles/codex',
        'home/.claude',
        'other-user/.claude',
        'other-user/.config/cursor',
        'xdg/cursor',
      ],
    });
    expect(storedOccurrences().map((o) => o.path)).toEqual([
      'other-user/AGENTS.md',
      'projects/app/AGENTS.md',
    ]);
  });

  it("skips a sibling home's agent folder under its symlink target inside an ancestor scan", async () => {
    const home = join(sources, 'home');
    write(home, { 'AGENTS.md': '# Home rules\n' });
    // `/home/bob/.claude` → `/home/dotfiles/bob-claude`: both spellings lie in the scanned tree.
    write(sources, {
      'dotfiles/bob-claude/CLAUDE.md': '# Bob user-level\n',
      'dotfiles/bob-claude/skills/theirs/SKILL.md': '---\nname: theirs\n---\n',
      'dotfiles/AGENTS.md': '# Dotfiles project rules\n',
    });
    mkdirSync(join(sources, 'bob'));
    symlinkSync(join(sources, 'dotfiles/bob-claude'), join(sources, 'bob/.claude'));
    stubHome(home);
    const repository = await register(sources, 'local-directory');

    const result = await scan(repository.id);
    expect(result).toMatchObject({ ok: true, skippedUserLevelFolders: ['dotfiles/bob-claude'] });
    expect(storedOccurrences().map((o) => o.path)).toEqual([
      'dotfiles/AGENTS.md',
      'home/AGENTS.md',
    ]);
    expect(await userLevelAgentFolders(home, {}, sources)).toEqual(
      expect.arrayContaining([join(sources, 'bob/.claude'), join(sources, 'dotfiles/bob-claude')]),
    );
  });

  it('stores the total of skipped user-level folders when the list is cut at the cap (issue 45)', async () => {
    const home = join(sources, 'home');
    write(home, { 'AGENTS.md': '# Home rules\n' });
    // 60 sibling homes, each with a `.claude` folder: 60 skipped folders, more than the cap.
    const siblings = Array.from({ length: 60 }, (_, i) => `user${String(i).padStart(2, '0')}`);
    for (const user of siblings) write(join(sources, user), { '.claude/CLAUDE.md': '# Theirs\n' });
    stubHome(home);
    vi.stubEnv('XDG_CONFIG_HOME', '');
    vi.stubEnv('CLAUDE_CONFIG_DIR', '');
    vi.stubEnv('CODEX_HOME', '');
    const repository = await register(sources, 'local-directory');

    const result = await scan(repository.id);
    expect(result).toMatchObject({ ok: true, skippedUserLevelFolderCount: 60 });
    expect(result.ok && result.skippedUserLevelFolders).toHaveLength(
      MAX_SKIPPED_USER_LEVEL_FOLDERS,
    );
    expect(storedOccurrences().map((o) => o.path)).toEqual(['home/AGENTS.md']);
  });

  it('keeps the project folders of a repository that sits next to the home directory', async () => {
    const home = join(sources, 'home');
    write(home, { '.claude/skills/global/SKILL.md': '---\nname: global\n---\n' });
    const neighbour = join(sources, 'team-repo');
    write(neighbour, { '.claude/skills/team/SKILL.md': '---\nname: team\n---\n' });
    stubHome(home);
    const repository = await register(neighbour, 'local-directory');

    expect(await scan(repository.id)).toMatchObject({
      ok: true,
      skippedUserLevelFolders: [],
      skippedUserLevelFolderCount: 0,
    });
    expect(storedOccurrences().map((o) => o.path)).toEqual(['.claude/skills/team']);
  });

  it('reads nothing from a registered location that is itself a user-level folder', async () => {
    const home = join(sources, 'home');
    write(home, { '.claude/skills/global/SKILL.md': '---\nname: global\n---\n' });
    stubHome(home);
    const repository = await register(join(home, '.claude', 'skills'), 'local-directory');

    expect(await scan(repository.id)).toMatchObject({
      ok: true,
      scannedFiles: 0,
      discovered: 0,
      skippedUserLevelFolders: ['.'],
      skippedUserLevelFolderCount: 1,
    });
    expect(storedOccurrences()).toEqual([]);
  });

  it('lists the user-level folders of a home directory that cannot be resolved', async () => {
    const env = { XDG_CONFIG_HOME: 'relative/xdg', CLAUDE_CONFIG_DIR: 'relative', CODEX_HOME: '' };
    // `resolve`: on Windows the root-relative path gets the current drive (issue #301).
    const home = resolve('/nonexistent-home');
    expect(await userLevelAgentFolders('/nonexistent-home', env, '/')).toEqual([
      join(home, '.agents'),
      join(home, '.claude'),
      join(home, '.codex'),
      join(home, '.config', 'cursor'),
      join(home, '.cursor'),
    ]);
    // A parent that cannot be listed contributes no sibling homes.
    expect(
      await userLevelAgentFolders('/nonexistent-parent/home', {}, '/nonexistent-parent'),
    ).toHaveLength(5);
  });

  it('refuses a registered location that was replaced by a symlink, and records the error', async () => {
    const project = join(sources, 'project');
    write(project, { 'AGENTS.md': '# Project\n' });
    const repository = await register(project, 'local-directory');
    const elsewhere = join(sources, 'elsewhere');
    write(elsewhere, { 'AGENTS.md': '# Elsewhere\n' });
    renameSync(project, join(sources, 'moved'));
    symlinkSync(elsewhere, project);

    const result = await scan(repository.id);
    expect(result).toEqual({
      ok: false,
      code: 'location-changed',
      message:
        'The registered location now resolves to another place (it was moved or replaced by a symbolic link). Register the directory again.',
    });
    expect(await handle.db.$count(schema.artifacts)).toBe(0);
    expect(await getRepository(handle.db, repository.id)).toMatchObject({
      syncStatus: 'error',
      syncError: result.ok ? null : result.message,
    });
  });

  it('reports a missing directory and a file', async () => {
    const missing = await register(join(sources, 'missing'), 'local-directory');
    expect(await scan(missing.id)).toMatchObject({ ok: false, code: 'path-not-found' });

    writeFileSync(join(sources, 'file'), 'x');
    const file = await register(join(sources, 'file'), 'local-directory');
    expect(await scan(file.id)).toMatchObject({ ok: false, code: 'not-a-directory' });
  });

  posixOnly('reports an unreadable directory (chmod 000)', async () => {
    const locked = join(sources, 'locked');
    mkdirSync(locked);
    const unreadable = await register(locked, 'local-directory');
    chmodSync(locked, 0o000);
    expect(await scan(unreadable.id)).toMatchObject({
      ok: false,
      code: 'permission-denied',
      message: 'DirectiveBench cannot read the registered directory.',
    });

    const parent = join(sources, 'parent');
    mkdirSync(join(parent, 'child'), { recursive: true });
    const hidden = await register(join(parent, 'child'), 'local-directory');
    chmodSync(parent, 0o000);
    expect(await scan(hidden.id)).toMatchObject({
      ok: false,
      code: 'permission-denied',
      message: 'DirectiveBench cannot access the registered directory.',
    });
  });

  // chmod 000 makes no directory unreadable on Windows.
  posixOnly(
    'keeps the stored version of a skill it cannot read completely, or not at all',
    async () => {
      const repo = buildRepository();
      const repository = await register(repo, 'local-git');
      await scan(repository.id);
      const skillOccurrence = () =>
        handle.sqlite
          .prepare("select * from artifact_occurrences where path = '.agents/skills/review'")
          .get();
      const before = skillOccurrence();
      expect(await handle.db.$count(schema.artifactVersions)).toBe(4);

      // Changed content in a directory the scan cannot list: reading the rest of the skill would
      // store a new, incomplete version and make it the latest.
      writeFileSync(join(repo, '.agents/skills/review/templates/report.md'), '# Report v2\n');
      writeFileSync(join(repo, 'AGENTS.md'), '# Repository rules v2\n');
      const templates = join(repo, '.agents/skills/review/templates');
      chmodSync(templates, 0o000);
      try {
        expect(await scan(repository.id)).toMatchObject({
          ok: true,
          discovered: 3,
          createdVersions: 1,
          errors: expect.arrayContaining([
            {
              path: '.agents/skills/review/SKILL.md',
              code: 'read-failed',
              message:
                'Skill .agents/skills/review/SKILL.md is incomplete and was not discovered. Cannot read directory .agents/skills/review/templates (EACCES); its files were not scanned',
            },
          ]),
        });
      } finally {
        chmodSync(templates, 0o755);
      }
      // Same version, same status, same last-seen time: a read failure is neither a change nor a
      // removal.
      expect(skillOccurrence()).toEqual(before);
      expect(await handle.db.$count(schema.artifactVersions)).toBe(5);

      // The directory that holds the skills cannot be listed: the skill is not even a candidate.
      const skills = join(repo, '.agents/skills');
      chmodSync(skills, 0o000);
      try {
        expect(await scan(repository.id)).toMatchObject({
          ok: true,
          discovered: 3,
          createdVersions: 0,
          errors: expect.arrayContaining([
            {
              path: '.agents/skills',
              code: 'read-failed',
              message: 'Cannot read directory .agents/skills (EACCES); its files were not scanned',
            },
          ]),
        });
      } finally {
        chmodSync(skills, 0o755);
      }
      expect(skillOccurrence()).toEqual(before);
      expect(await handle.db.$count(schema.artifactVersions)).toBe(5);

      // Readable again: the change becomes the next version.
      expect(await scan(repository.id)).toMatchObject({ ok: true, createdVersions: 1 });
      expect(skillOccurrence()).not.toEqual(before);
    },
  );

  it('aborts a scan whose content exceeds the per-scan byte limit and writes nothing', async () => {
    const project = join(sources, 'project');
    write(project, { 'AGENTS.md': '# Project rules\n', 'CLAUDE.md': '# Claude\n' });
    const repository = await register(project, 'local-directory');
    discoveryHooks.limits = { maxScanBytes: 20 };

    const result = await scan(repository.id);
    expect(result).toEqual({
      ok: false,
      code: 'scan-failed',
      message:
        'The scan failed: Discovery aborted: the discovered artifacts exceed the limit of 20 bytes per scan',
    });
    expect(await handle.db.$count(schema.artifacts)).toBe(0);
    expect(await handle.db.$count(schema.artifactOccurrences)).toBe(0);
    expect(await getRepository(handle.db, repository.id)).toMatchObject({
      syncStatus: 'error',
      syncError: result.ok ? null : result.message,
      lastSyncAt: null,
    });
  });

  // Regression (review of PR #44 at 2d668f3): 99 aliases of a 1 MB string pass the alias limit
  // and were stored as ~100 MB of JSON for one file.
  it(
    'stores a skill whose aliases expand past the frontmatter JSON limit without its frontmatter',
    async () => {
      const project = join(sources, 'project');
      // Under MAX_FRONTMATTER_SOURCE_BYTES, so the block is parsed and only the JSON limit applies.
      const long = 'x'.repeat(60_000);
      write(project, {
        '.agents/skills/wide/SKILL.md': `---\nname: wide-name\ndescription: Wide.\na: &a "${long}"\nb: [${Array(99).fill('*a').join(', ')}]\n---\n# Wide\n`,
        'AGENTS.md': '# Project rules\n',
      });
      const repository = await register(project, 'local-directory');

      expect(await scan(repository.id)).toMatchObject({ ok: true, discovered: 2, errorCount: 0 });
      const [skill] = storedOccurrences();
      expect(skill?.path).toBe('.agents/skills/wide');
      // The whole block is discarded, so the name falls back to the skill's directory.
      expect(
        handle.sqlite.prepare("select name from artifacts where type = 'skill'").get(),
      ).toEqual({
        name: 'wide',
      });
      expect(skill?.parsedMetadata).toMatchObject({
        frontmatter: {},
        warnings: expect.arrayContaining([
          `Invalid frontmatter: frontmatter cannot be stored as JSON: it expands to more than ${MAX_FRONTMATTER_JSON_BYTES} bytes of JSON (the limit was reached under the key "b")`,
        ]) as unknown,
      });
      const stored = handle.sqlite
        .prepare('select max(length(parsed_metadata)) as size from artifact_versions')
        .get() as { size: number };
      expect(stored.size).toBeLessThan(10_000);
    },
    LARGE_SOURCE_TIMEOUT_MS,
  );

  // Regression (#49): a 1 MiB block of many keys is not parsed (the parse is quadratic in them).
  it('stores a skill whose frontmatter block is over the source cap without its frontmatter', async () => {
    const project = join(sources, 'project');
    const keys = Array.from({ length: 100_000 }, (_, i) => `k${i}: 1`).join('\n');
    write(project, {
      '.agents/skills/huge/SKILL.md': `---\nname: huge-name\n${keys}\n---\n# Huge\n`,
      'AGENTS.md': '# Project rules\n',
    });
    const repository = await register(project, 'local-directory');

    expect(await scan(repository.id)).toMatchObject({ ok: true, discovered: 2, errorCount: 0 });
    const [skill] = storedOccurrences();
    expect(skill?.path).toBe('.agents/skills/huge');
    expect(handle.sqlite.prepare("select name from artifacts where type = 'skill'").get()).toEqual({
      name: 'huge',
    });
    expect(skill?.parsedMetadata).toMatchObject({
      frontmatter: {},
      warnings: expect.arrayContaining([
        `Invalid frontmatter: frontmatter is longer than ${MAX_FRONTMATTER_SOURCE_BYTES} bytes`,
      ]) as unknown,
    });
  });

  it('stores a skill whose frontmatter name or description holds U+0000 without them (issue 265)', async () => {
    // YAML turns "\0" into U+0000 although the file holds no NUL byte, and valid UTF-8 may hold
    // U+0000 after the first 8 KiB that the binary check reads. Neither may reach a TEXT column:
    // node:sqlite on Node 22 returns such a value truncated at the NUL.
    const project = join(sources, 'project');
    write(project, {
      '.agents/skills/nul/SKILL.md':
        '---\nname: "evil\\0hidden"\ndescription: "a\\0b"\n---\n# Nul\n',
      'AGENTS.md': `${'x'.repeat(9000)}\n# Rules\0hidden\n`,
    });
    const repository = await register(project, 'local-directory');

    expect(await scan(repository.id)).toMatchObject({ ok: true, discovered: 2, errorCount: 0 });
    expect(
      handle.sqlite.prepare('select type, name, description from artifacts order by type').all(),
    ).toEqual([
      { type: 'instruction', name: 'AGENTS.md', description: null },
      { type: 'skill', name: 'nul', description: 'Nul' },
    ]);
    expect(storedOccurrences()[0]?.parsedMetadata).toMatchObject({
      warnings: [
        'Frontmatter `description` contains a NUL character (U+0000) and is ignored',
        'Frontmatter `name` contains a NUL character (U+0000) and is ignored',
      ],
    });
  });

  it('stores an artifact whose frontmatter JSON cannot represent, with a warning, next to the others', async () => {
    // YAML is not JSON: a self-referring alias parses to a circular object. Stored as is, it
    // threw inside the one scan transaction and failed every scan of the repository.
    const project = join(sources, 'project');
    write(project, {
      '.agents/skills/loop/SKILL.md':
        '---\nname: loop\ndescription: Loops.\nmetadata: &a {self: *a}\n---\n# Loop\n',
      'AGENTS.md': '# Project rules\n',
    });
    const repository = await register(project, 'local-directory');

    const result = await scan(repository.id);
    expect(result).toMatchObject({ ok: true, discovered: 2, createdArtifacts: 2, errorCount: 0 });
    const occurrences = storedOccurrences();
    expect(occurrences.map((o) => o.path)).toEqual(['.agents/skills/loop', 'AGENTS.md']);
    expect(occurrences[0]?.parsedMetadata).toMatchObject({
      frontmatter: {},
      warnings: expect.arrayContaining([
        'Invalid frontmatter: frontmatter cannot be stored as JSON: it contains an alias that refers to itself under the key "metadata"',
      ]) as unknown,
    });
    expect(occurrences[1]?.parsedMetadata).toMatchObject({ warnings: [] });
    expect(await getRepository(handle.db, repository.id)).toMatchObject({
      syncStatus: 'ok',
      syncError: null,
    });
  });

  it('stores nothing when the runner shuts down while the results wait behind another transaction', async () => {
    const project = join(sources, 'project');
    write(project, { 'AGENTS.md': '# Project rules\n' });
    const repository = await register(project, 'local-directory');
    const { job } = await enqueueRepositoryScanJob(handle, { repositoryId: repository.id });
    const runner = createRunner();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let holding: Promise<void> | undefined;
    let stopped: Promise<void> | undefined;
    // Another job's transaction holds the connection when discovery ends, so the scan's apply
    // transaction queues behind it (the scan's own abort check has passed by then). Once it is
    // queued, the runner shuts down; the other transaction ends only after the abort.
    discoveryHooks.afterDiscovery = (signal) => {
      holding = withTransaction(handle, () => gate);
      signal?.addEventListener('abort', () => release());
      setImmediate(() => {
        stopped = runner.stop();
      });
    };

    const [execution] = await runner.runUntilIdle();
    await holding;
    await stopped;
    expect(execution).toMatchObject({ jobId: job.id, status: 'interrupted', error: null });
    expect((await getJob(handle.db, job.id))?.status).toBe('interrupted');
    expect(await handle.db.$count(schema.artifacts)).toBe(0);
    expect(await handle.db.$count(schema.artifactOccurrences)).toBe(0);
    expect((await getRepository(handle.db, repository.id))?.lastSyncAt).toBeNull();
  });

  it('refuses the filesystem root, unknown repositories and non-local providers', async () => {
    const root = await handle.db
      .insert(schema.repositories)
      .values({
        id: 'repo_root',
        provider: 'local-directory',
        name: '/',
        location: '/',
        createdAt: 'now',
        updatedAt: 'now',
      })
      .returning();
    expect(await scan(root[0]?.id ?? '')).toEqual({
      ok: false,
      code: 'filesystem-root',
      message: 'The filesystem root cannot be scanned.',
    });

    await importArtifactVersion(handle, {
      repository: { provider: 'bundled-examples', name: 'Bundled', location: '/opt/examples' },
      path: 'AGENTS.md',
      slug: 'agents-md',
      name: 'AGENTS.md',
      type: 'instruction',
      description: null,
      format: 'agents-md',
      primaryFile: 'AGENTS.md',
      files: [{ path: 'AGENTS.md', content: '#\n' }],
      parsedMetadata: {},
    });
    const bundled = handle.sqlite
      .prepare("select id from repositories where provider = 'bundled-examples'")
      .get() as { id: string } | undefined;
    // A scan job for a bundled repository can only exist if inserted directly.
    await handle.db.insert(schema.jobs).values({
      id: 'job_bundled',
      type: 'repository-scan',
      status: 'pending',
      payload: { repositoryId: bundled?.id ?? '' },
      createdAt: '2026-01-01T00:00:00Z',
    });
    await handle.db.insert(schema.jobs).values({
      id: 'job_missing',
      type: 'repository-scan',
      status: 'pending',
      payload: { repositoryId: 'repo_missing' },
      createdAt: '2026-01-01T00:00:01Z',
    });
    await createRunner().runUntilIdle();
    expect(await getJob(handle.db, 'job_bundled')).toMatchObject({
      status: 'failed',
      result: { ok: false, code: 'unsupported-provider' },
    });
    expect(await getJob(handle.db, 'job_missing')).toMatchObject({
      status: 'failed',
      error: 'The repository no longer exists.',
      result: {
        ok: false,
        code: 'repository-not-found',
        message: 'The repository no longer exists.',
      },
    });
  });

  it('fails a job whose payload no longer validates', async () => {
    await handle.db.insert(schema.jobs).values({
      id: 'job_bad',
      type: 'repository-scan',
      status: 'pending',
      payload: { repositoryId: '', path: '/etc' },
      createdAt: '2026-01-01T00:00:00Z',
    });
    const [execution] = await createRunner().runUntilIdle();
    expect(execution).toMatchObject({ jobId: 'job_bad', status: 'failed' });
    expect(execution?.error).toMatch(/^The stored scan request is invalid: /);
  });
});
