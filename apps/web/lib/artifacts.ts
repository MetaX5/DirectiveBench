import {
  ARTIFACT_FORMATS,
  ARTIFACT_TYPES,
  CATEGORY_SLUG_MAX_LENGTH,
  DISPLAY_STATUSES,
  type ArtifactType,
} from '@directivebench/core';
import type {
  ArtifactListFilter,
  PossibleDuplicate,
  StoredArtifactFile,
} from '@directivebench/database';
import { z } from 'zod';
import { tagSchema } from './artifact-metadata';
import { repositorySubject, type RepositoryProvider } from './repositories';
import { formatDate } from './utils';

/** Next.js page search params: a repeated parameter arrives as an array. */
export type SearchParams = Record<string, string | string[] | undefined>;

/** The longest text search accepted from the URL. */
export const MAX_SEARCH_LENGTH = 200;
/** The longest file path accepted from the URL (a manifest path is never longer in practice). */
export const MAX_FILE_PARAM_LENGTH = 4096;
/** The longest category slug accepted from the URL: the longest slug a category can have. */
export const MAX_SLUG_PARAM_LENGTH = CATEGORY_SLUG_MAX_LENGTH;

/**
 * A category slug from the URL (the `category` filter and the `/categories/[slug]` route): the
 * shape `slugify` produces, lower-case letters and digits separated by single hyphens.
 */
export const categorySlugSchema = z
  .string()
  .max(MAX_SLUG_PARAM_LENGTH)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);

const listParamSchemas = {
  // A control character is never part of a search; the database refuses one (SPEC-129).
  q: z
    .string()
    .max(MAX_SEARCH_LENGTH)
    .refine((value) => !/\p{Cc}/u.test(value)),
  type: z.enum(ARTIFACT_TYPES),
  category: categorySlugSchema,
  repository: z.string().regex(/^repo_[A-Za-z0-9_-]{1,64}$/),
  format: z.enum(ARTIFACT_FORMATS),
  // Read as a tag is stored (trimmed, lower-cased), so a typed "Review" finds "review".
  tag: tagSchema,
  status: z.enum(DISPLAY_STATUSES),
  // `active` is the default (SPEC-129 Q4): it is dropped, so it never counts as a filter.
  lifecycle: z
    .enum(['active', 'missing', 'all'])
    .transform((value) => (value === 'active' ? undefined : value)),
} as const;

type ListParam = keyof typeof listParamSchemas;

/** Every filter of the artifacts list, in a fixed order: the URL parameters and the form fields. */
export const ARTIFACT_LIST_PARAMS = Object.keys(listParamSchemas) as ListParam[];

export interface ParsedParams<T> {
  value: T;
  /** Parameters that were present but invalid, in a fixed order; they are ignored (SPEC-101 §13). */
  invalid: string[];
}

/** One search parameter: absent or empty is `undefined`, a repeated one is invalid. */
function single(params: SearchParams, name: string): string | undefined | null {
  const raw = params[name];
  if (Array.isArray(raw)) return null;
  return raw === undefined || raw === '' ? undefined : raw;
}

export function parseField<S extends z.ZodType>(
  params: SearchParams,
  name: string,
  schema: S,
  invalid: string[],
): z.infer<S> | undefined {
  const raw = single(params, name);
  if (raw === undefined) return undefined;
  const parsed = raw === null ? null : schema.safeParse(raw);
  if (!parsed?.success) {
    invalid.push(name);
    return undefined;
  }
  return parsed.data;
}

/** The artifacts list filters from the URL (FR-101-11 subset); invalid values are dropped. */
export function parseArtifactListParams(params: SearchParams): ParsedParams<ArtifactListFilter> {
  const invalid: string[] = [];
  const value: ArtifactListFilter = {};
  for (const name of ARTIFACT_LIST_PARAMS) {
    const parsed = parseField(params, name, listParamSchemas[name], invalid);
    if (parsed !== undefined) Object.assign(value, { [name]: parsed });
  }
  return { value, invalid };
}

/**
 * The list filters a form posted, parsed as the URL is: every key of the list, read with
 * `getAll`, so a repeated field or a file is invalid (SPEC-124 §8.3, the bulk category form).
 */
export function parseArtifactListForm(formData: FormData): ParsedParams<ArtifactListFilter> {
  const params: SearchParams = {};
  for (const name of ARTIFACT_LIST_PARAMS) {
    const values = formData.getAll(name);
    const [first] = values;
    params[name] =
      values.length === 1 && typeof first === 'string'
        ? first
        : values.length === 0
          ? undefined
          : values.map(String);
  }
  return parseArtifactListParams(params);
}

/**
 * The hidden fields that post a parsed filter back: every key of the list, empty when unset, so
 * a filter added to the list later is posted too (SPEC-124 §11.4 implementer notes).
 */
