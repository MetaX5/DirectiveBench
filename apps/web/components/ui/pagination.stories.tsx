import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import { expect, userEvent } from 'storybook/test';
import { StateMatrix, stateProps } from '../../stories/blocks/state-matrix';
import { buttonVariants } from './button';
import { Pagination } from './pagination';

const meta = {
  title: 'Primitives/Pagination',
  component: Pagination,
  parameters: { layout: 'padded' },
  args: {
    summary: 'Showing 51-100 of 1,234 artifacts',
    position: 'Page 2 of 25',
    previousHref: '/artifacts?page=1',
    nextHref: '/artifacts?page=3',
  },
} satisfies Meta<typeof Pagination>;

export default meta;
type Story = StoryObj<typeof meta>;

/** A middle page: both links, the summary and the position. */
export const Playground: Story = {
  play: async ({ canvas }) => {
    const nav = canvas.getByRole('navigation', { name: 'Pages' });
    await expect(nav).toHaveTextContent('Showing 51-100 of 1,234 artifacts');
    await expect(nav).toHaveTextContent('Page 2 of 25');
    const previous = canvas.getByRole('link', { name: 'Previous page' });
    const next = canvas.getByRole('link', { name: 'Next page' });
    await expect(previous).toHaveAttribute('href', '/artifacts?page=1');
    await expect(next).toHaveAttribute('href', '/artifacts?page=3');
    await expect(getComputedStyle(next).cursor).toBe('pointer');
    await expect(next.getBoundingClientRect().height).toBe(28);
    // Keyboard order: Previous, then Next.
    previous.focus();
    await expect(previous).toHaveFocus();
    await userEvent.tab();
    await expect(next).toHaveFocus();
  },
};

/** The first page has no Previous link: it is absent, not disabled. */
export const FirstPage: Story = {
  args: {
    summary: 'Showing 1-50 of 1,234 artifacts',
    position: 'Page 1 of 25',
    previousHref: null,
    nextHref: '/artifacts?page=2',
  },
  play: async ({ canvas }) => {
    await expect(canvas.queryByRole('link', { name: 'Previous page' })).toBeNull();
    await expect(canvas.getByRole('link', { name: 'Next page' })).toBeVisible();
  },
};

/** The last page has no Next link. */
export const LastPage: Story = {
  args: {
    summary: 'Showing 1,201-1,234 of 1,234 artifacts',
    position: 'Page 25 of 25',
    previousHref: '/artifacts?page=24',
    nextHref: null,
  },
  play: async ({ canvas }) => {
    await expect(canvas.queryByRole('link', { name: 'Next page' })).toBeNull();
    await expect(canvas.getByRole('link', { name: 'Previous page' })).toBeVisible();
  },
};

/** One page: no links, only the summary and the position. */
export const SinglePage: Story = {
  args: {
    summary: 'Showing 1-12 of 12 artifacts',
    position: 'Page 1 of 1',
    previousHref: null,
    nextHref: null,
  },
  play: async ({ canvas }) => {
    await expect(canvas.queryAllByRole('link')).toHaveLength(0);
  },
};

/** The links use the outline sm Button classes; hover and focus are frozen. */
export const States: Story = {
  render: () => (
    <StateMatrix
      label="Pagination link states"
      variants={['previous', 'next'] as const}
      states={['rest', 'hover', 'focus', 'pressed']}
      render={(variant, state) => (
        <a
          href={`#${variant}`}
          className={buttonVariants({ variant: 'outline', size: 'sm' })}
          {...stateProps(state)}
        >
          {variant === 'previous' ? 'Previous' : 'Next'}
        </a>
      )}
    />
  ),
};

/** At 320px the summary and the links wrap onto separate lines; nothing overflows. */
export const NarrowScreen: Story = {
  render: (args) => (
    <div className="w-full max-w-80 border border-dashed p-2">
      <Pagination
        {...args}
        summary="Showing 1,151-1,200 of 12,345 artifacts"
        position="Page 24 of 247"
      />
    </div>
  ),
  play: async ({ canvasElement }) => {
    const frame = canvasElement.querySelector<HTMLElement>('.max-w-80')!;
    const right = frame.getBoundingClientRect().right;
    for (const element of frame.querySelectorAll<HTMLElement>('nav, nav p, nav a')) {
      await expect(element.getBoundingClientRect().right).toBeLessThanOrEqual(right);
      await expect(element.scrollWidth).toBeLessThanOrEqual(element.clientWidth);
    }
  },
};
