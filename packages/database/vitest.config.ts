import { defineConfig } from 'vitest/config';
import { diskTestTimeouts, fullCoverage, tempDirGuard } from '../../vitest.shared';

export default defineConfig({
  test: {
    globalSetup: [tempDirGuard],
    // Every test migrates a fresh database on disk, which stalls now and then on Windows (#331).
    ...diskTestTimeouts(),
    coverage: fullCoverage(['src/**/*.ts']),
  },
});
