import * as fs from 'node:fs';
import { createServer, type AddressInfo, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, join, parse } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CLAUDE_AUTH_STATUS_ARGS,
  CLAUDE_EXECUTABLE,
  type ClaudeReadinessCode,
} from '@directivebench/agent-adapters';
import { createId } from '@directivebench/core';
import { openDatabase, registerHostedRepository } from '@directivebench/database';
import { agentReadinessHint, doctorCommand } from '../src/commands';
import type * as RuntimeModule from '../src/runtime';
import { ExitCode, checkSqlite, resolveAssets, type Assets } from '../src/runtime';
import { initialize } from '../src/setup';
import { fakeNodeVersion } from './support/node-version';

// existsSync/accessSync pass through to the real implementation unless a test overrides them, to
// simulate conditions a test process cannot create (a missing filesystem root, an unwritable
// directory regardless of the user running the tests).
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof fs>();
  return { ...actual, existsSync: vi.fn(actual.existsSync), accessSync: vi.fn(actual.accessSync) };
});
vi.mock('../src/runtime', async (importOriginal) => {
  const actual = await importOriginal<typeof RuntimeModule>();
  return {
    ...actual,
    resolveAssets: vi.fn(actual.resolveAssets),
    checkSqlite: vi.fn(actual.checkSqlite),
  };
});

const actualFs = await vi.importActual<typeof fs>('node:fs');
const actualRuntime = await vi.importActual<typeof RuntimeModule>('../src/runtime');
const sourceAssets = actualRuntime.resolveAssets;
const migrationCount = actualFs
  .readdirSync(sourceAssets().migrationsDir)
  .filter((f) => f.endsWith('.sql')).length;

interface Check {
  name: string;
  status: 'ok' | 'warn' | 'fail';
  detail: string;
  hint?: string;
}

// The fake `git` and `claude` are POSIX shell scripts. Windows starts neither them nor a `.cmd`
// without a shell (Node refuses `.cmd`/`.bat` there since CVE-2024-27980), so the tests that run
// a fake are POSIX-only, as in `@directivebench/agent-adapters` (issue 302). Linux and macOS cover
// them; on Windows the checks that need no fake still run (issue 303).
const withFakeExecutables = it.skipIf(process.platform === 'win32');

const tempDirs: string[] = [];
const servers: Server[] = [];
let restoreNode: (() => void) | undefined;

function tempDir(): string {
  const dir = actualFs.mkdtempSync(join(tmpdir(), 'db-cli-doctor-'));
  tempDirs.push(dir);
  return dir;
}

/** A fake `claude`: `--version` prints `version`, `auth status` runs `auth`. */
function fakeClaudeScript(version: string, auth: string): string {
  return `#!/bin/sh\nif [ "$1" = --setting-sources ]; then shift 2; fi\ncase "$1" in\n  --version) echo "${version}" ;;\n  auth) ${auth} ;;\nesac\n`;
}

/** A fake `git` whose `version` prints `output` and exits with `exitCode`. */
function writeFakeGit(bin: string, output: string, exitCode = 0): void {
  actualFs.writeFileSync(
    join(bin, 'git'),
    `#!/bin/sh\nif [ "$1" = version ]; then echo "${output}"; exit ${exitCode}; fi\nexit 1\n`,
    { mode: 0o755 },
  );
}

