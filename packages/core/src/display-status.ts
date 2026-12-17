export const DISPLAY_STATUSES = [
  'passed',
  'failed',
  'regression',
  'unstable',
  'error',
  'not-tested',
  'not-comparable',
] as const;
export type DisplayStatus = (typeof DISPLAY_STATUSES)[number];

/** Maps a stored verdict/outcome to the status shown in listings and detail views. */
export function displayStatus(
  verdict: string | null | undefined,
  candidateOutcome: string | null | undefined,
): DisplayStatus {
  switch (verdict) {
    case undefined:
    case null:
      return 'not-tested';
    case 'error':
      return 'error';
    case 'not-comparable':
      return 'not-comparable';
    case 'unstable':
      return 'unstable';
    case 'regressed':
      return 'regression';
    default:
      return candidateOutcome === 'passed' ? 'passed' : 'failed';
  }
}

/** Derives the display status from a stored run (verdict + summary.candidateOutcome). */
export function runDisplayStatus(
  run: { verdict: string | null; status: string; summary: unknown } | null,
): DisplayStatus {
  if (!run) return 'not-tested';
  if (run.status === 'error') return 'error';
  if (run.status !== 'completed') return 'not-tested';
  const outcome = (run.summary as { candidateOutcome?: string } | null)?.candidateOutcome;
  return displayStatus(run.verdict, outcome);
}
