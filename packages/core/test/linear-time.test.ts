import { mkdtempSync, rmSync } from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  expectLinearTime,
  hasThreadClock,
  LINEAR_SIZE_STEP,
  LINEAR_TIME_TEST_TIMEOUT_MS,
  linearTimeRatio,
  MAX_LINEAR_RATIO,
  MAX_LINEAR_RATIO_WITHOUT_THREAD_CLOCK,
  MIN_SAMPLE_MS,
  MIN_SAMPLE_TICKS,
  minSampleMsOf,
  textBaseline,
} from '../../../test-support/linear-time';

// The shared linear-time helper (test-support/linear-time.ts) is test code imported by every
// package; it is checked here, in the package at the root of the dependency graph.

/** Linear: one pass over the text. */
function countSpaces(text: string): number {
  let count = 0;
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) === 32) count += 1;
  }
  return count;
}

/** N^1.5: one pass per √length, like a search repeated for every distinct run length. */
function countSpacesRepeatedly(text: string): number {
  let count = 0;
  const passes = Math.floor(Math.sqrt(text.length));
  for (let pass = 0; pass < passes; pass += 1) count += countSpaces(text);
  return count;
}

/** Quadratic: rescans the rest of the text from every space, like an unbounded lookahead. */
function countSpacePairs(text: string): number {
  let count = 0;
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) !== 32) continue;
    for (let next = index + 1; next < text.length; next += 1) {
      if (text.charCodeAt(next) === 32) count += 1;
    }
  }
  return count;
}

const words = (size: number) => 'word '.repeat(size / 5);