/** A PATH containing git 2.44.0, a logged-in `claude`, a broken `codex` and no `cursor-agent`. */
function fakeAgentPath(): string {
  const bin = tempDir();
  writeFakeGit(bin, 'git version 2.44.0');
  actualFs.writeFileSync(
    join(bin, 'claude'),
    fakeClaudeScript('2.1.302 (Claude Code)', `echo '{"loggedIn":true,"authMethod":"claude.ai"}'`),
    { mode: 0o755 },
  );
  actualFs.writeFileSync(join(bin, 'codex'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  return bin;
}

async function listen(): Promise<number> {
  const server = createServer();
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as AddressInfo).port;
}

async function freePort(): Promise<number> {
  const port = await listen();
  await new Promise((resolve) => servers.pop()?.close(resolve));
  return port;
}

function packagedAssets(): Assets {
  const dir = tempDir();
  return {
    mode: 'packaged',
    webDir: join(dir, 'web'),
    migrationsDir: sourceAssets().migrationsDir,
    examplesDir: join(dir, 'examples'),
    nextBin: join(dir, 'next'),
  };
}

async function initialisedDataDir(): Promise<string> {
  const root = join(tempDir(), 'data');
  (await initialize(root, sourceAssets().migrationsDir)).handle.close();
  return root;
}

async function runDoctor(dataDir: string, json = true) {
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  const code = await doctorCommand({ dataDir, json });
  const lines = log.mock.calls.map((call) => String(call[0]));
  log.mockRestore();
  if (!json) return { code, checks: [] as Check[], lines };
  const output = JSON.parse(lines.at(-1) ?? '') as { checks: Check[] };
  return { code, checks: output.checks, lines };
}

const SUBSCRIPTION_LOGIN_HINT =
  'Run `claude --setting-sources project,local auth status --json` in an empty directory (the probe doctor runs): if it shows no Claude subscription login, run `claude` and `/login`; otherwise fix the cause named in the warning (for example a `claude` that fails, hangs or cannot be started) and run `directivebench doctor` again. Or set ANTHROPIC_API_KEY to use API key mode.';
const API_KEY_HINT =
  'Set ANTHROPIC_API_KEY to your full API key (at least 8 characters, on one line) in the environment that runs DirectiveBench to use API key mode, or run `claude` and `/login` to use subscription mode.';
const VERSION_HINT =
  'Check `claude --version`: if it shows a version older than 2.1.259, update Claude Code; otherwise fix the cause named in the warning (for example a `claude` that fails or cannot be started). Then run `directivebench doctor` again.';
const GENERIC_HINT = 'Fix the problem described above, then run `directivebench doctor` again.';

const find = (checks: Check[], name: string) => checks.find((c) => c.name === name);

beforeEach(() => {
  vi.stubEnv('PATH', fakeAgentPath());
  vi.stubEnv('ANTHROPIC_API_KEY', '');
  vi.stubEnv('DIRECTIVEBENCH_HOST', '127.0.0.1');
  vi.stubEnv('GIT_SSL_CAINFO', undefined);
});

afterEach(async () => {
  restoreNode?.();
  restoreNode = undefined;
  vi.unstubAllEnvs();
  vi.mocked(fs.existsSync).mockImplementation(actualFs.existsSync);
  vi.mocked(fs.accessSync).mockImplementation(actualFs.accessSync);
  vi.mocked(resolveAssets).mockImplementation(sourceAssets);
  vi.mocked(checkSqlite).mockReset().mockImplementation(actualRuntime.checkSqlite);
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(r))));
  for (const dir of tempDirs.splice(0)) actualFs.rmSync(dir, { recursive: true, force: true });
});

