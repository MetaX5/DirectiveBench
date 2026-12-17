import type { DisplayStatus } from '@directivebench/core';

export { runDisplayStatus } from '@directivebench/core';

/** The text of a display status, as its StatusBadge shows it (and accessible names repeat it). */
export const DISPLAY_STATUS_LABELS: Record<DisplayStatus, string> = {
  passed: 'Passed',
  failed: 'Failed',
  regression: 'Regression',
  unstable: 'Unstable',
  error: 'Error',
  'not-tested': 'Not tested',
  'not-comparable': 'Not comparable',
};