describe('expectLinearTime', () => {
  it(
    'passes linear code',
    async () => {
      await expectLinearTime({
        build: words,
        run: countSpaces,
        baseline: textBaseline,
        size: 800_000,
      });
    },
    LINEAR_TIME_TEST_TIMEOUT_MS,
  );

  // Only where `MAX_LINEAR_RATIO` is the bound for synchronous code. Without a thread clock
  // (Node.js before 23.9, so the oldest supported Node, 22.16) the bound is
  // `MAX_LINEAR_RATIO_WITHOUT_THREAD_CLOCK` and N^1.5 growth is not caught there by design; this
  // control measured 2.3 and 2.6 on that CI job (issue #330).
  it.skipIf(!hasThreadClock)(
    'fails N^1.5 code',
    async () => {
      // The baseline is the linear pass the N^1.5 code repeats. Neither allocates, so garbage
      // collection on V8's helper threads cannot stretch one side's samples: `textBaseline`
      // allocates, and measured with the process clock it kept the ratio lower (4.8 to 5.4
      // against 5.1 to 6.4 with this baseline, Node 22.16; issue #330).
      const superlinear = {
        build: words,
        run: countSpacesRepeatedly,
        baseline: countSpaces,
        size: 32_000,
      };
      expect(await linearTimeRatio(superlinear)).toBeGreaterThan(MAX_LINEAR_RATIO);
    },
    LINEAR_TIME_TEST_TIMEOUT_MS,
  );

  it(
    'fails quadratic code',
    async () => {
      const quadratic = {
        build: words,
        run: countSpacePairs,
        baseline: textBaseline,
        size: 16_000,
      };
      // Above the relaxed bound too, so quadratic code fails on Node.js before 23.9 (issue #266).
      expect(await linearTimeRatio(quadratic)).toBeGreaterThan(
        MAX_LINEAR_RATIO_WITHOUT_THREAD_CLOCK,
      );
      await expect(expectLinearTime(quadratic, 'quadratic')).rejects.toThrow(/quadratic/);
    },
    LINEAR_TIME_TEST_TIMEOUT_MS,
  );

  it(
    'measures asynchronous code',
    async () => {
      const run = async (text: string) => countSpaces(text);
      await expectLinearTime({ build: words, run, baseline: textBaseline, size: 800_000 });
    },
    LINEAR_TIME_TEST_TIMEOUT_MS,
  );

  it('lengthens samples on a coarse CPU clock such as Windows ticks (issue 160)', () => {
    // A clock that advances in 15.625 ms steps, one step every 1,000 reads.
    let reads = 0;
    const coarse = () => Math.floor(reads++ / 1_000) * 15.625;
    expect(minSampleMsOf(coarse)).toBe(MIN_SAMPLE_TICKS * 15.625);
    // A fine clock keeps the fixed minimum.
    let fineReads = 0;
    const fine = () => fineReads++ * 0.001;
    expect(minSampleMsOf(fine)).toBe(MIN_SAMPLE_MS);
  });

  it('rejects a size that is not a multiple of the size step (review of PR #121)', async () => {
    const odd = { build: words, run: countSpaces, baseline: textBaseline, size: 1_000 };
    await expect(linearTimeRatio(odd)).rejects.toThrow(
      `size 1000 is not a multiple of LINEAR_SIZE_STEP (${LINEAR_SIZE_STEP})`,
    );
  });

  describe('off the test thread', () => {
    const MiB = 1024 * 1024;
    const FILE_BYTES = 256 * MiB;
    const LARGE = 8 * MiB;
    const BASELINE_LARGE = 64 * MiB;
    /** Between the process clock's ratio (at most 0.039) and the thread clock's (at least 0.293). */
    const PROCESS_CLOCK_MAX_RATIO = 0.1;
    const IOVECS = 256;
    const chunk = Buffer.alloc(MiB);
    let dir: string;
    let file: FileHandle;

    beforeAll(async () => {
      dir = mkdtempSync(join(tmpdir(), 'directivebench-linear-time-'));
      // Sparse: no disk space or write time, and reads are kernel copies of zeros.
      file = await open(join(dir, 'sparse'), 'w+');
      await file.truncate(FILE_BYTES);
    });

    afterAll(async () => {
      await file.close();
      rmSync(dir, { recursive: true, force: true });
    });

    /**
     * Reads `bytes` in one libuv request with a constant number of buffers, so the test thread's
     * work stays the same and the copying happens on the thread pool.
     */
    const read = (bytes: number) =>
      file.readv(
        Array.from({ length: IOVECS }, () => chunk.subarray(0, Math.floor(bytes / IOVECS))),
        0,
      );

    it(
      'fails superlinear work done on the thread pool (Codex review round 2 of PR #121)',
      async () => {
        // size² bytes against a baseline reading size bytes. With the test thread's clock this
        // measured 2.3, under the bound; asynchronous code is measured with the process clock.
        const offThread = {
          build: (size: number) => ({
            linear: size,
            quadratic: (size * size * FILE_BYTES) / LARGE ** 2,
          }),
          run: ({ quadratic }: { quadratic: number }) => read(quadratic),
          baseline: ({ linear }: { linear: number }) => read(linear),
          size: LARGE,
        };
        expect(await linearTimeRatio(offThread)).toBeGreaterThan(MAX_LINEAR_RATIO);
      },
      LINEAR_TIME_TEST_TIMEOUT_MS,
    );

    it(
      'measures an asynchronous baseline with the process clock (review of PR #121)',
      async () => {
        // A synchronous `run` that does not grow, against a baseline whose copying grows with the
        // size on the thread pool. Probing only `run` picked the thread clock, which cannot see
        // the baseline's work: the baseline looked almost constant.
        // The reads are large enough for the copying to dwarf the ~45 µs every read costs
        // whatever its size: at 256 KiB to 8 MiB that cost was 90% of the small read, the
        // baseline grew only ~8× and a loaded machine pushed the ratio past 1 / MAX_LINEAR_RATIO
        // (0.338 against 0.286, issue 184). The thread clock still sees the baseline grow 2–3×
        // (work billed per wall-clock time), too close to that bound to tell the clocks apart, so
        // the bound sits between the two clocks. Measured idle and under load, Linux and macOS:
        // process clock 0.014–0.039, thread clock 0.293–0.67 (64 MiB).
        const ratio = await linearTimeRatio({
          build: (size: number) => size,
          run: () => countSpaces('word word'),
          baseline: (bytes: number) => read(bytes),
          size: BASELINE_LARGE,
        });
        expect(ratio).toBeLessThan(PROCESS_CLOCK_MAX_RATIO);
      },
      LINEAR_TIME_TEST_TIMEOUT_MS,
    );
  });
});