describe('doctor', () => {
  withFakeExecutables('reports a healthy installation in text form', async () => {
    const dataDir = await initialisedDataDir();
    vi.stubEnv('DIRECTIVEBENCH_PORT', String(await freePort()));
    vi.mocked(resolveAssets).mockReturnValue(packagedAssets());

    const { code, lines } = await runDoctor(dataDir, false);

    expect(code).toBe(ExitCode.Ok);
    expect(lines.filter((line) => !line.startsWith('ok  '))).toEqual([]);
    expect(lines).toContain(`ok    data-dir           ${dataDir}`);
    expect(lines).toContain(`ok    config             ${join(dataDir, 'config.json')}`);
    expect(lines).toContain(
      `ok    database           ${migrationCount}/${migrationCount} migrations applied`,
    );
    expect(lines.find((l) => l.includes(' port '))).toMatch(/127\.0\.0\.1:\d+ is free$/);
    expect(lines).toContain(
      'ok    agent:claude-code  Claude Code found (2.1.302 (Claude Code)); runs benchmarks with `directivebench benchmark run`',
    );
    expect(lines).toContain('ok    agent:claude-code:subscription ready: Logged in (claude.ai).');
    expect(lines).toContain(
      "ok    agent:claude-code:api-key not ready (auth-missing): ANTHROPIC_API_KEY is not set (or empty) in this process's environment.",
    );
    expect(lines).toContain(
      'ok    agent:codex        OpenAI Codex CLI found (version unknown); benchmark execution not implemented yet',
    );
    expect(lines).toContain(
      'ok    agent:cursor       Cursor Agent CLI not found on PATH (optional)',
    );
    const bin = (process.env.PATH ?? '').split(delimiter)[0] ?? '';
    expect(lines).toContain(
      `ok    git                git version 2.44.0 (${join(bin, 'git')}); hosted repositories: yes`,
    );
    expect(lines).toContain(
      "ok    git:ca-bundle      GIT_SSL_CAINFO not set (git's default CA bundle)",
    );
  });

  describe('hosted-cache (issue 59 J8)', () => {
    const ORPHAN_HINT =
      'DirectiveBench deletes them within a minute while it runs, or at its next start. If this warning stays, check runner.log for cache-delete-failed.';
    const UNKNOWN_HINT = 'Remove them yourself if you do not need them.';

    async function registeredIds(dataDir: string, count: number): Promise<string[]> {
      const handle = openDatabase(join(dataDir, 'directivebench.db'));
      const ids: string[] = [];
      for (let i = 0; i < count; i += 1) {
        const { repository } = await registerHostedRepository(handle.db, {
          provider: 'github',
          name: `rules-${i}`,
          location: `https://github.com/acme/rules-${i}`,
          defaultBranch: 'main',
          selectedBranch: null,
        });
        ids.push(repository.id);
      }
      handle.close();
      return ids;
    }

    function plant(dataDir: string, ...names: string[]): void {
      for (const name of names) {
        actualFs.mkdirSync(join(dataDir, 'cache', 'repos', name, 'objects'), { recursive: true });
      }
    }

    /** Every path below `cache`, so a test can prove that doctor deleted nothing. */
    function cacheTree(dataDir: string): string[] {
      return (actualFs.readdirSync(join(dataDir, 'cache'), { recursive: true }) as string[]).sort();
    }

    async function hostedCache(dataDir: string): Promise<Check | undefined> {
      const { code, checks } = await runDoctor(dataDir);
      expect(code).toBe(ExitCode.Ok);
      return find(checks, 'hosted-cache');
    }

    it('is not checked without a database, and reports no cache', async () => {
      expect(await hostedCache(tempDir())).toEqual({
        name: 'hosted-cache',
        status: 'ok',
        detail: 'not checked: no database yet',
      });
      const dataDir = await initialisedDataDir();
      expect(await hostedCache(dataDir)).toEqual({
        name: 'hosted-cache',
        status: 'ok',
        detail: 'no GitHub downloads cached',
      });
      actualFs.mkdirSync(join(dataDir, 'cache', 'repos'), { recursive: true });
      expect(await hostedCache(dataDir)).toMatchObject({
        status: 'ok',
        detail: 'no GitHub downloads cached',
      });
    });

    it('counts the caches of registered repositories', async () => {
      const dataDir = await initialisedDataDir();
      const [one, two] = await registeredIds(dataDir, 2);
      plant(dataDir, `${one}.git`);
      expect(await hostedCache(dataDir)).toMatchObject({
        status: 'ok',
        detail: '1 GitHub download cached',
      });
      plant(dataDir, `${two}.git`);
      expect(await hostedCache(dataDir)).toMatchObject({
        status: 'ok',
        detail: '2 GitHub downloads cached',
      });
    });

    it('warns about caches of removed repositories and deletes nothing', async () => {
      const dataDir = await initialisedDataDir();
      const [live] = await registeredIds(dataDir, 1);
      const orphan = createId('repo');
      plant(dataDir, `${live}.git`, `${orphan}.git`);
      const before = cacheTree(dataDir);
      expect(await hostedCache(dataDir)).toEqual({
        name: 'hosted-cache',
        status: 'warn',
        detail: '1 cached download belongs to a removed repository',
        hint: ORPHAN_HINT,
      });
      expect(cacheTree(dataDir)).toEqual(before);
      plant(dataDir, `${createId('repo')}.git`);
      expect(await hostedCache(dataDir)).toMatchObject({
        detail: '2 cached downloads belong to removed repositories',
      });
      expect(actualFs.existsSync(join(dataDir, 'cache', 'repos', `${orphan}.git`))).toBe(true);
    });

    it('names entries DirectiveBench did not create, a symlink included, up to five', async () => {
      const dataDir = await initialisedDataDir();
      const repos = join(dataDir, 'cache', 'repos');
      plant(dataDir, 'notes');
      expect(await hostedCache(dataDir)).toEqual({
        name: 'hosted-cache',
        status: 'warn',
        detail: `1 entry in ${repos} was not created by DirectiveBench and is never deleted automatically: "notes"`,
        hint: UNKNOWN_HINT,
      });
      const linked = `${createId('repo')}.git`;
      // NTFS refuses `"` and line breaks in file names; Windows checks the quoting with `'`.
      const odd = process.platform === 'win32' ? "a 'quoted' name" : 'a "quoted"\nname';
      actualFs.symlinkSync(tempDir(), join(repos, linked));
      actualFs.writeFileSync(join(repos, odd), '');
      plant(dataDir, 'b', 'c', 'd', `${createId('repo')}.git`);
      const unknown = [odd, 'b', 'c', 'd', linked, 'notes'].sort();
      expect(await hostedCache(dataDir)).toEqual({
        name: 'hosted-cache',
        status: 'warn',
        detail: `1 cached download belongs to a removed repository; 6 entries in ${repos} were not created by DirectiveBench and are never deleted automatically: ${unknown
          .slice(0, 5)
          .map((name) => JSON.stringify(name))
          .join(', ')}, and 1 more`,
        hint: `${ORPHAN_HINT} ${UNKNOWN_HINT}`,
      });
      expect(actualFs.lstatSync(join(repos, linked)).isSymbolicLink()).toBe(true);
    });

    it('warns with the error code when the cache or the database cannot be read', async () => {
      const dataDir = await initialisedDataDir();
      actualFs.mkdirSync(join(dataDir, 'cache'), { recursive: true });
      actualFs.writeFileSync(join(dataDir, 'cache', 'repos'), 'a file');
      expect(await hostedCache(dataDir)).toEqual({
        name: 'hosted-cache',
        status: 'warn',
        detail: `${join(dataDir, 'cache', 'repos')} cannot be read (ENOTDIR)`,
        hint: 'Check that the data directory and its cache folder are readable and are directories, then run `directivebench doctor` again.',
      });

      const unmigrated = tempDir();
      actualFs.writeFileSync(join(unmigrated, 'directivebench.db'), '');
      plant(unmigrated, `${createId('repo')}.git`);
      expect(await hostedCache(unmigrated)).toEqual({
        name: 'hosted-cache',
        status: 'warn',
        detail: 'not checked: the database cannot be read (ERR_SQLITE_ERROR)',
        hint: 'Fix the database check above, then run `directivebench doctor` again.',
      });
    });

    it('prints the check in text form', async () => {
      const dataDir = await initialisedDataDir();
      plant(dataDir, `${createId('repo')}.git`);
      const { lines } = await runDoctor(dataDir, false);
      expect(lines).toContain(
        'warn  hosted-cache       1 cached download belongs to a removed repository',
      );
      expect(lines).toContain(`      → ${ORPHAN_HINT}`);
    });
  });

  describe('git for hosted repositories (issue 60)', () => {
    async function gitCheck(output: string, exitCode = 0): Promise<{ check?: Check; git: string }> {
      const bin = tempDir();
      writeFakeGit(bin, output, exitCode);
      vi.stubEnv('PATH', bin);
      const { code, checks } = await runDoctor(await initialisedDataDir());
      expect(code).toBe(ExitCode.Ok);
      return { check: find(checks, 'git'), git: join(bin, 'git') };
    }

    withFakeExecutables.each([
      'git version 2.44.0',
      'git version 2.53.0 (Apple Git-154)',
      'git version 2.45.1.windows.1',
      'git version 3.0.0',
    ])('accepts %s', async (output) => {
      const { check, git } = await gitCheck(output);
      expect(check).toEqual({
        name: 'git',
        status: 'ok',
        detail: `${output} (${git}); hosted repositories: yes`,
      });
    });

    withFakeExecutables.each(['git version 2.43.7', 'git version 1.99.0'])(
      'warns about %s',
      async (output) => {
        const { check, git } = await gitCheck(output);
        expect(check).toEqual({
          name: 'git',
          status: 'warn',
          detail: `${output} (${git}); hosted repositories: no (git 2.44 or newer required)`,
          hint: 'Update git to 2.44 or newer to register GitHub repositories; local repositories are not affected.',
        });
      },
    );

    withFakeExecutables('warns when the version cannot be read or parsed', async () => {
      const failed = await gitCheck('git version 2.53.0', 1);
      expect(failed.check).toMatchObject({
        status: 'warn',
        detail: `version unknown (${failed.git}); hosted repositories: no (git 2.44 or newer required)`,
      });
      const odd = await gitCheck('something else 2.53.0');
      expect(odd.check).toMatchObject({
        status: 'warn',
        detail: `something else 2.53.0 (${odd.git}); hosted repositories: no (git 2.44 or newer required)`,
      });
    });

    it('warns when git is not on PATH', async () => {
      vi.stubEnv('PATH', tempDir());
      const { code, checks } = await runDoctor(await initialisedDataDir());
      expect(code).toBe(ExitCode.Ok);
      expect(find(checks, 'git')).toEqual({
        name: 'git',
        status: 'warn',
        detail: 'git not found on PATH; hosted repositories: no',
        hint: 'Install git 2.44 or newer to register repositories.',
      });
    });

    it('reports a readable CA bundle without printing its path or contents', async () => {
      const bundle = join(tempDir(), 'planted-ca-bundle.pem');
      actualFs.writeFileSync(bundle, 'PLANTED-CA-CONTENTS');
      vi.stubEnv('GIT_SSL_CAINFO', bundle);
      const { code, checks, lines } = await runDoctor(await initialisedDataDir());
      expect(code).toBe(ExitCode.Ok);
      expect(find(checks, 'git:ca-bundle')).toEqual({
        name: 'git:ca-bundle',
        status: 'ok',
        detail: 'GIT_SSL_CAINFO is set and resolves to a readable regular file',
      });
      expect(lines.join('\n')).not.toMatch(/planted-ca-bundle|PLANTED-CA-CONTENTS/);
    });

    it.each([
      ['a relative path', () => 'ca.pem', 'not an absolute path'],
      ['a directory', () => tempDir(), 'not a regular file'],
      ['a missing file', () => join(tempDir(), 'missing.pem'), 'ENOENT'],
    ])('warns when GIT_SSL_CAINFO is %s, naming only the variable', async (_, value, reason) => {
      const path = value();
      vi.stubEnv('GIT_SSL_CAINFO', path);
      const { code, lines } = await runDoctor(await initialisedDataDir(), false);
      expect(code).toBe(ExitCode.Ok);
      const index = lines.findIndex((l) => l.startsWith('warn  git:ca-bundle'));
      expect(lines[index]).toBe(
        `warn  git:ca-bundle      hosted repositories: no. GIT_SSL_CAINFO must be the absolute path of a readable CA bundle file (${reason}). Fix or unset it to reach GitHub repositories.`,
      );
      expect(lines[index + 1]).toBe(
        "      → Every hosted git step is refused while GIT_SSL_CAINFO is invalid; unset it to use git's default CA bundle.",
      );
      expect(lines.join('\n')).not.toContain(path);
    });
  });

  withFakeExecutables('warns when Claude Code is installed but no auth mode is ready', async () => {
    const bin = tempDir();
    actualFs.writeFileSync(
      join(bin, 'claude'),
      fakeClaudeScript('2.1.302 (Claude Code)', `echo '{"loggedIn":false}'; exit 1`),
      { mode: 0o755 },
    );
    vi.stubEnv('PATH', bin);
    const { checks } = await runDoctor(await initialisedDataDir());
    expect(checks.filter((c) => c.name.startsWith('agent:claude-code'))).toEqual([
      {
        name: 'agent:claude-code',
        status: 'ok',
        detail:
          'Claude Code found (2.1.302 (Claude Code)); runs benchmarks with `directivebench benchmark run`',
      },
      {
        name: 'agent:claude-code:subscription',
        status: 'warn',
        detail:
          'not ready (auth-missing): Not logged in: run `claude` and `/login`, or use API key mode.',
        hint: SUBSCRIPTION_LOGIN_HINT,
      },
      {
        name: 'agent:claude-code:api-key',
        status: 'warn',
        detail:
          "not ready (auth-missing): ANTHROPIC_API_KEY is not set (or empty) in this process's environment.",
        hint: API_KEY_HINT,
      },
    ]);
  });

  // Issue 204: every readiness warning names the next step (SPEC-009 §4), in both output forms.
  withFakeExecutables(
    'prints a remediation hint under each readiness warning in text form',
    async () => {
      const bin = tempDir();
      actualFs.writeFileSync(
        join(bin, 'claude'),
        fakeClaudeScript('2.1.302 (Claude Code)', `echo '{"loggedIn":false}'; exit 1`),
        { mode: 0o755 },
      );
      vi.stubEnv('PATH', bin);
      const { lines } = await runDoctor(await initialisedDataDir(), false);
      const subscription = lines.findIndex((l) =>
        l.startsWith('warn  agent:claude-code:subscription'),
      );
      expect(lines[subscription + 1]).toBe(`      → ${SUBSCRIPTION_LOGIN_HINT}`);
      const apiKey = lines.findIndex((l) => l.startsWith('warn  agent:claude-code:api-key'));
      expect(lines[apiKey + 1]).toBe(`      → ${API_KEY_HINT}`);
    },
  );

  withFakeExecutables.each([
    {
      code: 'auth-expired',
      version: '2.1.302 (Claude Code)',
      auth: `echo 'Login expired · Please run /login'; exit 1`,
      hint: 'Run `claude` and `/login` to renew the expired login, or set ANTHROPIC_API_KEY to use API key mode.',
    },
    {
      code: 'auth-mismatch',
      version: '2.1.302 (Claude Code)',
      auth: `echo '{"loggedIn":true,"authMethod":"api_key_helper"}'`,
      hint: 'Run `claude` and `/login` with a Claude subscription account (not an API key or key helper), or set ANTHROPIC_API_KEY to use API key mode.',
    },
    {
      code: 'version-unsupported',
      version: 'not a version',
      auth: 'exit 1',
      hint: VERSION_HINT,
    },
  ])(
    'gives the subscription check a $code hint when no mode is ready',
    async ({ code, version, auth, hint }) => {
      const bin = tempDir();
      actualFs.writeFileSync(join(bin, 'claude'), fakeClaudeScript(version, auth), {
        mode: 0o755,
      });
      vi.stubEnv('PATH', bin);
      const { checks } = await runDoctor(await initialisedDataDir());
      expect(find(checks, 'agent:claude-code:subscription')).toMatchObject({
        status: 'warn',
        detail: expect.stringContaining(`not ready (${code})`),
        hint,
      });
      const warnings = checks.filter((c) => c.status !== 'ok');
      expect(warnings.every((c) => c.hint)).toBe(true);
    },
  );

  withFakeExecutables(
    'gives a failing version command the version hint, not only an update',
    async () => {
      const bin = tempDir();
      actualFs.writeFileSync(
        join(bin, 'claude'),
        '#!/bin/sh\nif [ "$1" = --version ]; then exit 1; fi\nexit 1\n',
        { mode: 0o755 },
      );
      vi.stubEnv('PATH', bin);
      const { checks } = await runDoctor(await initialisedDataDir());
      for (const mode of ['subscription', 'api-key']) {
        expect(find(checks, `agent:claude-code:${mode}`)).toMatchObject({
          status: 'warn',
          detail:
            'not ready (version-unsupported): Could not read the Claude Code version from `claude --version`.',
          hint: VERSION_HINT,
        });
      }
    },
  );

  // `auth-missing` also stands for a probe that gave no readable status and for a key that is set
  // but unusable; the hint must fit those details too and never echo the key.
  withFakeExecutables(
    'gives a failing probe and an unusable API key a hint that fits them',
    async () => {
      const plantedKey = 'sk-ant-planted-multiline-key-0123456789\nsecond-line';
      vi.stubEnv('ANTHROPIC_API_KEY', plantedKey);
      const bin = tempDir();
      actualFs.writeFileSync(
        join(bin, 'claude'),
        // Logged in, but the probe itself fails: the hint must not only point at `/login`.
        fakeClaudeScript(
          '2.1.302 (Claude Code)',
          `echo '{"loggedIn":true,"authMethod":"claude.ai"}'; exit 3`,
        ),
        { mode: 0o755 },
      );
      vi.stubEnv('PATH', bin);
      const { checks, lines } = await runDoctor(await initialisedDataDir());
      expect(find(checks, 'agent:claude-code:subscription')).toMatchObject({
        status: 'warn',
        detail:
          'not ready (auth-missing): Login not confirmed: `claude auth status` gave no readable status (exit 3).',
        hint: SUBSCRIPTION_LOGIN_HINT,
      });
      expect(find(checks, 'agent:claude-code:api-key')).toMatchObject({
        status: 'warn',
        detail:
          'not ready (auth-missing): API Key Mode needs an ANTHROPIC_API_KEY of at least 8 characters on one line.',
        hint: API_KEY_HINT,
      });
      const output = lines.join('\n');
      expect(output).not.toContain('sk-ant-planted-multiline-key');
      expect(output).not.toContain('second-line');
    },
  );

  describe('agentReadinessHint (issue 204)', () => {
    // A Record over the union fails to type-check when SPEC-203 §9 gains a code without a hint row.
    const codes = Object.keys({
      'binary-not-found': true,
      'version-unsupported': true,
      'auth-missing': true,
      'auth-expired': true,
      'auth-mismatch': true,
    } satisfies Record<ClaudeReadinessCode, true>) as ClaudeReadinessCode[];

    it.each(codes.flatMap((code) => ['subscription', 'api-key'].map((mode) => ({ code, mode }))))(
      'has a hint for $code in $mode mode that names no secret',
      ({ code, mode }) => {
        vi.stubEnv('ANTHROPIC_API_KEY', 'sk-ant-planted-hint-key-0123456789');
        const hint = agentReadinessHint('claude-code', { mode, ready: false, code, detail: '' });
        expect(hint).not.toBe(GENERIC_HINT);
        expect(hint.length).toBeGreaterThan(0);
        expect(hint).not.toContain('sk-ant-planted-hint-key-0123456789');
      },
    );

    it('names the exact login probe readiness runs, so the user sees what doctor saw', () => {
      const hint = agentReadinessHint('claude-code', {
        mode: 'subscription',
        ready: false,
        code: 'auth-missing',
        detail: '',
      });
      expect(hint).toContain(`\`${[CLAUDE_EXECUTABLE, ...CLAUDE_AUTH_STATUS_ARGS].join(' ')}\``);
    });

    it('names installing Claude Code when the binary is missing', () => {
      expect(
        agentReadinessHint('claude-code', {
          mode: 'subscription',
          ready: false,
          code: 'binary-not-found',
          detail: '',
        }),
      ).toBe('Install Claude Code and make sure `claude` is on PATH.');
    });

    it('falls back to a generic hint for another agent or an unknown code', () => {
      const readiness = { mode: 'subscription', ready: false, code: 'auth-missing', detail: '' };
      expect(agentReadinessHint('codex', readiness)).toBe(GENERIC_HINT);
      expect(agentReadinessHint('claude-code', { ...readiness, code: 'something-new' })).toBe(
        GENERIC_HINT,
      );
      expect(agentReadinessHint('claude-code', { ...readiness, code: null })).toBe(GENERIC_HINT);
    });
  });

  withFakeExecutables(
    'reports an unsupported version for every mode and never prints the API key',
    async () => {
      vi.stubEnv('ANTHROPIC_API_KEY', 'sk-ant-planted-doctor-key');
      const bin = tempDir();
      actualFs.writeFileSync(
        join(bin, 'claude'),
        fakeClaudeScript('2.1.0 (Claude Code)', 'exit 1'),
        {
          mode: 0o755,
        },
      );
      vi.stubEnv('PATH', bin);
      const { checks, lines } = await runDoctor(await initialisedDataDir());
      expect(find(checks, 'agent:claude-code:api-key')).toEqual({
        name: 'agent:claude-code:api-key',
        status: 'warn',
        detail:
          'not ready (version-unsupported): Claude Code 2.1.0 is older than the minimum 2.1.259; update it.',
        hint: VERSION_HINT,
      });
      expect(lines.join('\n')).not.toContain('sk-ant-planted-doctor-key');
    },
  );

  it('prints no readiness lines for an agent that is not installed', async () => {
    vi.stubEnv('PATH', tempDir());
    const { checks } = await runDoctor(await initialisedDataDir());
    expect(checks.filter((c) => c.name.startsWith('agent:')).map((c) => c.name)).toEqual([
      'agent:claude-code',
      'agent:codex',
      'agent:cursor',
    ]);
  });

  it('prints hints under failing checks in text form', async () => {
    restoreNode = fakeNodeVersion('20.0.0');
    const { code, lines } = await runDoctor(join(tempDir(), 'new'), false);
    expect(code).toBe(ExitCode.CheckFailed);
    const index = lines.findIndex((l) => l.startsWith('fail  node'));
    expect(lines[index]).toBe('fail  node               Node.js 20.0.0 (requires >= 22.16.0)');
    expect(lines[index + 1]).toBe(
      '      → Install Node.js 22.16 or newer (Node 24 LTS recommended).',
    );
  });

  it('fails on an unsupported runtime, missing SQLite and an invalid config', async () => {
    restoreNode = fakeNodeVersion('22.15.0');
    vi.mocked(checkSqlite).mockResolvedValue({ ok: false, message: 'node:sqlite unavailable: x' });
    const dataDir = tempDir();
    actualFs.writeFileSync(join(dataDir, 'config.json'), '{"server":{"port":"x"}}');

    const { code, checks } = await runDoctor(dataDir);

    expect(code).toBe(ExitCode.CheckFailed);
    expect(find(checks, 'node')).toMatchObject({ status: 'fail', hint: expect.any(String) });
    expect(find(checks, 'sqlite')).toEqual({
      name: 'sqlite',
      status: 'fail',
      detail: 'node:sqlite unavailable: x',
      hint: 'Use an official Node.js build >= 22.16; node:sqlite is built in.',
    });
    expect(find(checks, 'config')).toMatchObject({
      status: 'fail',
      detail: expect.stringContaining('is invalid'),
      hint: `Fix or delete ${join(dataDir, 'config.json')}; defaults are used when it is absent.`,
    });
    // Without a valid config the port cannot be determined, so it is not checked.
    expect(find(checks, 'port')).toBeUndefined();
  });

  it('warns about a source checkout without a web build and a missing database', async () => {
    const dataDir = tempDir();
    const webDir = tempDir();
    vi.mocked(resolveAssets).mockReturnValue({ ...packagedAssets(), mode: 'source', webDir });
    vi.stubEnv('DIRECTIVEBENCH_PORT', String(await freePort()));

    const { code, checks } = await runDoctor(dataDir);

    expect(code).toBe(ExitCode.Ok);
    expect(find(checks, 'config')).toMatchObject({
      status: 'ok',
      detail: 'defaults (no config.json yet)',
    });
    expect(find(checks, 'web-build')).toMatchObject({
      status: 'warn',
      detail: `source: ${webDir}`,
      hint: expect.stringContaining('pnpm build'),
    });
    expect(find(checks, 'database')).toMatchObject({ status: 'warn', detail: 'not created yet' });
  });

  it('accepts a source checkout whose web app has been built', async () => {
    const webDir = tempDir();
    actualFs.mkdirSync(join(webDir, '.next'));
    actualFs.writeFileSync(join(webDir, '.next', 'BUILD_ID'), 'id');
    vi.mocked(resolveAssets).mockReturnValue({ ...packagedAssets(), mode: 'source', webDir });

    const { checks } = await runDoctor(tempDir());

    expect(find(checks, 'web-build')).toMatchObject({ status: 'ok', detail: `source: ${webDir}` });
  });

  it('warns about pending migrations, including a database that was never migrated', async () => {
    const dataDir = tempDir();
    actualFs.writeFileSync(join(dataDir, 'directivebench.db'), '');

    const { checks } = await runDoctor(dataDir);

    expect(find(checks, 'database')).toMatchObject({
      status: 'warn',
      detail: `0/${migrationCount} migrations applied`,
      hint: 'Run `directivebench init` to apply pending migrations.',
    });
  });

  it('reports a broken installation when the bundled assets cannot be located', async () => {
    vi.mocked(resolveAssets).mockImplementation(() => {
      throw new Error('Cannot locate the bundled web application');
    });

    const { code, checks } = await runDoctor(tempDir());

    expect(code).toBe(ExitCode.CheckFailed);
    expect(find(checks, 'installation')).toEqual({
      name: 'installation',
      status: 'fail',
      detail: 'Cannot locate the bundled web application',
      hint: 'Reinstall DirectiveBench (`npx directivebench@latest`).',
    });
    expect(find(checks, 'web-build')).toBeUndefined();
  });

  it('warns when the configured port is in use', async () => {
    const port = await listen();
    vi.stubEnv('DIRECTIVEBENCH_PORT', String(port));

    const { code, checks } = await runDoctor(tempDir());

    expect(code).toBe(ExitCode.Ok);
    expect(find(checks, 'port')).toMatchObject({
      status: 'warn',
      detail: `127.0.0.1:${port} is in use (another instance running?)`,
      hint: 'Stop the other process or start with --port <port>.',
    });
  });

  it('fails when the configured server options are invalid', async () => {
    vi.stubEnv('DIRECTIVEBENCH_PORT', '99999');

    const { code, checks } = await runDoctor(tempDir());

    expect(code).toBe(ExitCode.CheckFailed);
    expect(find(checks, 'port')).toMatchObject({
      status: 'fail',
      detail: 'Invalid port "99999" (expected 1 to 65535)',
      hint: expect.stringContaining('DIRECTIVEBENCH_PORT'),
    });
  });

  it('fails when an existing data directory is not writable', async () => {
    const dataDir = tempDir();
    vi.mocked(fs.accessSync).mockImplementation((path, mode) => {
      if (path === dataDir) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      actualFs.accessSync(path, mode);
    });

    const { checks } = await runDoctor(dataDir);

    expect(find(checks, 'data-dir')).toMatchObject({
      status: 'fail',
      detail: `${dataDir} is not writable`,
      hint: expect.stringContaining('--data-dir'),
    });
  });

  it('fails when no ancestor of a missing data directory is writable', async () => {
    const dataDir = join(tempDir(), 'missing', 'data');
    const root = parse(dataDir).root; // `/`, or the drive root such as `C:\` on Windows
    // Every ancestor, even the filesystem root, is reported missing: the search must stop there.
    vi.mocked(fs.existsSync).mockImplementation((path) =>
      dataDir.startsWith(String(path)) ? false : actualFs.existsSync(path),
    );
    vi.mocked(fs.accessSync).mockImplementation((path, mode) => {
      if (path === root) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      actualFs.accessSync(path, mode);
    });

    const { code, checks } = await runDoctor(dataDir);

    expect(code).toBe(ExitCode.CheckFailed);
    expect(find(checks, 'data-dir')).toEqual({
      name: 'data-dir',
      status: 'fail',
      detail: `${dataDir} cannot be created: ${root} is not writable`,
      hint: 'Choose a writable location with --data-dir / DIRECTIVEBENCH_DATA_DIR.',
    });
  });
});
