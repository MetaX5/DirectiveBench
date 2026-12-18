import { fileURLToPath } from 'node:url';
import type { ViteUserConfig } from 'vitest/config';

type CoverageOptions = NonNullable<NonNullable<ViteUserConfig['test']>['coverage']>;

/**
 * Coverage settings shared by every package. Logic must stay at 100% lines, branches, functions
 * and statements (AGENTS.md §2, SPEC-012 §3); `pnpm test` fails below the threshold.
 */
export function fullCoverage(include: string[], exclude: string[] = []): CoverageOptions {
  return {
    enabled: true,
    provider: 'v8',
    include,
    exclude,
    reporter: ['text-summary', 'text', 'json-summary'],
    reportOnFailure: true,
    thresholds: { 100: true },
  };
}

/**
 * Vitest `globalSetup` that gives every package run a private temp directory and fails the run
 * when tests leave anything in it (AGENTS.md §3, issue #199).
 */
export const tempDirGuard = fileURLToPath(
  new URL('./test-support/temp-dir-guard.ts', import.meta.url),
);

/**
 * Per-test and per-hook timeout on Windows for packages whose tests work on disk: migrate SQLite
 * databases, run git on real repositories. On the Windows CI runner file creation, syncing,
 * process start-up and removal are several times slower than on Linux and stall now and then:
 * tests that take 0.7 to 1 s there passed vitest's 5 s test and 10 s hook defaults on some runs
 * and not on others (`database` and `runner`, issue #331). Linux and macOS keep the defaults, so
 * a test that really hangs still fails fast where coverage is enforced.
 */
export const WINDOWS_DISK_TEST_TIMEOUT_MS = 30_000;

/** Vitest timeouts for `WINDOWS_DISK_TEST_TIMEOUT_MS` on Windows; the defaults elsewhere. */
export function diskTestTimeouts(): { testTimeout?: number; hookTimeout?: number } {
  return process.platform === 'win32'
    ? { testTimeout: WINDOWS_DISK_TEST_TIMEOUT_MS, hookTimeout: WINDOWS_DISK_TEST_TIMEOUT_MS }
    : {};
}
