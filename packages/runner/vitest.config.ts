import { defineConfig } from 'vitest/config';
import { diskTestTimeouts, fullCoverage, tempDirGuard } from '../../vitest.shared';

export default defineConfig({
  test: {
    globalSetup: [tempDirGuard],
    // Tests run git and migrate databases on disk, which stall now and then on Windows (#331).
    ...diskTestTimeouts(),
    coverage: fullCoverage(['src/**/*.ts']),
  },
});