export function artifactListFields(filter: ArtifactListFilter): { name: string; value: string }[] {
  return ARTIFACT_LIST_PARAMS.map((name) => ({ name, value: filter[name] ?? '' }));
}

export function invalidParamsNotice(invalid: readonly string[]): string | null {
  if (invalid.length === 0) return null;
  return `Ignored invalid ${invalid.length === 1 ? 'value' : 'values'} in the URL: ${invalid.join(', ')}.`;
}

/** A list filter that can name a record which does not exist (issue 216, decisions E2 and E5). */
export type UnknownFilter = 'category' | 'repository';

const UNKNOWN_FILTER_SENTENCES: Record<UnknownFilter, string> = {
  category: 'Ignored the category in the URL: it does not exist.',
  repository: 'Ignored the repository in the URL: it is not registered.',
};

/**
 * Drops a well-formed `repository` or `category` that names nothing (a removed repository, a
 * mistyped slug) from the filter, so the page lists everything instead of an empty list under a
 * select that shows "All" (SPEC-101 §13). `unknown` follows `ARTIFACT_LIST_PARAMS` order.
 */
export function dropUnknownFilters(
  filter: ArtifactListFilter,
  known: { repositoryIds: readonly string[]; categorySlugs: readonly string[] },
): { value: ArtifactListFilter; unknown: UnknownFilter[] } {
  const value = { ...filter };
  const unknown: UnknownFilter[] = [];
  if (value.category !== undefined && !known.categorySlugs.includes(value.category)) {
    delete value.category;
    unknown.push('category');
  }
  if (value.repository !== undefined && !known.repositoryIds.includes(value.repository)) {
    delete value.repository;
    unknown.push('repository');
  }
  return { value, unknown };
}

/**
 * The `/artifacts` filter notice: the invalid-value sentence, then one sentence per unknown
 * filter (decision E3), or null when nothing was ignored.
 */
export function filterNotice(
  invalid: readonly string[],
  unknown: readonly UnknownFilter[],
): string | null {
  const sentences = [
    ...(invalid.length > 0 ? [invalidParamsNotice(invalid)] : []),
    ...unknown.map((name) => UNKNOWN_FILTER_SENTENCES[name]),
  ];
  return sentences.length === 0 ? null : sentences.join(' ');
}

/** The "Repository" cell (FR-101-10): the first repository and "+N" for the others. */
/**
 * The note under a missing artifact's header (SPEC-125 FR-125-09, §11.2 D2 and D3): when it was
 * last found, what is kept and how it comes back; or, with no occurrence left (its repositories
 * were removed), what is kept. Branches before formatting: `formatDate(null)` is a placeholder.
 */
export function missingNote({ lastFoundAt }: { lastFoundAt: string | null }): string {
  if (lastFoundAt === null) {
    return 'Missing: the repositories it was found in were removed. Its versions, categories, notes and benchmark results are kept.';
  }
  return `Missing: no registered repository contained this artifact in its last scan. Last found on ${formatDate(lastFoundAt)}. Its versions, categories, notes and benchmark results are kept, and it becomes active again when a scan finds it at the same path.`;
}

/** The Occurrences table's Status label (FR-125-10, §11.2 D4): the stored `removed` reads "missing". */
export function occurrenceStatusLabel(status: 'active' | 'removed'): 'active' | 'missing' {
  return status === 'removed' ? 'missing' : 'active';
}

/** The Occurrences table's Version cell (SPEC-126 UD-3, §11.3 F4, F5). */
export interface OccurrenceVersionLabel {
  /** The visible link text, "v3". */
  label: string;
  /** The link's accessible name, "v3 of review": it starts with the visible text (F5). */
  accessibleName: string;
  /** The occurrence holds a version older than the artifact's latest (a diverged copy). */
  older: boolean;
}

/**
 * The Version cell of one occurrence: the version it holds and whether that is older than the
 * artifact's latest (the highest number, SPEC-126 A10), so a diverged copy is visible.
 */
export function occurrenceVersionLabel(
  version: number,
  latest: number,
  artifactName: string,
): OccurrenceVersionLabel {
  return {
    label: `v${version}`,
    accessibleName: `v${version} of ${artifactName}`,
    older: version < latest,
  };
}

/**
 * The header's muted Badge text when the latest version's format differs from the chosen
 * version's, which the format Badge shows (SPEC-126 §11.6 J1, issue 260): "latest v2: skill-md".
 * Null when they agree, or without a version.
 */
export function latestFormatHint(
  chosenFormat: string | null,
  latest: { version: number; format: string } | undefined,
): string | null {
  if (chosenFormat === null || latest === undefined || latest.format === chosenFormat) return null;
  return `latest v${latest.version}: ${latest.format}`;
}

