'use client';

import { useEffect } from 'react';

/**
 * Focuses the element the URL fragment names, when it is one of `targets`, after each navigation
 * (`state` changes with the list's query). A chip's Remove link goes to the same page with
 * `#filters` (or `#artifact-filters` once no chip is left); the link itself is gone afterwards, so
 * focus would drop to <body>, and Next.js only scrolls to a fragment, it never focuses (lesson
 * 2026-11-16). Focus the user moved elsewhere stays where it is.
 */
export function FocusFragment({ targets, state }: { targets: readonly string[]; state: string }) {
  useEffect(() => {
    const id = decodeURIComponent(window.location.hash.slice(1));
    if (!targets.includes(id)) return;
    const active = document.activeElement;
    if (active && active !== document.body) return;
    document.getElementById(id)?.focus();
  }, [targets, state]);
  return null;
}
