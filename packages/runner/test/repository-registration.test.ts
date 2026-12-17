import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  migrateDatabase,
  openDatabase,
  schema,
  type DatabaseHandle,
} from '@directivebench/database';
import {
  LOCAL_GIT_TIMEOUT_MS,
  RegistrationCancelledError,
  absolutePathEntries,
  buildGitEnv,
  findGitExecutable,
  hardenedGitArgs,
  inspectLocalPath,
  registerLocalPath,
  type LocalPathInspectionOptions,
} from '../src/index';

const migrations = fileURLToPath(new URL('../../database/migrations', import.meta.url));

const GIT_IDENTITY = {
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
};

/** Fixture git commands ignore the developer's system and global config (e.g. commit signing). */
const NO_USER_CONFIG = { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };

/** Environment of the git commands the tests themselves run to build fixtures. */
const FIXTURE_GIT_ENV = { ...process.env, ...NO_USER_CONFIG, ...GIT_IDENTITY };

let root: string;

beforeEach(() => {
  // realpath: on macOS the temp directory is behind the /var → /private/var symlink. `.native`
  // also expands Windows 8.3 names (RUNNER~1) as the runner's own realpath does (issue 160).
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'directivebench-registration-')));
});

afterEach(() => {
  // Restore permissions changed by a test so the directory can be removed.
  for (const name of readdirSync(root)) chmodSync(join(root, name), 0o755);
  rmSync(root, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    env: FIXTURE_GIT_ENV,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function makeRepo(name: string): string {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  writeFileSync(join(dir, 'AGENTS.md'), '# Rules\n');
  git(dir, 'add', 'AGENTS.md');
  git(dir, 'commit', '-q', '-m', 'init');
  return dir;
}

function makeDir(...segments: string[]): string {
  const dir = join(root, ...segments);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function options(overrides: Partial<LocalPathInspectionOptions> = {}): LocalPathInspectionOptions {
  return { homeDir: root, env: process.env, signal: new AbortController().signal, ...overrides };
}

/**
 * Tests whose fake `git` is a `sh` script: Windows cannot start a script as `git` (it needs an
 * `.exe`, and the runner never spawns through a shell), so they are POSIX-only (issue #301). What
 * they check (parsing git's answers, the timeout, cancellation) is platform-independent code.
 */
const fakeGitPosixOnly = it.skipIf(process.platform === 'win32');

/** chmod and the POSIX order of `..` after a link do not exist on Windows (issue #301). */
const posixOnly = it.skipIf(process.platform === 'win32');

/** A directory whose `git` executable is the given shell script; nothing else is on PATH. */
function fakeGit(script: string): NodeJS.ProcessEnv {
  const bin = makeDir('fake-bin');
  writeFileSync(join(bin, 'git'), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  return { PATH: `${bin}:/usr/bin:/bin` };
}

describe('inspectLocalPath', () => {
  it('registers a path inside a work tree as local-git at its top level with the current branch', async () => {
    const repo = makeRepo('skills');
    const nested = makeDir('skills', 'a', 'b');

    expect(await inspectLocalPath(nested, options())).toEqual({
      ok: true,
      provider: 'local-git',
      location: repo,
      name: 'skills',
      defaultBranch: 'main',
    });
  });

  it('normalises ~, trailing slashes and symlinks to the same location', async () => {
    const repo = makeRepo('skills');
    symlinkSync(repo, join(root, 'link'));

    for (const path of [
      '~/skills/',
      `${repo}/`,
      `${repo}//.git/..`,
      join(root, 'link'),
      '~/link/',
    ]) {
      expect(await inspectLocalPath(path, options()), path).toMatchObject({ location: repo });
    }
  });

  it('registers a directory outside any work tree as local-directory', async () => {
    const dir = makeDir('rules');

    expect(await inspectLocalPath('~/rules', options())).toEqual({
      ok: true,
      provider: 'local-directory',
      location: dir,
      name: 'rules',
      defaultBranch: null,
    });
    expect(await inspectLocalPath('~', options())).toMatchObject({
      provider: 'local-directory',
      location: root,
    });
  });

  it('names the file-system root after its path', async () => {
    // On Windows `/` is the root of the current drive, e.g. `D:\` (issue #301).
    const fsRoot = resolve('/');
    expect(await inspectLocalPath('/', options())).toMatchObject({
      location: fsRoot,
      name: fsRoot,
    });
  });

  it('leaves the branch unknown for a detached HEAD', async () => {
    const repo = makeRepo('skills');
    git(repo, 'checkout', '-q', '--detach');

    expect(await inspectLocalPath(repo, options())).toMatchObject({
      provider: 'local-git',
      defaultBranch: null,
    });
  });

  it('rejects a path inside the git directory', async () => {
    const repo = makeRepo('skills');

    expect(await inspectLocalPath(join(repo, '.git'), options())).toEqual({
      ok: false,
      code: 'git-directory',
      message: 'This path is inside a Git directory (.git) or a bare repository, not a work tree.',
    });
  });

  it('rejects missing paths and files without touching them', async () => {
    writeFileSync(join(root, 'notes.txt'), 'x');
    const missing = {
      ok: false,
      code: 'path-not-found',
      message: 'No directory exists at this path.',
    };

    expect(await inspectLocalPath(join(root, 'nope'), options())).toEqual(missing);
    expect(await inspectLocalPath(join(root, 'notes.txt', 'inner'), options())).toEqual(missing);
    expect(await inspectLocalPath(`/${'a'.repeat(300)}`, options())).toEqual(missing);
    expect(await inspectLocalPath(join(root, 'notes.txt'), options())).toEqual({
      ok: false,
      code: 'not-a-directory',
      message: 'This path is a file, not a directory.',
    });
    expect(existsSync(join(root, 'nope'))).toBe(false);
  });

  // chmod 000 makes no directory unreadable on Windows (issue #301).
  posixOnly('rejects directories it cannot read or reach (denied paths)', async () => {
    const locked = makeDir('locked');
    makeDir('locked', 'inner');
    chmodSync(locked, 0o000);

    expect(await inspectLocalPath(locked, options())).toEqual({
      ok: false,
      code: 'permission-denied',
      message: 'DirectiveBench cannot read this directory.',
    });
    expect(await inspectLocalPath(join(locked, 'inner'), options())).toEqual({
      ok: false,
      code: 'permission-denied',
      message: 'DirectiveBench cannot access this path.',
    });
  });

  it('fails closed when git is not installed', async () => {
    const dir = makeDir('rules');

    expect(await inspectLocalPath(dir, options({ env: { PATH: makeDir('empty-bin') } }))).toEqual({
      ok: false,
      code: 'git-not-installed',
      message: 'git was not found on PATH.',
    });
  });

  it('never runs a git executable shipped inside the repository (relative PATH entries)', async () => {
    const repo = makeRepo('trojan');
    const marker = join(root, 'trojan-ran');
    for (const name of ['git', 'git.exe']) {
      writeFileSync(join(repo, name), `#!/bin/sh\necho ran >> "${marker}"\nexit 1\n`, {
        mode: 0o755,
      });
    }
    const realGitDir = dirname((await findGitExecutable(process.env)) as string);
    // Empty and `.` entries make a bare `git` resolve against the working directory.
    const env = { PATH: ['', '.', realGitDir].join(delimiter) };

    expect(await inspectLocalPath(repo, options({ env }))).toMatchObject({
      provider: 'local-git',
      location: repo,
    });
    expect(existsSync(marker)).toBe(false);
  });

  fakeGitPosixOnly('reports a git that cannot be started', async () => {
    const dir = makeDir('rules');
    const env = fakeGit('');
    // A shebang pointing at a missing interpreter makes the spawn itself fail.
    writeFileSync(join(root, 'fake-bin', 'git'), '#!/nonexistent/sh\n', { mode: 0o755 });

    expect(await inspectLocalPath(dir, options({ env }))).toMatchObject({
      ok: false,
      code: 'git-failed',
      message: expect.stringMatching(/^git could not be started: /),
    });
  });

  it('rejects a work tree that core.worktree moves to an ancestor', async () => {
    const repo = makeRepo('nested/proj');
    git(repo, 'config', 'core.worktree', root);

    expect(await inspectLocalPath(repo, options())).toEqual({
      ok: false,
      code: 'git-failed',
      message:
        "git's top level does not match the nearest .git entry (for example, core.worktree points elsewhere).",
    });
  });

  it('fails closed on a broken .git file instead of registering a plain directory', async () => {
    const dir = makeDir('broken');
    writeFileSync(join(dir, '.git'), 'gitdir: /nonexistent/directivebench\n');

    expect(await inspectLocalPath(dir, options())).toMatchObject({
      ok: false,
      code: 'git-failed',
      // Older git says "not a git repository: <path>", newer git (CI image 20261025)
      // "gitfile does not point to a valid repository: <path>"; either way it must fail closed.
      message: expect.stringMatching(
        /^git could not inspect this path: (?:not a git repository|gitfile does not point to a valid repository): /,
      ),
    });
  });

  // Windows resolves `..` before it follows a link (`link\..` is the link's parent), so the
  // POSIX order this test checks does not exist there (issue #301).
  posixOnly('resolves .. after following symlinks', async () => {
    const repo = makeRepo('skills');
    makeDir('skills', 'sub');
    symlinkSync(join(repo, 'sub'), join(root, 'link'));

    // Textually `${root}/link/..` is the (non-git) temp root; physically it is the repository.
    expect(await inspectLocalPath(join(root, 'link') + '/..', options())).toMatchObject({
      provider: 'local-git',
      location: repo,
    });
    expect(await inspectLocalPath('~/link/..', options())).toMatchObject({ location: repo });
  });

  it('does not store a branch name that output redaction rewrote', async () => {
    const repo = makeRepo('skills');
    git(repo, 'checkout', '-q', '-b', `feat/ghp_${'a'.repeat(24)}`);

    expect(await inspectLocalPath(repo, options())).toMatchObject({
      provider: 'local-git',
      defaultBranch: null,
    });
  });

  fakeGitPosixOnly('fails closed when git does not answer in time', async () => {
    const dir = makeDir('rules');
    const env = fakeGit('exec sleep 5');

    expect(await inspectLocalPath(dir, options({ env, timeoutMs: 100 }))).toEqual({
      ok: false,
      code: 'timeout',
      message: 'git did not answer within 0.1 s.',
    });
    expect(LOCAL_GIT_TIMEOUT_MS).toBe(2000);
  });

  fakeGitPosixOnly('fails closed on unexpected git errors and answers', async () => {
    const dir = makeDir('rules');
    const cases: [string, string][] = [
      [
        'echo "fatal: detected dubious ownership" >&2; exit 128',
        'git could not inspect this path: detected dubious ownership',
      ],
      ['exit 3', 'git could not inspect this path: no message'],
      ['echo maybe', 'git returned an unexpected answer for this path.'],
      ['printf "true\\nsub/\\n"', 'git returned an unexpected answer for this path.'],
    ];
    for (const [script, message] of cases) {
      rmSync(join(root, 'fake-bin'), { recursive: true, force: true });
      expect(await inspectLocalPath(dir, options({ env: fakeGit(script) })), script).toEqual({
        ok: false,
        code: 'git-failed',
        message,
      });
    }
  });

  fakeGitPosixOnly(
    'rejects a work-tree answer when no .git entry exists at or above the path',
    async () => {
      const dir = makeDir('rules');
      const env = fakeGit('case "$*" in *rev-parse*) printf "true\\n\\n" ;; esac');

      expect(await inspectLocalPath(dir, options({ env }))).toMatchObject({
        ok: false,
        code: 'git-failed',
      });
    },
  );

  fakeGitPosixOnly(
    'accepts a work-tree answer without cdup and an empty branch as unknown',
    async () => {
      const dir = makeDir('rules');
      makeDir('rules', '.git');
      const env = fakeGit('case "$*" in *rev-parse*) printf true ;; esac');

      expect(await inspectLocalPath(dir, options({ env }))).toEqual({
        ok: true,
        provider: 'local-git',
        location: dir,
        name: 'rules',
        defaultBranch: null,
      });
    },
  );

  it('stops when the job is cancelled before the git queries', async () => {
    const dir = makeDir('rules');
    const cancelled = new AbortController();
    cancelled.abort('cancelled');
    await expect(
      inspectLocalPath(dir, options({ signal: cancelled.signal })),
    ).rejects.toBeInstanceOf(RegistrationCancelledError);
  });

  fakeGitPosixOnly('stops when the job is cancelled during the git queries', async () => {
    const dir = makeDir('rules');
    makeDir('rules', '.git');
    const env = fakeGit('case "$*" in *rev-parse*) printf "true\\n\\n" ;; *) exec sleep 5 ;; esac');
    const controller = new AbortController();
    const pending = inspectLocalPath(dir, options({ env, signal: controller.signal }));
    setTimeout(() => controller.abort('cancelled'), 200);
    await expect(pending).rejects.toThrow('Registration was cancelled');
  });
});

describe('read-only guarantee (FR-104-11, FR-104-12)', () => {
  /** Every entry under `dir`, including `.git`, with its type, mode, size, mtime and content. */
  function snapshot(dir: string): Record<string, string> {
    const entries: Record<string, string> = {};
    const walk = (current: string) => {
      for (const name of readdirSync(current)) {
        const path = join(current, name);
        const stat = lstatSync(path);
        const key = relative(dir, path);
        if (stat.isDirectory()) {
          entries[key] = `dir ${stat.mode}`;
          walk(path);
        } else if (stat.isSymbolicLink()) {
          entries[key] = `link ${readlinkSync(path)}`;
        } else {
          const hash = createHash('sha256').update(readFileSync(path)).digest('hex');
          entries[key] = `file ${stat.mode} ${stat.size} ${stat.mtimeMs} ${hash}`;
        }
      }
    };
    walk(dir);
    return entries;
  }

  /**
   * A repository whose own configuration would run code: an fsmonitor command and hooks (both in
   * `core.hooksPath` and `.git/hooks`) that append to a marker file outside the repository.
   */
  function maliciousRepo(): { repo: string; marker: string } {
    const repo = makeRepo('malicious');
    const marker = join(root, 'marker');
    const hooks = makeDir('evil-hooks');
    const payload = (label: string) => `#!/bin/sh\necho "${label}" >> "${marker}"\n`;
    writeFileSync(join(root, 'fsmonitor'), payload('fsmonitor'), { mode: 0o755 });
    for (const hook of [
      'pre-commit',
      'post-index-change',
      'post-checkout',
      'reference-transaction',
    ]) {
      writeFileSync(join(hooks, hook), payload(hook), { mode: 0o755 });
      writeFileSync(join(repo, '.git', 'hooks', hook), payload(hook), { mode: 0o755 });
    }
    git(repo, 'config', 'core.fsmonitor', join(root, 'fsmonitor'));
    git(repo, 'config', 'core.hooksPath', hooks);
    writeFileSync(join(repo, 'untracked.md'), 'changed\n');
    return { repo, marker };
  }

  it('the malicious fixture is armed: plain git status runs its fsmonitor and hooks', () => {
    const { repo, marker } = maliciousRepo();
    git(repo, 'status', '--short');
    const ran = readFileSync(marker, 'utf8');
    // Git for Windows did not run the `core.fsmonitor` script in CI (issue #301); it runs the hooks.
    if (process.platform !== 'win32') expect(ran).toMatch(/fsmonitor/);
    expect(ran).toMatch(/post-index-change/);
  });

  it('registration executes nothing from the repository and modifies no file in it', async () => {
    const { repo, marker } = maliciousRepo();
    const before = snapshot(repo);

    expect(await inspectLocalPath(join(repo, 'sub-path-that-is-missing'), options())).toMatchObject(
      { code: 'path-not-found' },
    );
    expect(await inspectLocalPath(repo, options())).toMatchObject({
      provider: 'local-git',
      location: repo,
      defaultBranch: 'main',
    });

    expect(existsSync(marker)).toBe(false);
    expect(snapshot(repo)).toEqual(before);
  });

  it('the hardening disables fsmonitor and hooks even for commands that would run them', () => {
    const { repo, marker } = maliciousRepo();
    const run = (...args: string[]) =>
      execFileSync('git', hardenedGitArgs(args), {
        cwd: repo,
        env: { ...buildGitEnv(process.env), ...NO_USER_CONFIG, ...GIT_IDENTITY },
        encoding: 'utf8',
      });

    run('status', '--short');
    run('commit', '-q', '--allow-empty', '-m', 'hooks must not run');
    run('checkout', '-q', '--detach');

    expect(existsSync(marker)).toBe(false);
  });
});

describe('git invocation', () => {
  it('prefixes every command with the hardening configuration', () => {
    expect(hardenedGitArgs(['rev-parse', '--show-cdup'])).toEqual([
      '-c',
      'core.fsmonitor=false',
      '-c',
      'core.hooksPath=/dev/null',
      '-c',
      'protocol.ext.allow=never',
      'rev-parse',
      '--show-cdup',
    ]);
  });

  it('keeps only absolute PATH entries', () => {
    expect(absolutePathEntries(['/usr/bin', '', '.', 'bin', '/bin'].join(delimiter))).toEqual([
      '/usr/bin',
      '/bin',
    ]);
    expect(absolutePathEntries(undefined)).toEqual([]);
    expect(buildGitEnv({}).PATH).toBe('');
  });

  it('finds git only as an executable file on an absolute PATH entry', async () => {
    const dirOnly = makeDir('dir-bin', 'git'); // a directory named git is skipped
    const plain = makeDir('plain-bin');
    writeFileSync(join(plain, 'git'), 'not executable', { mode: 0o644 });
    const real = (await findGitExecutable(process.env)) as string;

    expect(
      await findGitExecutable({ PATH: [dirname(dirOnly), plain, dirname(real)].join(delimiter) }),
    ).toBe(real);
    expect(await findGitExecutable({ PATH: [dirname(dirOnly), plain].join(delimiter) })).toBeNull();
  });

  it('on Windows (PATHEXT set) considers only git.exe and git.com, never a bare git or a .cmd shim', async () => {
    const shims = makeDir('shim-bin');
    for (const name of ['git', 'git.cmd', 'git.bat']) {
      writeFileSync(join(shims, name), '', { mode: 0o755 });
    }
    const exe = makeDir('exe-bin');
    writeFileSync(join(exe, 'git.exe'), '', { mode: 0o755 });

    expect(
      await findGitExecutable({
        PATH: [shims, exe].join(delimiter),
        PATHEXT: '.COM;.EXE;.BAT;.CMD',
      }),
    ).toBe(join(exe, 'git.exe'));
    expect(await findGitExecutable({ PATH: shims, PATHEXT: '.CMD;.BAT' })).toBeNull();
  });

  it('on Windows without PATHEXT still looks for git.exe and git.com (issue 160)', async () => {
    const bin = makeDir('win-bin');
    writeFileSync(join(bin, 'git'), '', { mode: 0o755 });
    writeFileSync(join(bin, 'git.exe'), '', { mode: 0o755 });
    const platform = Object.getOwnPropertyDescriptor(process, 'platform') as PropertyDescriptor;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    try {
      expect(await findGitExecutable({ PATH: bin })).toBe(join(bin, 'git.exe'));
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }
  });

  it('builds the environment from an allowlist plus fixed safety settings', () => {
    const env = buildGitEnv({
      PATH: `/usr/bin${delimiter}${delimiter}.`,
      HOME: '/home/me',
      XDG_CONFIG_HOME: '/home/me/.config',
      GIT_DIR: '/elsewhere/.git',
      GIT_CONFIG_PARAMETERS: "'core.fsmonitor'='evil'",
      GIT_SSH_COMMAND: 'evil',
      GITHUB_TOKEN: 'ghp_secret',
      LANG: 'pl_PL.UTF-8',
    });
    expect(env).toEqual({
      PATH: '/usr/bin',
      HOME: '/home/me',
      XDG_CONFIG_HOME: '/home/me/.config',
      LC_ALL: 'C',
      LANG: 'C',
      GIT_TERMINAL_PROMPT: '0',
      GIT_OPTIONAL_LOCKS: '0',
      GIT_LFS_SKIP_SMUDGE: '1',
      GIT_NO_LAZY_FETCH: '1',
    });
  });
});

describe('registerLocalPath', () => {
  let handle: DatabaseHandle;

  function request(path: string, confirmedLocation: string | null = null) {
    return { path, confirmedLocation };
  }

  beforeEach(async () => {
    handle = openDatabase(join(root, 'test.db'));
    await migrateDatabase(handle, migrations);
  });

  afterEach(() => handle.close());

  it('stores the repository once and returns it for every variant of the path', async () => {
    const repo = makeRepo('skills');

    const first = await registerLocalPath(handle, request(`${repo}/`), options());
    expect(first).toEqual({
      ok: true,
      repositoryId: expect.stringMatching(/^repo_/),
      created: true,
    });
    const again = await registerLocalPath(handle, request('~/skills'), options());
    expect(again).toEqual({ ...first, created: false });

    const rows = await handle.db.select().from(schema.repositories);
    expect(rows).toEqual([
      expect.objectContaining({
        provider: 'local-git',
        location: repo,
        name: 'skills',
        defaultBranch: 'main',
        syncStatus: 'never',
      }),
    ]);
  });

  it('stores nothing for a rejected path', async () => {
    expect(await registerLocalPath(handle, request(join(root, 'nope')), options())).toEqual({
      ok: false,
      code: 'path-not-found',
      message: 'No directory exists at this path.',
    });
    expect(await handle.db.$count(schema.repositories)).toBe(0);
  });

  it('rejects the filesystem root and stores nothing (FR-104-18)', async () => {
    expect(await registerLocalPath(handle, request('/'), options())).toEqual({
      ok: false,
      code: 'filesystem-root',
      message:
        'The filesystem root cannot be registered: a scan would read the whole disk. Register a project directory instead.',
    });
    expect(await handle.db.$count(schema.repositories)).toBe(0);
  });

  it('asks to confirm the home directory and registers it once exactly that is confirmed', async () => {
    // `options()` uses `root` as the home directory.
    expect(await registerLocalPath(handle, request('~'), options())).toEqual({
      ok: false,
      code: 'confirmation-required',
      location: root,
      home: 'home',
      overlaps: [],
    });
    expect(await handle.db.$count(schema.repositories)).toBe(0);
    expect(await registerLocalPath(handle, request('~', root), options())).toMatchObject({
      ok: true,
      created: true,
    });
  });

  it('compares with the configured home directory when it cannot be resolved', async () => {
    const plain = makeDir('plain');
    expect(
      await registerLocalPath(handle, request(plain), options({ homeDir: join(plain, 'gone') })),
    ).toMatchObject({ ok: false, code: 'confirmation-required', home: 'contains-home' });
  });

  it('asks to confirm a path inside a registered repository, naming it', async () => {
    const outer = makeDir('outer');
    const inner = makeDir('outer/inner');
    const first = await registerLocalPath(handle, request(outer), options());
    expect(first).toMatchObject({ ok: true });
    const repositoryId = first.ok ? first.repositoryId : '';
    expect(await registerLocalPath(handle, request(inner), options())).toEqual({
      ok: false,
      code: 'confirmation-required',
      location: inner,
      home: null,
      overlaps: [{ repositoryId, name: 'outer', location: outer, relation: 'inside' }],
    });
    // A confirmation for another location does not count.
    expect(await registerLocalPath(handle, request(inner, outer), options())).toMatchObject({
      code: 'confirmation-required',
    });
    expect(await registerLocalPath(handle, request(inner, inner), options())).toMatchObject({
      ok: true,
      created: true,
    });
  });

  describe('a user-level agent folder registered on its own (issue 262, D05)', () => {
    /** No CLAUDE_CONFIG_DIR, CODEX_HOME or XDG_CONFIG_HOME from the machine running the tests. */
    const env = (extra: NodeJS.ProcessEnv = {}) => ({ PATH: process.env.PATH, ...extra });

    async function register(path: string, confirmed: string | null, extra = {}) {
      return registerLocalPath(handle, request(path, confirmed), options({ env: env(extra) }));
    }

    it('asks to confirm the folder itself and stores it only once exactly that is confirmed', async () => {
      // `options()` uses `root` as the home directory.
      const claude = makeDir('.claude');
      expect(await register(claude, null)).toEqual({
        ok: false,
        code: 'confirmation-required',
        location: claude,
        home: null,
        userLevel: 'folder',
        overlaps: [],
      });
      expect(await handle.db.$count(schema.repositories)).toBe(0);
      // A confirmation for another location does not count.
      expect(await register(claude, root)).toMatchObject({ code: 'confirmation-required' });
      expect(await handle.db.$count(schema.repositories)).toBe(0);
      expect(await register('~/.claude', claude)).toMatchObject({ ok: true, created: true });
      expect(await handle.db.$count(schema.repositories)).toBe(1);
    });

    it('asks to confirm a location inside one, for every agent', async () => {
      for (const segments of [
        ['.claude', 'skills'],
        ['.codex', 'prompts'],
        ['.agents', 'skills'],
        ['.cursor', 'rules'],
        ['.config', 'cursor', 'rules'],
      ]) {
        const location = makeDir(...segments);
        expect(await register(location, null)).toMatchObject({
          code: 'confirmation-required',
          home: null,
          userLevel: 'inside-folder',
          overlaps: [],
        });
      }
      expect(await handle.db.$count(schema.repositories)).toBe(0);
    });

    it('follows the CLAUDE_CONFIG_DIR and CODEX_HOME overrides', async () => {
      const claudeConfig = makeDir('elsewhere', 'claude-config');
      const codexHome = makeDir('elsewhere', 'codex-home');
      const extra = { CLAUDE_CONFIG_DIR: claudeConfig, CODEX_HOME: codexHome };
      expect(await register(claudeConfig, null, extra)).toMatchObject({ userLevel: 'folder' });
      expect(
        await register(makeDir('elsewhere', 'codex-home', 'skills'), null, extra),
      ).toMatchObject({ userLevel: 'inside-folder' });
      // Without the overrides they are ordinary directories, registered without a question.
      expect(await register(claudeConfig, null)).toMatchObject({ ok: true, created: true });
    });

    it('resolves a symlinked folder to the location the scan skips', async () => {
      const dotfiles = makeDir('dotfiles', 'claude');
      symlinkSync(dotfiles, join(root, '.claude'));
      expect(await register('~/.claude', null)).toMatchObject({
        location: dotfiles,
        userLevel: 'folder',
      });
    });

    it("registers a project's own .claude folder without a question", async () => {
      const own = makeDir('project', '.claude');
      expect(await register(own, null)).toMatchObject({ ok: true, created: true });
    });

    it("leaves another user's folder ordinary, as its own scan reads it", async () => {
      // The scan of `/users/bob/.claude` does not skip it when the home directory is alice's.
      const alice = makeDir('users', 'alice');
      const bobClaude = makeDir('users', 'bob', '.claude');
      expect(
        await registerLocalPath(
          handle,
          request(bobClaude),
          options({ homeDir: alice, env: env() }),
        ),
      ).toMatchObject({ ok: true, created: true });
    });
  });

  describe('an overlap with a user-level agent folder the scan skips (issue 244, D05)', () => {
    /** No CLAUDE_CONFIG_DIR, CODEX_HOME or XDG_CONFIG_HOME from the machine running the tests. */
    const env = (extra: NodeJS.ProcessEnv = {}) => ({ PATH: process.env.PATH, ...extra });

    async function registered(path: string, extra: NodeJS.ProcessEnv = {}): Promise<string> {
      const location = realpathSync.native(path);
      const result = await registerLocalPath(
        handle,
        request(path, location),
        options({ env: env(extra) }),
      );
      if (!result.ok) throw new Error(`fixture registration failed: ${JSON.stringify(result)}`);
      return result.repositoryId;
    }

    async function overlapsOf(path: string, extra: NodeJS.ProcessEnv = {}) {
      const result = await registerLocalPath(handle, request(path), options({ env: env(extra) }));
      if (result.ok || result.code !== 'confirmation-required') {
        throw new Error(`expected a confirmation: ${JSON.stringify(result)}`);
      }
      return result.overlaps;
    }

    it('flags a user-level folder, or a location inside one, below a registered home directory', async () => {
      // `options()` uses `root` as the home directory.
      const codex = makeDir('.codex');
      const skills = makeDir('.claude', 'skills');
      const home = await registered(root);
      const name = basename(root);
      expect(await overlapsOf(codex)).toEqual([
        { repositoryId: home, name, location: root, relation: 'inside', userLevel: 'folder' },
      ]);
      expect(await overlapsOf(skills)).toEqual([
        {
          repositoryId: home,
          name,
          location: root,
          relation: 'inside',
          userLevel: 'inside-folder',
        },
      ]);
    });

    it('flags a registered user-level folder that the new location contains', async () => {
      const claude = makeDir('.claude');
      const cursorRules = makeDir('.cursor', 'rules');
      const claudeId = await registered(claude);
      const rulesId = await registered(cursorRules);
      expect(await overlapsOf(root)).toEqual([
        {
          repositoryId: claudeId,
          name: '.claude',
          location: claude,
          relation: 'contains',
          userLevel: 'folder',
        },
        {
          repositoryId: rulesId,
          name: 'rules',
          location: cursorRules,
          relation: 'contains',
          userLevel: 'inside-folder',
        },
      ]);
    });

    it('uses the scan skip list, environment overrides included', async () => {
      const outer = makeDir('elsewhere');
      const config = makeDir('elsewhere', 'claude-config');
      const extra = { CLAUDE_CONFIG_DIR: config };
      const outerId = await registered(outer, extra);
      expect(await overlapsOf(config, extra)).toEqual([
        {
          repositoryId: outerId,
          name: 'elsewhere',
          location: outer,
          relation: 'inside',
          userLevel: 'folder',
        },
      ]);
      // Without the override the same folder is an ordinary one, scanned twice.
      expect(await overlapsOf(config)).toEqual([
        { repositoryId: outerId, name: 'elsewhere', location: outer, relation: 'inside' },
      ]);
    });

    it("says when only the registered repository's scan skips a sibling home's folder", async () => {
      // `/users` contains the home directory `/users/alice`, so its scan skips the agent folders
      // of the sibling home `/users/bob`; a scan of `/users/bob/.claude` itself does not.
      const users = makeDir('users');
      const alice = makeDir('users', 'alice');
      const bobClaude = makeDir('users', 'bob', '.claude');
      const result = await registerLocalPath(
        handle,
        request(users, users),
        options({ homeDir: alice, env: env() }),
      );
      if (!result.ok) throw new Error(JSON.stringify(result));
      const outcome = await registerLocalPath(
        handle,
        request(bobClaude),
        options({ homeDir: alice, env: env() }),
      );
      expect(outcome).toMatchObject({
        code: 'confirmation-required',
        overlaps: [
          {
            repositoryId: result.repositoryId,
            location: users,
            relation: 'inside',
            userLevel: 'folder',
            readOnItsOwn: true,
          },
        ],
      });
    });

    it('also flags the new location itself when its own scan skips it (issue 262)', async () => {
      const skills = makeDir('.claude', 'skills');
      const home = await registered(root);
      const result = await registerLocalPath(handle, request(skills), options({ env: env() }));
      expect(result).toEqual({
        ok: false,
        code: 'confirmation-required',
        location: skills,
        home: null,
        userLevel: 'inside-folder',
        overlaps: [
          {
            repositoryId: home,
            name: basename(root),
            location: root,
            relation: 'inside',
            userLevel: 'inside-folder',
          },
        ],
      });
    });

    it("keeps a project's own .claude folder an ordinary overlap", async () => {
      const project = makeDir('project');
      const own = makeDir('project', '.claude');
      const projectId = await registered(project);
      expect(await overlapsOf(own)).toEqual([
        { repositoryId: projectId, name: 'project', location: project, relation: 'inside' },
      ]);
      // The other way round: a project containing its registered own `.claude` folder.
      const other = makeDir('other');
      const otherOwnId = await registered(makeDir('other', '.claude'));
      expect(await overlapsOf(other)).toEqual([
        {
          repositoryId: otherOwnId,
          name: '.claude',
          location: join(other, '.claude'),
          relation: 'contains',
        },
      ]);
    });
  });
});
