import Link from 'next/link';
import { ChevronLeftIcon, ChevronRightIcon } from 'lucide-react';
import { buttonVariants } from '@/components/ui/button';
import { cn } from '@/lib/utils';

export interface PaginationProps {
  /** "Showing 51-100 of 1,234 artifacts" */
  summary: string;
  /** "Page 2 of 25" */
  position: string;
  /** Link to the previous page; null on the first page (the link is absent, not disabled). */
  previousHref: string | null;
  /** Link to the next page; null on the last page. */
  nextHref: string | null;
  className?: string;
}

const linkClassName = buttonVariants({ variant: 'outline', size: 'sm' });

/**
 * Previous and next links under a paged list, with what is shown and where the reader is.
 * Presentational: the page computes the text and the links. A missing link is not rendered,
 * so there is never a disabled link.
 */
export function Pagination({
  summary,
  position,
  previousHref,
  nextHref,
  className,
}: PaginationProps) {
  return (
    <nav
      aria-label="Pages"
      data-slot="pagination"
      className={cn('flex flex-wrap items-center justify-between gap-inline text-ui', className)}
    >
      <p className="text-muted-foreground tabular-nums">{summary}</p>
      <div className="flex flex-wrap items-center gap-inline">
        {previousHref === null ? null : (
          <Link href={previousHref} aria-label="Previous page" className={linkClassName}>
            <ChevronLeftIcon aria-hidden data-icon="inline-start" />
            Previous
          </Link>
        )}
        <p className="text-muted-foreground tabular-nums">{position}</p>
        {nextHref === null ? null : (
          <Link href={nextHref} aria-label="Next page" className={linkClassName}>
            Next
            <ChevronRightIcon aria-hidden data-icon="inline-end" />
          </Link>
        )}
      </div>
    </nav>
  );
}