/** The G11 note under the possible-duplicates table (SPEC-126 §11.4). */
export const SAME_CONTENT_NOTE =
  'Same content does not make them one artifact. An identical copy is matched only when it is first found at a path in a local repository, and never for a copy in a GitHub repository, the bundled example or a skill without a name in its frontmatter. Copies recorded before DirectiveBench started matching identical copies also stay separate.';

/** One row of the "Possible duplicates" card (SPEC-126 §11.4 G7 to G9). */
export interface PossibleDuplicateRow {
  id: string;
  /** The link text: the slug, which tells same-named rows apart (G7). */
  slug: string;
  href: string;
  /** The repositories with an active occurrence, joined with ", "; null when missing (G8, G13). */
  repositories: string | null;
  content: 'Same content' | 'Different content';
}

/** The "Possible duplicates" card on an artifact's Overview (SPEC-126 UD-5, §11.4 G4 to G13). */
export interface PossibleDuplicatesCard {
  rows: PossibleDuplicateRow[];
  /** The line under the table when more exist than are listed (G10). */
  more: { text: string; linkText: string; href: string } | null;
  /** The G11 note, when a listed row has the same content (issue 260). */
  note: string | null;
}

/**
 * `name` cut to at most `MAX_SEARCH_LENGTH` UTF-16 units at a code point boundary, so the list
 * accepts it as `q` (G10). A prefix is still a substring of the name, so every duplicate is found.
 */
export function searchPrefix(name: string): string {
  const cut = name.slice(0, MAX_SEARCH_LENGTH);
  const last = cut.charCodeAt(cut.length - 1);
  // A high surrogate cut from its pair would leave half a character.
  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
}

/**
 * The card model, or null when the artifact has no possible duplicate (no card and no header
 * Badge, G12). Rows keep the database order (oldest first, FR-126-13).
 */
export function possibleDuplicatesCard(
  artifact: { name: string; type: ArtifactType },
  duplicates: { items: readonly PossibleDuplicate[]; total: number },
): PossibleDuplicatesCard | null {
  if (duplicates.total === 0) return null;
  const rows = duplicates.items.map((item): PossibleDuplicateRow => ({
    id: item.id,
    slug: item.slug,
    href: artifactHref(item.id),
    repositories:
      item.activeOccurrences === 0 ? null : item.repositories.map((r) => r.name).join(', '),
    content: item.sameContent ? 'Same content' : 'Different content',
  }));
  const unlisted = duplicates.total - duplicates.items.length;
  const q = searchPrefix(artifact.name);
  return {
    rows,
    more:
      unlisted > 0
        ? {
            text: unlisted === 1 ? '1 more is not listed.' : `${unlisted} more are not listed.`,
            linkText: `Search Artifacts for "${q}"`,
            href: `/artifacts?${new URLSearchParams({ q, type: artifact.type }).toString()}`,
          }
        : null,
    note: duplicates.items.some((item) => item.sameContent) ? SAME_CONTENT_NOTE : null,
  };
}

export function repositoriesLabel(repositories: readonly { name: string }[]): string {
  const [first, ...rest] = repositories;
  if (!first) return 'None';
  return rest.length ? `${first.name} +${rest.length}` : first.name;
}

/**
 * Options of the repository filter; a name two repositories share gets its provider and
 * location appended (`repositorySubject`, decision E4), which the database keeps unique.
 */
export function repositoryOptions(
  repositories: readonly {
    id: string;
    name: string;
    provider: RepositoryProvider;
    location: string;
  }[],
): { value: string; label: string }[] {
  const counts = new Map<string, number>();
  for (const r of repositories) counts.set(r.name, (counts.get(r.name) ?? 0) + 1);
  return repositories.map((r) => ({
    value: r.id,
    label: (counts.get(r.name) as number) > 1 ? repositorySubject(r) : r.name,
  }));
}

export const ARTIFACT_TABS = [
  { id: 'overview', label: 'Overview' },
  { id: 'content', label: 'Content' },
  { id: 'metadata', label: 'Parsed metadata' },
  { id: 'versions', label: 'Versions' },
  { id: 'benchmarks', label: 'Benchmarks' },
  { id: 'evaluations', label: 'Results by version' },
] as const;

export type ArtifactTab = (typeof ARTIFACT_TABS)[number]['id'];

const detailParamSchemas = {
  tab: z.enum(ARTIFACT_TABS.map((t) => t.id) as [ArtifactTab, ...ArtifactTab[]]),
  version: z
    .string()
    .regex(/^[1-9]\d{0,8}$/)
    .transform(Number),
  file: z.string().max(MAX_FILE_PARAM_LENGTH),
} as const;

export interface ArtifactDetailParams {
  tab: ArtifactTab;
  version?: number;
  file?: string;
}

/** The detail page's tab, version and file from the URL; invalid values are dropped. */
export function parseArtifactDetailParams(
  params: SearchParams,
): ParsedParams<ArtifactDetailParams> {
  const invalid: string[] = [];
  const tab = parseField(params, 'tab', detailParamSchemas.tab, invalid) ?? 'overview';
  const version = parseField(params, 'version', detailParamSchemas.version, invalid);
  const file = parseField(params, 'file', detailParamSchemas.file, invalid);
  return {
    value: {
      tab,
      ...(version === undefined ? {} : { version }),
      ...(file === undefined ? {} : { file }),
    },
    invalid,
  };
}

const artifactIdSchema = z.string().regex(/^art_[A-Za-z0-9_-]{1,64}$/);

/** The detail page's route parameter, or null when it cannot be an artifact id (a 404). */
export function parseArtifactId(id: string): string | null {
  const parsed = artifactIdSchema.safeParse(id);
  return parsed.success ? parsed.data : null;
}

/** A link to the detail page; parameters left out are not part of the URL. */
export function artifactHref(id: string, params: Partial<ArtifactDetailParams> = {}): string {
  const query = new URLSearchParams();
  if (params.tab && params.tab !== 'overview') query.set('tab', params.tab);
  if (params.version !== undefined) query.set('version', String(params.version));
  if (params.file !== undefined) query.set('file', params.file);
  const search = query.toString();
  return `/artifacts/${encodeURIComponent(id)}${search ? `?${search}` : ''}`;
}

interface VersionLike {
  version: number;
  primaryFile: string;
  files: StoredArtifactFile[];
}

export interface ContentSelection<V extends VersionLike> {
  version: V | null;
  file: StoredArtifactFile | null;
  /** Why the URL's version or file was not used. */
  notices: string[];
}

/**
 * The version and file the Content tab shows: the requested ones when they exist, otherwise the
 * latest version (versions are ordered newest first) and its primary file.
 */
export function selectContent<V extends VersionLike>(
  versions: readonly V[],
  requested: Pick<ArtifactDetailParams, 'version' | 'file'>,
): ContentSelection<V> {
  const notices: string[] = [];
  let version = versions[0] ?? null;
  if (requested.version !== undefined) {
    const match = versions.find((v) => v.version === requested.version);
    if (match) version = match;
    else notices.push(`Version ${requested.version} does not exist; showing the latest version.`);
  }
  if (!version) return { version: null, file: null, notices };
  const primary =
    version.files.find((f) => f.path === version.primaryFile) ?? version.files[0] ?? null;
  let file = primary;
  if (requested.file !== undefined) {
    const match = version.files.find((f) => f.path === requested.file);
    if (match) file = match;
    else {
      notices.push(
        `Version ${version.version} has no file ${JSON.stringify(requested.file)}; showing its primary file.`,
      );
    }
  }
  return { version, file, notices };
}

export interface FileTreeNode {
  name: string;
  /** The full manifest path for files; the directory path (no trailing slash) for directories. */
  path: string;
  /** Present for directories. */
  children?: FileTreeNode[];
}

/** The manifest as a tree (FR-101-15): directories first, then files, each sorted by name. */
export function buildFileTree(paths: readonly string[]): FileTreeNode[] {
  const root: FileTreeNode = { name: '', path: '', children: [] };
  for (const path of paths) {
    const parts = path.split('/');
    let node = root;
    parts.forEach((name, index) => {
      const children = node.children as FileTreeNode[];
      const isFile = index === parts.length - 1;
      const childPath = parts.slice(0, index + 1).join('/');
      let child = children.find((c) => c.name === name && !c.children === isFile);
      if (!child) {
        child = isFile ? { name, path } : { name, path: childPath, children: [] };
        children.push(child);
      }
      node = child;
    });
  }
  const sort = (nodes: FileTreeNode[]): FileTreeNode[] =>
    nodes
      .map((n) => (n.children ? { ...n, children: sort(n.children) } : n))
      .sort(
        // Siblings of one kind never share a name (they were merged above), so names differ.
        (a, b) => Number(!a.children) - Number(!b.children) || (a.name < b.name ? -1 : 1),
      );
  return sort(root.children as FileTreeNode[]);
}

/** A file size for the file tree and the content header. */
export function formatBytes(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * What the raw view says about content the browser cannot show exactly: HTML turns CR LF and a
 * lone CR into LF, so carriage returns are invisible in the page although they are stored.
 */
export function rawViewNotice(content: string): string | null {
  return content.includes('\r')
    ? 'This file has CR or CRLF line endings. The browser shows them as plain line breaks; the stored content keeps them unchanged, and Download and Copy give them as stored.'
    : null;
}
