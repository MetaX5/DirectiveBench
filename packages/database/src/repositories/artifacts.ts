import { posix } from 'node:path';
import {
  and,
  count,
  desc,
  eq,
  exists,
  getTableColumns,
  gt,
  gte,
  inArray,
  isNull,
  lt,
  max,
  ne,
  notExists,
  notInArray,
  or,
  sql,
  type SQL,
} from 'drizzle-orm';
import type {
  ArtifactBundle,
  ArtifactFormat,
  ArtifactType,
  DisplayStatus,
  MoveCandidate,
} from '@directivebench/core';
import {
  ARTIFACT_FORMAT_TYPES,
  classifyArtifactPath,
  createId,
  hashManifest,
  idListFingerprint,
  matchMoves,
  nowIso,
  parseArtifactFile,
  parseFrontmatter,
  runDisplayStatus,
  sha256,
  slugify,
  unseenOccurrencePaths,
} from '@directivebench/core';
import { withTransaction, type Database, type DatabaseHandle } from '../client';
import { storedMessage } from '../stored-message';
import type { CategoryRef } from './catalog';
import {
  BranchChangedError,
  JobNoLongerRunningError,
  LOCAL_PROVIDERS,
  NotFoundError,
} from './jobs';
import {
  artifactBenchmarkAssignments,
  artifactCategories,
  artifactOccurrences,
  artifacts,
  artifactVersions,
  benchmarkRuns,
  benchmarkSuites,
  categories,
  jobs,
  repositories,
  type StoredArtifactFile,
} from '../schema';
import { artifactNameShared, categoryChipShared, suiteNameShared } from './shared-names';

export type RepositoryProvider = (typeof repositories.$inferSelect)['provider'];

export interface RepositoryRef {
  provider: RepositoryProvider;
  name: string;
  location: string;
}

/** A file to import: `sha256` and `size` are accepted for convenience and ignored. */
export type ImportArtifactFile = Pick<StoredArtifactFile, 'path' | 'content'> &
  Partial<Pick<StoredArtifactFile, 'sha256' | 'size'>>;

/** Matches an unpaired UTF-16 surrogate: such a string has no exact UTF-8 encoding. */
const LONE_SURROGATE = /\p{Surrogate}/u;

export interface ImportArtifactInput {
  repository: RepositoryRef;
  /** Repository-relative path of the artifact (directory for skills). */
  path: string;
  slug: string;
  name: string;
  type: ArtifactType;
  description: string | null;
  format: ArtifactFormat;
  primaryFile: string;
  /**
   * Files of the version. Only `path` and `content` are used: `sha256` and `size` are always
   * recomputed from `content` (SPEC-103 §12), so a caller cannot pair one file's content with
   * another file's hash. They stay optional so loader output can be passed through unchanged.
   */
  files: ImportArtifactFile[];
  parsedMetadata: Record<string, unknown>;
  commitSha?: string | null;
}

export interface ImportArtifactResult {
  artifactId: string;
  versionId: string;
  version: number;
  createdVersion: boolean;
}

export async function upsertRepository(db: Database, ref: RepositoryRef): Promise<string> {
  const existing = await db
    .select({ id: repositories.id })
    .from(repositories)
    .where(and(eq(repositories.provider, ref.provider), eq(repositories.location, ref.location)))
    .get();
  if (existing) return existing.id;
  const id = createId('repo');
  const now = nowIso();
  await db.insert(repositories).values({
    id,
    provider: ref.provider,
    name: ref.name,
    location: ref.location,
    createdAt: now,
    updatedAt: now,
  });
  return id;
}

/** The fields of a version write that do not depend on where the artifact is stored. */
type VersionContent = Omit<ImportArtifactInput, 'repository' | 'slug' | 'commitSha'>;

/**
 * Each file's `sha256` and `size` and the manifest content hash, always computed from the stored
 * content (SPEC-103 FR-103-03, FR-103-04, §12); callers cannot supply them. Content is UTF-8 text
 * (SPEC-102 FR-102-17), so hashing its UTF-8 encoding hashes the source bytes; content that is not
 * well-formed Unicode is rejected before anything is written.
 */
function recomputeFiles(input: Pick<VersionContent, 'files'>): {
  files: StoredArtifactFile[];
  contentHash: string;
} {
  const files: StoredArtifactFile[] = input.files.map(({ path, content }) => {
    // Encoding replaces a lone surrogate with U+FFFD, so two different paths or contents would
    // share one hash (and one version). Fail closed instead.
    if (LONE_SURROGATE.test(path) || LONE_SURROGATE.test(content)) {
      throw new Error(`File path or content is not well-formed Unicode: ${JSON.stringify(path)}`);
    }
    const bytes = Buffer.from(content, 'utf8');
    return { path, sha256: sha256(bytes), size: bytes.length, content };
  });
  return { files, contentHash: hashManifest(files) };
}

/**
 * Allocates rule-4 slugs — the first free of `base`, `base-2`, `base-3`, … — for the new artifacts
 * of one transaction. The slugs a base can collide with (`base` and every `base-…`) are read once
 * per base, and later candidates are checked in memory with a per-base cursor, so N same-named
 * artifacts (a monorepo's nested AGENTS.md files) cost one query instead of about N²/2 (final
 * Codex review of PR #44). The memory is only valid inside the transaction it was created for:
 * `BEGIN IMMEDIATE` keeps other writers out, and every artifact inserted meanwhile takes its slug
 * from this allocator, which records it in the set all bases share.
 */
type SlugAllocator = (base: string) => Promise<string>;

function slugAllocator(db: Database): SlugAllocator {
  const taken = new Set<string>();
  /** Per base read so far, the next suffix to try; every lower one is taken. */
  const nextSuffix = new Map<string, number>();
  return async (base) => {
    let suffix = nextSuffix.get(base);
    if (suffix === undefined) {
      // `base-` up to, not including, `base.`: '.' follows '-', so under the column's BINARY
      // collation the range holds exactly the slugs that start with `base-`, with no LIKE pattern
      // to escape, and it is a range scan of the unique slug index.
      const rows = await db
        .select({ slug: artifacts.slug })
        .from(artifacts)
        .where(
          or(
            eq(artifacts.slug, base),
            and(gte(artifacts.slug, `${base}-`), lt(artifacts.slug, `${base}.`)),
          ),
        );
      for (const row of rows) taken.add(row.slug);
      suffix = 1;
    }
    let candidate = suffix === 1 ? base : `${base}-${suffix}`;
    while (taken.has(candidate)) {
      suffix += 1;
      candidate = `${base}-${suffix}`;
    }
    taken.add(candidate);
    nextSuffix.set(base, suffix + 1);
    return candidate;
  };
}

/** Where a version write happens: the repository and the commit read (null for a working tree). */
interface WriteTarget {
  repositoryId: string;
  commitSha: string | null;
}

/** The occurrence row at the written path, read before the write. */
interface OccurrenceRow {
  id: string;
  artifactId: string;
  status: 'active' | 'removed';
  latestVersionId: string;
}

/** Rule 4: a new artifact with the first free slug of `slugBase` (SPEC-105 FR-105-16 c). */
async function insertArtifact(
  db: Database,
  allocateSlug: SlugAllocator,
  slugBase: string,
  input: Pick<VersionContent, 'name' | 'type' | 'format' | 'description'>,
): Promise<{ id: string; createdAt: string }> {
  const now = nowIso();
  const id = createId('art');
  await db.insert(artifacts).values({
    id,
    slug: await allocateSlug(slugBase),
    name: input.name,
    type: input.type,
    format: input.format,
    description: input.description,
    createdAt: now,
    updatedAt: now,
  });
  return { id, createdAt: now };
}

/**
 * Writes one observed artifact version inside the caller's transaction, for an artifact the
 * caller already identified: adds an immutable version only when the content hash is new for that
 * artifact, and points the occurrence at it (inserted, or the given row updated, its `path` set to
 * the written path, which changes it only for a move, SPEC-126 FR-126-16). A new version
 * records the version the occurrence held before when it belongs to the same artifact (SPEC-126
 * FR-126-19); it is never updated later. User-managed metadata (notes, tags, categories, benchmark
 * assignments) is never touched.
 */
async function writeVersionAndOccurrence(
  db: Database,
  target: WriteTarget,
  artifactId: string,
  occurrence: OccurrenceRow | undefined,
  input: VersionContent,
  recomputed: { files: StoredArtifactFile[]; contentHash: string },
): Promise<ImportArtifactResult & { reactivatedOccurrence: boolean }> {
  const now = nowIso();
  const { repositoryId, commitSha } = target;
  const { files, contentHash } = recomputed;

  let version = await db
    .select({ id: artifactVersions.id, version: artifactVersions.version })
    .from(artifactVersions)
    .where(
      and(
        eq(artifactVersions.artifactId, artifactId),
        eq(artifactVersions.contentHash, contentHash),
      ),
    )
    .get();
  let createdVersion = false;
  if (!version) {
    const current = await db
      .select({ value: max(artifactVersions.version) })
      .from(artifactVersions)
      .where(eq(artifactVersions.artifactId, artifactId))
      .get();
    version = { id: createId('artv'), version: (current?.value ?? 0) + 1 };
    await db.insert(artifactVersions).values({
      id: version.id,
      artifactId,
      version: version.version,
      contentHash,
      format: input.format,
      primaryFile: input.primaryFile,
      files,
      parsedMetadata: input.parsedMetadata,
      sourceRepositoryId: repositoryId,
      sourcePath: input.path,
      sourceCommitSha: commitSha,
      parentVersionId: occurrence?.artifactId === artifactId ? occurrence.latestVersionId : null,
      createdAt: now,
    });
    createdVersion = true;
  }

  if (occurrence) {
    await db
      .update(artifactOccurrences)
      .set({
        artifactId,
        path: input.path,
        latestVersionId: version.id,
        commitSha,
        status: 'active',
        lastSeenAt: now,
        updatedAt: now,
      })
      .where(eq(artifactOccurrences.id, occurrence.id));
  } else {
    await insertOccurrence(db, target, artifactId, input.path, version.id);
  }

  return {
    artifactId,
    versionId: version.id,
    version: version.version,
    createdVersion,
    // A missing occurrence found again (SPEC-125 FR-125-05): same occurrence, same artifact.
    reactivatedOccurrence: occurrence?.status === 'removed',
  };
}

async function insertOccurrence(
  db: Database,
  { repositoryId, commitSha }: WriteTarget,
  artifactId: string,
  path: string,
  versionId: string,
): Promise<void> {
  const now = nowIso();
  await db.insert(artifactOccurrences).values({
    id: createId('occ'),
    artifactId,
    repositoryId,
    path,
    latestVersionId: versionId,
    commitSha,
    lastSeenAt: now,
    createdAt: now,
    updatedAt: now,
  });
}

/**
 * Records an artifact found in a source (bundled examples). Its identity is the bootstrap rule
 * for bundled examples, whose location changes between installs (SPEC-101 §8.3): an artifact that
 * already occurs in a repository of the same provider and has the same slug (or, when its slug got
 * a suffix, the same name and type); otherwise a new artifact with the first free slug (rule 4).
 * Rule 3 never applies here (SPEC-126 FR-126-05), so a scanned skill never attaches to the bundled
 * demo skill and vice versa. Adds an immutable version only when the content hash is new, points
 * the occurrence at it, and sets the source fields (name, description, type, format and the
 * written version's id, `sourceVersionId`) from this write.
 * Hashes are recomputed from the content (see `recomputeFiles`). User-managed metadata is never
 * touched.
 */
export async function importArtifactVersion(
  handle: DatabaseHandle,
  input: ImportArtifactInput,
): Promise<ImportArtifactResult> {
  const recomputed = recomputeFiles(input);
  return withTransaction(handle, async (db) => {
    const repositoryId = await upsertRepository(db, input.repository);
    const found = await db
      .select({ id: artifacts.id })
      .from(artifacts)
      .innerJoin(artifactOccurrences, eq(artifactOccurrences.artifactId, artifacts.id))
      .innerJoin(repositories, eq(artifactOccurrences.repositoryId, repositories.id))
      .where(
        and(
          eq(repositories.provider, input.repository.provider),
          // The slug, or — when that slug was taken and the artifact got a suffix — name and type.
          or(
            eq(artifacts.slug, input.slug),
            and(eq(artifacts.name, input.name), eq(artifacts.type, input.type)),
          ),
        ),
      )
      .orderBy(artifacts.createdAt, artifacts.id)
      .get();
    let artifactId: string;
    if (found) {
      artifactId = found.id;
      // Source-derived fields follow the source; user-managed fields are left untouched.
      await db
        .update(artifacts)
        .set({
          name: input.name,
          description: input.description,
          type: input.type,
          format: input.format,
          updatedAt: nowIso(),
        })
        .where(eq(artifacts.id, artifactId));
    } else {
      artifactId = (await insertArtifact(db, slugAllocator(db), input.slug, input)).id;
    }
    const occurrence = await db
      .select({
        id: artifactOccurrences.id,
        artifactId: artifactOccurrences.artifactId,
        status: artifactOccurrences.status,
        latestVersionId: artifactOccurrences.latestVersionId,
      })
      .from(artifactOccurrences)
      .where(
        and(
          eq(artifactOccurrences.repositoryId, repositoryId),
          eq(artifactOccurrences.path, input.path),
        ),
      )
      .get();
    const { reactivatedOccurrence: _reactivated, ...result } = await writeVersionAndOccurrence(
      db,
      { repositoryId, commitSha: input.commitSha ?? null },
      artifactId,
      occurrence,
      input,
      recomputed,
    );
    // The version this write holds is the one the source fields came from (issue 260).
    await db
      .update(artifacts)
      .set({ sourceVersionId: result.versionId })
      .where(eq(artifacts.id, artifactId));
    return result;
  });
}

/** One artifact a repository scan discovered (SPEC-102 `DiscoveredArtifact`, as stored). */
export type ScannedArtifactInput = VersionContent;

/**
 * Storing the scan results failed while one artifact was being written (the whole scan
 * transaction is rolled back). `path` is that artifact's repository-relative occurrence path: it
 * says where the write stopped, not why. The cause can be the artifact itself (metadata that
 * cannot be serialised) or the connection (`SQLITE_FULL`, an I/O error, a closed handle); the
 * original error is the `cause`. The message never carries the cause's text, which can hold query
 * parameters, i.e. file contents.
 */
export class ArtifactStoreError extends Error {
  override name = 'ArtifactStoreError';
  constructor(
    readonly path: string,
    options: { cause: unknown },
  ) {
    super('Storing the scan results failed', options);
  }
}

export interface RepositoryScanSummary {
  /** Rule-4 artifacts this scan created; occurrences linked to an existing artifact are not counted. */
  createdArtifacts: number;
  createdVersions: number;
  /** Active occurrences this scan did not find and marked `removed` (SPEC-125 FR-125-06). */
  removedOccurrences: number;
  /** `removed` occurrences this scan found again and made `active` (FR-125-05). */
  reactivatedOccurrences: number;
  /** Active occurrences kept by the empty-scan guard (A7, FR-125-04); 0 otherwise. */
  emptyScanKeptOccurrences: number;
  /** New paths added to an existing artifact by rule 3, ambiguous ones included (SPEC-126 FR-126-09). */
  linkedOccurrences: number;
  /** Rule-3 links that had several candidate artifacts and took the oldest (FR-126-03, A7). */
  ambiguousLinks: number;
  /** Unseen active occurrences moved to a new path by rule 2 (FR-126-16, FR-126-18). */
  movedOccurrences: number;
  /** New paths that matched an unseen occurrence but did not move, several matched (§11.5 H2). */
  ambiguousMoves: number;
}

/** Most occurrence ids marked `removed` by one statement: well under SQLite's parameter limit. */
export const REMOVED_OCCURRENCE_BATCH_SIZE = 500;

/**
 * Most content hashes or artifact ids per identity read inside a scan transaction (SPEC-126
 * NFR-126-01): the rule-3 candidate read and the source-field refresh read in batches of this size.
 */
export const IDENTITY_LOOKUP_BATCH_SIZE = 500;

export interface RepositoryScanApplication {
  repositoryId: string;
  /** The `repository-scan` job doing the work; nothing is written unless it is still running. */
  jobId: string;
  artifacts: readonly ScannedArtifactInput[];
  /**
   * The commit the artifacts were read at — a hosted repository's snapshot (SPEC-105 FR-105-06) —
   * recorded on every occurrence, new version and the repository; null for a working-tree scan.
   */
  commitSha: string | null;
  /**
   * The branch a hosted scan read (issue 58), recorded as `scanned_branch` with the commit; the
   * transaction refuses with a `BranchChangedError` when the repository's effective branch is no
   * longer this one. Null for a working-tree scan, which reads no branch.
   */
  branch: string | null;
  /**
   * The job's abort signal (user cancellation or runner shutdown). It is checked inside the
   * transaction, before anything is written: the transaction may have waited behind another one
   * on the shared connection, and a shutdown records nothing in the `jobs` row to re-check.
   */
  signal: AbortSignal;
  /**
   * Repository-relative paths the scan could not observe (`DiscoveryResult.unobserved`, SPEC-125
   * FR-125-03), from the full discovery result. Occurrences equal to, inside or containing one
   * are never marked `removed`. Required, so a caller that forgets it does not compile.
   */
  unobserved: readonly string[];
}

/** Providers whose occurrences may link and be linked to by rule 3 (SPEC-126 A16). */
const LINKING_PROVIDERS: readonly RepositoryProvider[] = LOCAL_PROVIDERS;

/** Single-file formats named after their file, so the name is part of the hashed manifest (A2). */
const FILE_NAMED_FORMATS: ReadonlySet<string> = new Set<ArtifactFormat>([
  'cursor-rule',
  'claude-rule',
  'copilot-path-instructions',
]);

/**
 * Whether rule 3 may link this content (SPEC-126 A2, A3, FR-126-06): a rule format named after its
 * file, or a skill whose `SKILL.md` has a frontmatter `name` (read from the stored content, never
 * from caller metadata). Equal content hashes therefore imply equal names. Instructions, GitLab Duo
 * chat rules and skills named only by their directory are identified by location only.
 */
function isLinkable(
  input: Pick<VersionContent, 'format' | 'primaryFile'>,
  files: readonly StoredArtifactFile[],
): boolean {
  if (FILE_NAMED_FORMATS.has(input.format)) return true;
  if (input.format !== 'skill-md') return false;
  const primary = files.find((file) => file.path === input.primaryFile);
  const name: unknown = primary ? parseFrontmatter(primary.content).frontmatter.name : undefined;
  // A name holding U+0000 is ignored by parseArtifactFile (issue 265), so the skill is named by
  // its directory and identified by location only.
  return typeof name === 'string' && name.trim() !== '' && !name.includes('\0');
}

/** The rule-3 key: equal content hash and equal format (A2). */
function linkKey(contentHash: string, format: string): string {
  return `${contentHash}\u0000${format}`;
}

/** A version an exact copy can be linked to, with its artifact's age for the A7 choice. */
interface LinkCandidate {
  artifactId: string;
  versionId: string;
  artifactCreatedAt: string;
}

/**
 * Code-unit order (SPEC-126 FR-126-24), independent of the locale. Branch-free, so its coverage
 * does not depend on which of two random ids sorts first.
 */
function compareCodeUnits(a: string, b: string): number {
  return Number(a > b) - Number(a < b);
}

/** An active occurrence as FR-126-07 ranks it: the number of the version it holds, age and id. */
interface RankedOccurrence {
  id: string;
  createdAt: string;
  version: number;
}

/**
 * The order that picks an artifact's representative active occurrence (SPEC-126 FR-126-07,
 * SPEC-103 FR-103-16): the highest version number, then the oldest occurrence `created_at`, then
 * id. Negative when `a` comes first. The source fields and a nameless skill's install folder
 * (SPEC-203 §4.1, issue 245) both use it, so they always name the same occurrence.
 */
function compareRepresentative(a: RankedOccurrence, b: RankedOccurrence): number {
  return (
    b.version - a.version ||
    compareCodeUnits(a.createdAt, b.createdAt) ||
    compareCodeUnits(a.id, b.id)
  );
}

/** Oldest artifact first (`created_at`, then id), the A7 choice among several candidates. */
function compareCandidates(a: LinkCandidate, b: LinkCandidate): number {
  return (
    compareCodeUnits(a.artifactCreatedAt, b.artifactCreatedAt) ||
    compareCodeUnits(a.artifactId, b.artifactId)
  );
}

/**
 * Reads the rule-3 candidates for the given keys in batches of `IDENTITY_LOOKUP_BATCH_SIZE` hashes
 * (NFR-126-01): versions with an equal content hash and format whose artifact has at least one
 * occurrence (any status, A4) and no occurrence outside local repositories (A16; bundled examples
 * included, A5). Both conditions use the occurrences' artifact index, so each batch is one
 * statement. Candidates per key are sorted oldest artifact first.
 */
async function readLinkCandidates(
  db: Database,
  keys: ReadonlyMap<string, { contentHash: string; format: string }>,
): Promise<Map<string, LinkCandidate[]>> {
  const hashes = [...new Set([...keys.values()].map(({ contentHash }) => contentHash))];
  const candidates = new Map<string, LinkCandidate[]>();
  const nonLocal = db
    .select({ one: sql`1` })
    .from(artifactOccurrences)
    .innerJoin(repositories, eq(artifactOccurrences.repositoryId, repositories.id))
    .where(
      and(
        eq(artifactOccurrences.artifactId, artifactVersions.artifactId),
        notInArray(repositories.provider, [...LINKING_PROVIDERS]),
      ),
    );
  const anyOccurrence = db
    .select({ one: sql`1` })
    .from(artifactOccurrences)
    .where(eq(artifactOccurrences.artifactId, artifactVersions.artifactId));
  for (let start = 0; start < hashes.length; start += IDENTITY_LOOKUP_BATCH_SIZE) {
    const rows = await db
      .select({
        artifactId: artifactVersions.artifactId,
        versionId: artifactVersions.id,
        contentHash: artifactVersions.contentHash,
        format: artifactVersions.format,
        artifactCreatedAt: artifacts.createdAt,
      })
      .from(artifactVersions)
      .innerJoin(artifacts, eq(artifacts.id, artifactVersions.artifactId))
      .where(
        and(
          inArray(
            artifactVersions.contentHash,
            hashes.slice(start, start + IDENTITY_LOOKUP_BATCH_SIZE),
          ),
          exists(anyOccurrence),
          notExists(nonLocal),
        ),
      );
    for (const { contentHash, format, ...candidate } of rows) {
      const key = linkKey(contentHash, format);
      if (!keys.has(key)) continue;
      const list = candidates.get(key);
      if (list) list.push(candidate);
      else candidates.set(key, [candidate]);
    }
  }
  for (const list of candidates.values()) list.sort(compareCandidates);
  return candidates;
}

/**
 * The re-check at the start of a scan's write transaction (FR-105-17): the job's abort signal has
 * not fired and the job is still running without a cancellation request; otherwise a
 * `JobNoLongerRunningError` and nothing is written.
 */
async function assertScanStillRunning(
  db: Database,
  jobId: string,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) {
    throw new JobNoLongerRunningError(`Job ${jobId} was aborted before its results were stored`);
  }
  const job = await db
    .select({ status: jobs.status, cancelRequestedAt: jobs.cancelRequestedAt })
    .from(jobs)
    .where(eq(jobs.id, jobId))
    .get();
  if (job?.status !== 'running' || job.cancelRequestedAt !== null) {
    throw new JobNoLongerRunningError(`Job ${jobId} is no longer running`);
  }
}

/** One discovered artifact of a scan with its recomputed files and content hash. */
interface PreparedArtifact {
  input: ScannedArtifactInput;
  recomputed: { files: StoredArtifactFile[]; contentHash: string };
}

/**
 * Stores the artifacts a scan of a registered repository discovered, in one transaction
 * (SPEC-105 FR-105-09 subset): hashes are recomputed from content and versions dedup by content
 * hash within their artifact, and the repository records a successful scan (`last_sync_at`,
 * `sync_status = 'ok'`, `sync_error = null`) with the commit read (`last_commit_sha`; null for a
 * working-tree scan, which reads no commit).
 *
 * Identity (SPEC-101 §8.3, SPEC-126 FR-126-01, FR-126-24) is resolved in an order independent of
 * the discovery order: first every path with an occurrence row of this repository (rule 1: same
 * artifact, a `removed` row becomes `active` again, FR-125-05), then the moves (rule 2,
 * `resolveMoves`: a new path whose content matches exactly one active occurrence this scan did not
 * find moves that occurrence in place, FR-126-14 to FR-126-16), then the remaining new paths in
 * ascending code-unit order. A new path of a linkable format (`isLinkable`) in a local repository is added
 * to the oldest existing artifact that has a version with the same content hash and format and
 * occurs only in local repositories (rule 3, A7: counted in `ambiguousLinks` when there were
 * several), pointing at that version without creating one; otherwise it becomes a new artifact
 * with the first free slug (rule 4). The candidate map is read in batches after the rule-1 writes
 * and updated with this scan's own new artifacts, so identical new paths of one scan share one
 * artifact (FR-126-04).
 *
 * The scan observed the whole snapshot (every failure path returns before this call), so in the
 * same transaction every other active occurrence of this repository that it did not find is marked
 * `removed`, shown as missing (SPEC-125 FR-125-04): `status` and `updated_at` change, its version,
 * commit and `last_seen_at` stay. Occurrences covered by an `unobserved` path are kept
 * (FR-125-03), and a scan that found no artifact at all marks nothing (the empty-scan guard, A7):
 * its result counts the active occurrences it kept. Nothing is deleted. Last, the name and
 * description of every artifact the scan wrote, moved, linked or marked follow its active occurrences
 * (`refreshSourceFields`, FR-126-07).
 *
 * The job is re-checked inside the transaction: a scan whose signal was aborted, or that was
 * cancelled or interrupted meanwhile, writes nothing (a `JobNoLongerRunningError`, FR-105-17), and
 * a repository removed meanwhile is a `NotFoundError`. A failure while one artifact is written
 * rolls everything back and is an `ArtifactStoreError` carrying the path where it happened.
 */
export async function applyRepositoryScan(
  handle: DatabaseHandle,
  application: RepositoryScanApplication,
): Promise<RepositoryScanSummary> {
  const { repositoryId, jobId } = application;
  const prepared: PreparedArtifact[] = application.artifacts
    .map((input) => ({ input, recomputed: recomputeFiles(input) }))
    .sort((a, b) => compareCodeUnits(a.input.path, b.input.path));
  return withTransaction(handle, async (db) => {
    await assertScanStillRunning(db, jobId, application.signal);
    const repository = await assertBranchUnchanged(db, repositoryId, application.branch);
    const summary: RepositoryScanSummary = {
      createdArtifacts: 0,
      createdVersions: 0,
      removedOccurrences: 0,
      reactivatedOccurrences: 0,
      emptyScanKeptOccurrences: 0,
      linkedOccurrences: 0,
      ambiguousLinks: 0,
      movedOccurrences: 0,
      ambiguousMoves: 0,
    };
    const target: WriteTarget = { repositoryId, commitSha: application.commitSha };
    /** Artifacts whose source fields are refreshed at the end (FR-126-07). */
    const touched = new Set<string>();
    const write = async (path: string, step: () => Promise<void>) => {
      await step().catch((error: unknown) => {
        throw new ArtifactStoreError(path, { cause: error });
      });
    };

    // Rule 1: every path this repository already has an occurrence row for, active or removed.
    const rows = await db
      .select({
        id: artifactOccurrences.id,
        path: artifactOccurrences.path,
        artifactId: artifactOccurrences.artifactId,
        status: artifactOccurrences.status,
        latestVersionId: artifactOccurrences.latestVersionId,
      })
      .from(artifactOccurrences)
      .where(eq(artifactOccurrences.repositoryId, repositoryId));
    const rowByPath = new Map(rows.map((row) => [row.path, row]));
    let added: PreparedArtifact[] = [];
    for (const item of prepared) {
      const occurrence = rowByPath.get(item.input.path);
      if (!occurrence) {
        added.push(item);
        continue;
      }
      await write(item.input.path, async () => {
        const result = await writeVersionAndOccurrence(
          db,
          target,
          occurrence.artifactId,
          occurrence,
          item.input,
          item.recomputed,
        );
        touched.add(occurrence.artifactId);
        summary.createdVersions += Number(result.createdVersion);
        summary.reactivatedOccurrences += Number(result.reactivatedOccurrence);
      });
    }

    // Rule 2: one-to-one moves of unseen active occurrences to new paths.
    const moves = await resolveMoves(db, application, rows, added);
    summary.ambiguousMoves = moves.ambiguous;
    for (const { item, occurrence } of moves.moved) {
      await write(item.input.path, async () => {
        const result = await writeVersionAndOccurrence(
          db,
          target,
          occurrence.artifactId,
          occurrence,
          item.input,
          item.recomputed,
        );
        touched.add(occurrence.artifactId);
        summary.movedOccurrences += 1;
        summary.createdVersions += Number(result.createdVersion);
      });
    }
    const movedPaths = new Set(moves.moved.map(({ item }) => item.input.path));
    added = added.filter(({ input }) => !movedPaths.has(input.path));

    // Rules 3 and 4 for the new paths, in path order.
    const linking = LINKING_PROVIDERS.includes(repository.provider);
    const linkable = new Map<string, { contentHash: string; format: string }>();
    if (linking) {
      for (const { input, recomputed } of added) {
        if (isLinkable(input, recomputed.files)) {
          linkable.set(linkKey(recomputed.contentHash, input.format), {
            contentHash: recomputed.contentHash,
            format: input.format,
          });
        }
      }
    }
    const candidates = await readLinkCandidates(db, linkable);
    const allocateSlug = slugAllocator(db);
    for (const { input, recomputed } of added) {
      const key = linkKey(recomputed.contentHash, input.format);
      const [chosen, ...others] = linkable.has(key) ? (candidates.get(key) ?? []) : [];
      await write(input.path, async () => {
        if (chosen) {
          await insertOccurrence(db, target, chosen.artifactId, input.path, chosen.versionId);
          touched.add(chosen.artifactId);
          summary.linkedOccurrences += 1;
          summary.ambiguousLinks += Number(others.length > 0);
          return;
        }
        const artifact = await insertArtifact(db, allocateSlug, slugify(input.name), input);
        const result = await writeVersionAndOccurrence(
          db,
          target,
          artifact.id,
          undefined,
          input,
          recomputed,
        );
        touched.add(artifact.id);
        summary.createdArtifacts += 1;
        summary.createdVersions += Number(result.createdVersion);
        if (linkable.has(key)) {
          candidates.set(key, [
            {
              artifactId: artifact.id,
              versionId: result.versionId,
              artifactCreatedAt: artifact.createdAt,
            },
          ]);
        }
      });
    }

    for (const artifactId of await markUnseenOccurrences(db, application, summary)) {
      touched.add(artifactId);
    }
    await refreshSourceFields(db, [...touched]);
    const now = nowIso();
    await db
      .update(repositories)
      .set({
        lastCommitSha: application.commitSha,
        scannedBranch: application.branch,
        lastSyncAt: now,
        syncStatus: 'ok',
        syncError: null,
        updatedAt: now,
      })
      .where(eq(repositories.id, repositoryId));
    return summary;
  });
}

/** The rule-2 match hash of a single-file version: its primary file's `sha256` (FR-126-15). */
function primarySha256(
  primaryFile: string,
  files: readonly Pick<StoredArtifactFile, 'path' | 'content'>[],
): string | undefined {
  const primary = files.find((file) => file.path === primaryFile);
  // Recomputed from the stored content, never taken from a stored hash.
  return primary && sha256(Buffer.from(primary.content, 'utf8'));
}

/** The rule-2 match hash (FR-126-15): the content hash for a skill, else the primary file's. */
function matchHashOf(
  version: { format: string; contentHash: string; primaryFile: string },
  files: readonly Pick<StoredArtifactFile, 'path' | 'content'>[],
): string | undefined {
  return version.format === 'skill-md'
    ? version.contentHash
    : primarySha256(version.primaryFile, files);
}

/**
 * Rule 2 of {@link applyRepositoryScan} (SPEC-126 FR-126-14, FR-126-15, A11), inside its
 * transaction and before any rule-3 or rule-4 write: the unseen active occurrences
 * (`unseenOccurrencePaths`, from the rows read before the writes) and the new paths are paired by
 * core's `matchMoves`; only one-to-one pairs move. The unseen occurrences' latest versions are read
 * in batches of `IDENTITY_LOOKUP_BATCH_SIZE`, and only when both sides are non-empty, so a rescan
 * without deletions or additions reads nothing more (NFR-126-03). With nothing discovered nothing
 * moves (SPEC-125 A7). A version without its primary file is no candidate.
 */
async function resolveMoves(
  db: Database,
  application: RepositoryScanApplication,
  rows: readonly (OccurrenceRow & { path: string })[],
  added: readonly PreparedArtifact[],
): Promise<{
  moved: { item: PreparedArtifact; occurrence: OccurrenceRow }[];
  ambiguous: number;
}> {
  const active = rows.filter((row) => row.status === 'active');
  const unseenPaths = new Set(
    unseenOccurrencePaths({
      active: active.map((row) => row.path),
      discovered: application.artifacts.map((artifact) => artifact.path),
      unobserved: application.unobserved,
    }),
  );
  const unseen = active.filter((row) => unseenPaths.has(row.path));
  if (unseen.length === 0 || added.length === 0) return { moved: [], ambiguous: 0 };
  const versionIds = [...new Set(unseen.map((row) => row.latestVersionId))];
  const matchHashByVersion = new Map<string, { format: string; matchHash: string }>();
  for (let start = 0; start < versionIds.length; start += IDENTITY_LOOKUP_BATCH_SIZE) {
    const versions = await db
      .select({
        id: artifactVersions.id,
        format: artifactVersions.format,
        contentHash: artifactVersions.contentHash,
        primaryFile: artifactVersions.primaryFile,
        // A skill matches by its content hash: its files (content included) are not loaded.
        files: sql<
          StoredArtifactFile[] | null
        >`case when ${artifactVersions.format} = 'skill-md' then null else ${artifactVersions.files} end`.mapWith(
          (value: string) => JSON.parse(value) as StoredArtifactFile[],
        ),
      })
      .from(artifactVersions)
      .where(
        inArray(artifactVersions.id, versionIds.slice(start, start + IDENTITY_LOOKUP_BATCH_SIZE)),
      );
    for (const version of versions) {
      const matchHash = matchHashOf(version, version.files ?? []);
      if (matchHash !== undefined) {
        matchHashByVersion.set(version.id, { format: version.format, matchHash });
      }
    }
  }
  const unseenCandidates: MoveCandidate[] = [];
  for (const row of unseen) {
    const match = matchHashByVersion.get(row.latestVersionId);
    if (match) unseenCandidates.push({ key: row.id, ...match });
  }
  const addedCandidates: MoveCandidate[] = [];
  for (const { input, recomputed } of added) {
    const matchHash = matchHashOf(
      { format: input.format, contentHash: recomputed.contentHash, primaryFile: input.primaryFile },
      recomputed.files,
    );
    if (matchHash !== undefined) {
      addedCandidates.push({ key: input.path, format: input.format, matchHash });
    }
  }
  const { moves, ambiguous } = matchMoves({ added: addedCandidates, unseen: unseenCandidates });
  const pathByOccurrence = new Map(moves.map(({ path, occurrenceId }) => [occurrenceId, path]));
  const occurrenceByPath = new Map<string, OccurrenceRow>();
  for (const row of unseen) {
    const path = pathByOccurrence.get(row.id);
    if (path !== undefined) occurrenceByPath.set(path, row);
  }
  // In path order, as `added` is (FR-126-24).
  const moved = added.flatMap((item) => {
    const occurrence = occurrenceByPath.get(item.input.path);
    return occurrence ? [{ item, occurrence }] : [];
  });
  return { moved, ambiguous };
}

/**
 * The marking step of {@link applyRepositoryScan} (SPEC-125 FR-125-04), inside its transaction,
 * after the scan's own writes: with no artifact discovered it only counts the active occurrences
 * it keeps (A7); otherwise it marks the unseen ones `removed`, in batches by id. Returns the
 * artifacts of the occurrences it marked.
 */
async function markUnseenOccurrences(
  db: Database,
  application: RepositoryScanApplication,
  summary: RepositoryScanSummary,
): Promise<string[]> {
  const { repositoryId } = application;
  const active = await db
    .select({
      id: artifactOccurrences.id,
      path: artifactOccurrences.path,
      artifactId: artifactOccurrences.artifactId,
    })
    .from(artifactOccurrences)
    .where(
      and(
        eq(artifactOccurrences.repositoryId, repositoryId),
        eq(artifactOccurrences.status, 'active'),
      ),
    );
  if (application.artifacts.length === 0) {
    summary.emptyScanKeptOccurrences = active.length;
    return [];
  }
  const unseen = new Set(
    unseenOccurrencePaths({
      active: active.map((occurrence) => occurrence.path),
      discovered: application.artifacts.map((artifact) => artifact.path),
      unobserved: application.unobserved,
    }),
  );
  const marked = active.filter((occurrence) => unseen.has(occurrence.path));
  const ids = marked.map(({ id }) => id);
  const now = nowIso();
  for (let start = 0; start < ids.length; start += REMOVED_OCCURRENCE_BATCH_SIZE) {
    await db
      .update(artifactOccurrences)
      .set({ status: 'removed', updatedAt: now })
      .where(
        and(
          eq(artifactOccurrences.repositoryId, repositoryId),
          eq(artifactOccurrences.status, 'active'),
          inArray(artifactOccurrences.id, ids.slice(start, start + REMOVED_OCCURRENCE_BATCH_SIZE)),
        ),
      );
  }
  summary.removedOccurrences = ids.length;
  return marked.map(({ artifactId }) => artifactId);
}

/** The type of a stored version's format (SPEC-103 FR-103-16). */
function artifactTypeOf(version: { format: string }): ArtifactType {
  return ARTIFACT_FORMAT_TYPES[version.format as ArtifactFormat];
}

/** Where discovery reads an occurrence's primary file, relative to the repository root. */
function primaryPathOf(format: string, occurrencePath: string): string {
  if (format !== 'skill-md') return occurrencePath;
  return occurrencePath === '' ? 'SKILL.md' : `${occurrencePath}/SKILL.md`;
}

/**
 * Sets each artifact's name, description, type, format and `sourceVersionId` (the chosen version's
 * id, issue 260) from its active occurrences (SPEC-126
 * FR-126-07, A9; SPEC-103 FR-103-16), inside the caller's transaction: the active occurrence
 * holding the highest version number (ties: oldest occurrence `created_at`, then id) names it,
 * parsed with core's `parseArtifactFile` from that version's primary file at the path discovery
 * would read; the format is that version's format and the type its type, which need no parse
 * (issue 246: all four come from one version). Only changed fields are written. An artifact with
 * no active occurrence keeps all four; one whose chosen version lacks its primary file or whose
 * occurrence path does not classify as the version's format keeps its name and description (rows
 * DirectiveBench's scans never write: kept rather than guessed) and still gets its type and
 * format. The result depends only on the active occurrences and their version numbers, never on
 * which scan ran last. Two reads per `IDENTITY_LOOKUP_BATCH_SIZE`
 * artifacts: the occurrences with their versions' numbers, then the chosen versions' files.
 * `slug` never changes (FR-105-13).
 */
export async function refreshSourceFields(
  db: Database,
  artifactIds: readonly string[],
): Promise<void> {
  for (let start = 0; start < artifactIds.length; start += IDENTITY_LOOKUP_BATCH_SIZE) {
    const rows = await db
      .select({
        id: artifactOccurrences.id,
        createdAt: artifactOccurrences.createdAt,
        artifactId: artifactOccurrences.artifactId,
        path: artifactOccurrences.path,
        versionId: artifactVersions.id,
        version: artifactVersions.version,
        format: artifactVersions.format,
        name: artifacts.name,
        description: artifacts.description,
        type: artifacts.type,
        storedFormat: artifacts.format,
        storedVersionId: artifacts.sourceVersionId,
      })
      .from(artifactOccurrences)
      .innerJoin(artifactVersions, eq(artifactVersions.id, artifactOccurrences.latestVersionId))
      .innerJoin(artifacts, eq(artifacts.id, artifactOccurrences.artifactId))
      .where(
        and(
          inArray(
            artifactOccurrences.artifactId,
            artifactIds.slice(start, start + IDENTITY_LOOKUP_BATCH_SIZE),
          ),
          eq(artifactOccurrences.status, 'active'),
        ),
      );
    const chosen = new Map<string, (typeof rows)[number]>();
    for (const row of rows) {
      const best = chosen.get(row.artifactId);
      if (!best || compareRepresentative(row, best) < 0) {
        chosen.set(row.artifactId, row);
      }
    }
    if (chosen.size === 0) continue;
    const contents = await db
      .select({
        id: artifactVersions.id,
        primaryFile: artifactVersions.primaryFile,
        files: artifactVersions.files,
      })
      .from(artifactVersions)
      .where(
        inArray(
          artifactVersions.id,
          [...chosen.values()].map(({ versionId }) => versionId),
        ),
      );
    const primaryContent = new Map(
      contents.map(({ id, primaryFile, files }) => [
        id,
        files.find((file) => file.path === primaryFile)?.content,
      ]),
    );
    for (const row of chosen.values()) {
      // Format and type need no parse: the version's stored format and its type (FR-103-16).
      const fields = {
        name: row.name,
        description: row.description,
        type: artifactTypeOf(row),
        format: row.format,
      };
      const content = primaryContent.get(row.versionId);
      const primaryPath = primaryPathOf(row.format, row.path);
      // Only a path discovery would have read as this format can be parsed as it.
      if (content !== undefined && classifyArtifactPath(primaryPath)?.format === row.format) {
        const parsed = parseArtifactFile(primaryPath, content);
        fields.name = parsed.name;
        fields.description = parsed.description;
      }
      const shownChanged =
        fields.name !== row.name ||
        fields.description !== row.description ||
        fields.type !== row.type ||
        fields.format !== row.storedFormat;
      if (!shownChanged && row.versionId === row.storedVersionId) continue;
      // A new chosen version alone changes nothing shown, so `updated_at` stays (issue 260).
      await db
        .update(artifacts)
        .set({
          ...fields,
          sourceVersionId: row.versionId,
          ...(shownChanged ? { updatedAt: nowIso() } : {}),
        })
        .where(eq(artifacts.id, row.artifactId));
    }
  }
}

/**
 * The repository a scan is about to write, after checking inside the write transaction that its
 * effective branch (`selected_branch ?? default_branch`) is still the branch a hosted scan read
 * (issue 58, SPEC-105 §14): a `BranchChangedError` otherwise, and a `NotFoundError` for a removed
 * repository. A working-tree scan (`branch` null) reads no branch and is not checked.
 */
async function assertBranchUnchanged(
  db: Database,
  repositoryId: string,
  branch: string | null,
): Promise<{ provider: RepositoryProvider }> {
  const repository = await db
    .select({
      provider: repositories.provider,
      selectedBranch: repositories.selectedBranch,
      defaultBranch: repositories.defaultBranch,
    })
    .from(repositories)
    .where(eq(repositories.id, repositoryId))
    .get();
  if (!repository) throw new NotFoundError(`Repository ${repositoryId} not found`);
  if (branch !== null && (repository.selectedBranch ?? repository.defaultBranch) !== branch) {
    throw new BranchChangedError(`The branch of repository ${repositoryId} changed`);
  }
  return repository;
}

/** What {@link setRepositoryBranch} did. */
export type SetRepositoryBranchOutcome =
  | { status: 'updated'; branch: string | null; defaultBranch: string | null }
  | { status: 'scan-active' }
  | { status: 'not-found' };

/**
 * Stores the branch a hosted repository is scanned on (SPEC-104 FR-104-07, FR-104-14, issue 58),
 * after the runner checked it with the remote. One transaction: the `repository-branch` job is
 * re-checked first (an aborted signal, a cancellation request or a job that is no longer running
 * is a `JobNoLongerRunningError` and nothing is written); then one conditional UPDATE stores
 * `selected_branch` (null when the name equals the default branch, so a repository never pins its
 * default by accident) and the reported default branch (a remote that reports none keeps the known
 * one) only while no `repository-scan` of the repository is pending or running. A no-op UPDATE is
 * told apart by a read in the same transaction: `not-found` or `scan-active`.
 */
export async function setRepositoryBranch(
  handle: DatabaseHandle,
  change: {
    repositoryId: string;
    jobId: string;
    signal: AbortSignal;
    branch: string | null;
    defaultBranch: string | null;
  },
): Promise<SetRepositoryBranchOutcome> {
  return withTransaction(handle, async (db) => {
    await assertScanStillRunning(db, change.jobId, change.signal);
    const current = await db
      .select({ defaultBranch: repositories.defaultBranch })
      .from(repositories)
      .where(eq(repositories.id, change.repositoryId))
      .get();
    if (!current) return { status: 'not-found' };
    const defaultBranch = change.defaultBranch ?? current.defaultBranch;
    const branch = change.branch === defaultBranch ? null : change.branch;
    const updated = await db
      .update(repositories)
      .set({ selectedBranch: branch, defaultBranch, updatedAt: nowIso() })
      .where(
        and(
          eq(repositories.id, change.repositoryId),
          notExists(
            db
              .select({ id: jobs.id })
              .from(jobs)
              .where(
                and(
                  eq(jobs.type, 'repository-scan'),
                  inArray(jobs.status, ['pending', 'running']),
                  sql`json_extract(${jobs.payload}, '$.repositoryId') = ${repositories.id}`,
                ),
              ),
          ),
        ),
      )
      .returning({ id: repositories.id });
    // The row exists (read above, same transaction), so a no-op means an active scan.
    if (updated.length === 0) return { status: 'scan-active' };
    return { status: 'updated', branch, defaultBranch };
  });
}

/**
 * Records a scan that could not run or finish (SPEC-105 FR-105-15): the repository's
 * `sync_status` becomes `error` with the message; its artifacts and occurrences are unchanged.
 */
export async function markRepositoryScanFailed(
  db: Database,
  repositoryId: string,
  message: string,
): Promise<void> {
  await db
    .update(repositories)
    .set({ syncStatus: 'error', syncError: storedMessage(message), updatedAt: nowIso() })
    .where(eq(repositories.id, repositoryId));
}

/**
 * Records a hosted rescan that found the remote head at the commit of the last successful scan
 * with the same configuration (SPEC-105 FR-105-10, issue 63), in one transaction: after the same
 * job re-check as {@link applyRepositoryScan}, the repository records a successful sync
 * (`last_sync_at`, `sync_status = 'ok'`, `sync_error = null`) only while it is still synced at
 * `commitSha` (one conditional statement), and its active occurrences found at that commit get
 * `last_seen_at`, as a scan that read the commit again would set it. Occurrences kept from an
 * older commit (unobserved paths, the empty-scan guard), missing ones, versions, artifacts and
 * every user field are untouched.
 *
 * Returns false and writes nothing when the repository is no longer synced at `commitSha` (a
 * failure or another scan recorded meanwhile): the caller then scans in full. A removed
 * repository is a `NotFoundError`; a job that is no longer running a `JobNoLongerRunningError`; a
 * repository whose effective branch is no longer `branch` a `BranchChangedError` (issue 58). The
 * update also records `scanned_branch`.
 */
export async function recordUnchangedRepositoryScan(
  handle: DatabaseHandle,
  scan: {
    repositoryId: string;
    jobId: string;
    commitSha: string;
    /** The branch step 0 resolved (issue 58): re-checked like in `applyRepositoryScan`. */
    branch: string;
    signal: AbortSignal;
  },
): Promise<boolean> {
  return withTransaction(handle, async (db) => {
    await assertScanStillRunning(db, scan.jobId, scan.signal);
    await assertBranchUnchanged(db, scan.repositoryId, scan.branch);
    const now = nowIso();
    const updated = await db
      .update(repositories)
      .set({
        lastSyncAt: now,
        syncStatus: 'ok',
        syncError: null,
        scannedBranch: scan.branch,
        updatedAt: now,
      })
      .where(
        and(
          eq(repositories.id, scan.repositoryId),
          eq(repositories.lastCommitSha, scan.commitSha),
          eq(repositories.syncStatus, 'ok'),
        ),
      )
      .returning({ id: repositories.id });
    // The row exists (`assertBranchUnchanged` read it in this transaction): it is no longer synced
    // at this commit.
    if (updated.length === 0) return false;
    await db
      .update(artifactOccurrences)
      .set({ lastSeenAt: now })
      .where(
        and(
          eq(artifactOccurrences.repositoryId, scan.repositoryId),
          eq(artifactOccurrences.status, 'active'),
          eq(artifactOccurrences.commitSha, scan.commitSha),
        ),
      );
    return true;
  });
}

/**
 * Assigns the active category `which` selects to an artifact in one conditional statement
 * (`INSERT … SELECT … WHERE archived_at IS NULL … ON CONFLICT DO NOTHING`), so an archive committed
 * by another process cannot slip between a check and the write (SPEC-014, SPEC-124 FR-124-11).
 * Returns whether a row was inserted; nothing is inserted for an archived or unknown category, a
 * missing artifact, or an existing assignment.
 */
async function insertActiveAssignment(
  db: Database,
  artifactId: string,
  which: SQL,
): Promise<boolean> {
  const inserted = await db
    .insert(artifactCategories)
    .select(
      db
        .select({
          artifactId: sql<string>`${artifactId}`.as('artifact_id'),
          categoryId: categories.id,
          createdAt: sql<string>`${nowIso()}`.as('created_at'),
        })
        .from(categories)
        .where(
          and(
            which,
            isNull(categories.archivedAt),
            exists(
              db
                .select({ one: sql`1` })
                .from(artifacts)
                .where(eq(artifacts.id, artifactId)),
            ),
          ),
        ),
    )
    .onConflictDoNothing()
    .returning({ artifactId: artifactCategories.artifactId });
  return inserted.length > 0;
}

/**
 * Assigns existing, non-archived categories by slug (the example import, FR-106-06). Unknown and
 * archived slugs are returned as `unknown`, never created; `assigned` lists the slugs whose active
 * category the artifact now has, newly or already. Each slug is one conditional statement, so a
 * category archived concurrently is never newly assigned (SPEC-124 §8.2).
 */
export async function assignCategoriesBySlug(
  db: Database,
  artifactId: string,
  slugs: readonly string[],
): Promise<{ assigned: string[]; unknown: string[] }> {
  const assigned: string[] = [];
  for (const slug of new Set(slugs)) {
    const inserted = await insertActiveAssignment(db, artifactId, eq(categories.slug, slug));
    // A no-op insert is still "assigned" when the artifact already has the active category.
    if (inserted || (await hasActiveCategory(db, artifactId, slug))) assigned.push(slug);
  }
  return { assigned, unknown: slugs.filter((slug) => !assigned.includes(slug)) };
}

async function hasActiveCategory(db: Database, artifactId: string, slug: string) {
  const row = await db
    .select({ one: sql`1` })
    .from(artifactCategories)
    .innerJoin(categories, eq(artifactCategories.categoryId, categories.id))
    .where(
      and(
        eq(artifactCategories.artifactId, artifactId),
        eq(categories.slug, slug),
        isNull(categories.archivedAt),
      ),
    )
    .get();
  return row !== undefined;
}

/** The category as it is now, read after an assignment write (SPEC-124 §8.2). */
async function readCategoryRef(db: Database, categoryId: string): Promise<CategoryRef | undefined> {
  const row = await db
    .select({
      id: categories.id,
      slug: categories.slug,
      name: categories.name,
      archivedAt: categories.archivedAt,
    })
    .from(categories)
    .where(eq(categories.id, categoryId))
    .get();
  return row && { id: row.id, slug: row.slug, name: row.name, archived: row.archivedAt !== null };
}

async function artifactExists(db: Database, artifactId: string): Promise<boolean> {
  const row = await db
    .select({ id: artifacts.id })
    .from(artifacts)
    .where(eq(artifacts.id, artifactId))
    .get();
  return row !== undefined;
}

export type AssignArtifactCategoryOutcome =
  | { status: 'assigned' | 'already-assigned' | 'category-archived'; category: CategoryRef }
  | { status: 'category-not-found' | 'artifact-not-found' };

/**
 * Assigns an active category to an artifact; idempotent (SPEC-124 FR-124-11). The write is one
 * conditional statement; the follow-up reads only explain a no-op insert. An archived category is
 * refused, also when the artifact already has it. The category is read after the write, so the
 * outcome names it as it is now (a rename in another tab shows the new name). The insert and the
 * reads run in one `withTransaction`, so no archive or unarchive lands between them and a no-op
 * is explained by the state the insert saw (Codex review on PR 198).
 */
export async function assignArtifactCategory(
  handle: DatabaseHandle,
  artifactId: string,
  categoryId: string,
): Promise<AssignArtifactCategoryOutcome> {
  return withTransaction(handle, async (db) => {
    const inserted = await insertActiveAssignment(db, artifactId, eq(categories.id, categoryId));
    const category = await readCategoryRef(db, categoryId);
    if (!category) return { status: 'category-not-found' };
    if (inserted) return { status: 'assigned', category };
    if (!(await artifactExists(db, artifactId))) return { status: 'artifact-not-found' };
    return { status: category.archived ? 'category-archived' : 'already-assigned', category };
  });
}

export type UnassignArtifactCategoryOutcome =
  | { status: 'removed' | 'not-assigned'; category: CategoryRef }
  | { status: 'category-not-found' | 'artifact-not-found' };

/**
 * Removes a category from an artifact; idempotent and allowed for archived categories
 * (SPEC-124 FR-124-12). One `DELETE … RETURNING`; the follow-up reads only explain a no-op. The
 * category is read after the write, as for `assignArtifactCategory`.
 */
export async function unassignArtifactCategory(
  db: Database,
  artifactId: string,
  categoryId: string,
): Promise<UnassignArtifactCategoryOutcome> {
  const removed = await db
    .delete(artifactCategories)
    .where(
      and(
        eq(artifactCategories.artifactId, artifactId),
        eq(artifactCategories.categoryId, categoryId),
      ),
    )
    .returning({ artifactId: artifactCategories.artifactId });
  const category = await readCategoryRef(db, categoryId);
  if (!category) return { status: 'category-not-found' };
  if (removed.length > 0) return { status: 'removed', category };
  if (!(await artifactExists(db, artifactId))) return { status: 'artifact-not-found' };
  return { status: 'not-assigned', category };
}

export async function assignBenchmarkSuite(
  db: Database,
  artifactId: string,
  suiteId: string,
): Promise<void> {
  await db
    .insert(artifactBenchmarkAssignments)
    .values({ artifactId, suiteId, createdAt: nowIso() })
    .onConflictDoNothing();
}

/** At most 32 tags per artifact, each at most 64 characters (SPEC-101 FR-101-07). */
export const MAX_ARTIFACT_TAGS = 32;
export const MAX_ARTIFACT_TAG_LENGTH = 64;
/** User notes are at most 10 000 characters (SPEC-101 §11, issue #64). */
export const MAX_ARTIFACT_NOTES_LENGTH = 10_000;

export type AddArtifactTagOutcome = 'added' | 'exists' | 'limit';

/**
 * Adds one already normalised tag. Reading the tags and writing them back is one transaction,
 * so two concurrent adds cannot lose a tag or pass the limit. Throws `NotFoundError` for an
 * unknown artifact.
 */
export async function addArtifactTag(
  handle: DatabaseHandle,
  artifactId: string,
  tag: string,
): Promise<AddArtifactTagOutcome> {
  return withTransaction(handle, async (db) => {
    const tags = await artifactTags(db, artifactId);
    if (tags.includes(tag)) return 'exists';
    if (tags.length >= MAX_ARTIFACT_TAGS) return 'limit';
    await db
      .update(artifacts)
      .set({ tags: [...tags, tag], updatedAt: nowIso() })
      .where(eq(artifacts.id, artifactId));
    return 'added';
  });
}

/** Removes one tag; `false` when the artifact did not have it. Throws `NotFoundError`. */
export async function removeArtifactTag(
  handle: DatabaseHandle,
  artifactId: string,
  tag: string,
): Promise<boolean> {
  return withTransaction(handle, async (db) => {
    const tags = await artifactTags(db, artifactId);
    if (!tags.includes(tag)) return false;
    await db
      .update(artifacts)
      .set({ tags: tags.filter((t) => t !== tag), updatedAt: nowIso() })
      .where(eq(artifacts.id, artifactId));
    return true;
  });
}

async function artifactTags(db: Database, artifactId: string): Promise<string[]> {
  const row = await db
    .select({ tags: artifacts.tags })
    .from(artifacts)
    .where(eq(artifacts.id, artifactId))
    .get();
  if (!row) throw new NotFoundError(`Artifact ${artifactId} not found`);
  return row.tags;
}

/** Replaces the notes; `null` clears them. Throws `NotFoundError` for an unknown artifact. */
export async function setArtifactNotes(
  db: Database,
  artifactId: string,
  notes: string | null,
): Promise<void> {
  const updated = await db
    .update(artifacts)
    .set({ notes, updatedAt: nowIso() })
    .where(eq(artifacts.id, artifactId))
    .returning({ id: artifacts.id });
  if (updated.length === 0) throw new NotFoundError(`Artifact ${artifactId} not found`);
}

/**
 * The suite an assignment outcome names: its name, its slug (shown as "ID") and whether another
 * suite in the database has the name, read in the action's transaction (issue 239), so the
 * message can name it the way the picker does.
 */
export interface AssignmentSuite {
  name: string;
  slug: string;
  nameShared: boolean;
}

export type ArtifactSuiteOutcome =
  | {
      status: 'assigned' | 'already-assigned' | 'unassigned' | 'not-assigned';
      suite: AssignmentSuite;
    }
  | { status: 'missing-artifact' | 'missing-suite' };

/**
 * Assigns a suite from the UI. Unlike `assignBenchmarkSuite`, a deleted artifact or suite is an
 * outcome, not a foreign-key error, and the suite's name comes back for the message. The checks
 * and the insert are one transaction.
 */
export async function assignArtifactSuite(
  handle: DatabaseHandle,
  artifactId: string,
  suiteId: string,
): Promise<ArtifactSuiteOutcome> {
  return withTransaction(handle, async (db) => {
    const artifact = await db
      .select({ id: artifacts.id })
      .from(artifacts)
      .where(eq(artifacts.id, artifactId))
      .get();
    if (!artifact) return { status: 'missing-artifact' };
    const suite = await assignmentSuite(db, suiteId);
    if (suite === undefined) return { status: 'missing-suite' };
    const inserted = await db
      .insert(artifactBenchmarkAssignments)
      .values({ artifactId, suiteId, createdAt: nowIso() })
      .onConflictDoNothing()
      .returning({ suiteId: artifactBenchmarkAssignments.suiteId });
    return { status: inserted.length ? 'assigned' : 'already-assigned', suite };
  });
}

/** Removes an assignment made in the UI or by a CLI run. Runs and results are kept. */
export async function unassignArtifactSuite(
  handle: DatabaseHandle,
  artifactId: string,
  suiteId: string,
): Promise<ArtifactSuiteOutcome> {
  return withTransaction(handle, async (db) => {
    const artifact = await db
      .select({ id: artifacts.id })
      .from(artifacts)
      .where(eq(artifacts.id, artifactId))
      .get();
    if (!artifact) return { status: 'missing-artifact' };
    const suite = await assignmentSuite(db, suiteId);
    if (suite === undefined) return { status: 'missing-suite' };
    const deleted = await db
      .delete(artifactBenchmarkAssignments)
      .where(
        and(
          eq(artifactBenchmarkAssignments.artifactId, artifactId),
          eq(artifactBenchmarkAssignments.suiteId, suiteId),
        ),
      )
      .returning({ suiteId: artifactBenchmarkAssignments.suiteId });
    return { status: deleted.length ? 'unassigned' : 'not-assigned', suite };
  });
}

function assignmentSuite(db: Database, suiteId: string): Promise<AssignmentSuite | undefined> {
  return db
    .select({ name: benchmarkSuites.name, slug: benchmarkSuites.slug, nameShared: suiteNameShared })
    .from(benchmarkSuites)
    .where(eq(benchmarkSuites.id, suiteId))
    .get();
}

export interface LatestEvaluation {
  runId: string;
  verdict: string | null;
  status: string;
  delta: number | null;
  candidateOutcome: string | null;
  candidateScore: number | null;
  baselineScore: number | null;
  agentAdapterId: string;
  finishedAt: string | null;
  startedAt: string;
}

/** A category assigned to an artifact; archived ones stay assigned (SPEC-124 A8). */
export interface ArtifactCategory {
  id: string;
  slug: string;
  name: string;
  archived: boolean;
  /** Another category shows the same chip text, so the chip adds the slug (issue 227, K5). */
  chipShared: boolean;
}

function toArtifactCategory(row: {
  id: string;
  slug: string;
  name: string;
  archivedAt: string | null;
  chipShared: boolean;
}): ArtifactCategory {
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    archived: row.archivedAt !== null,
    chipShared: row.chipShared,
  };
}

/** Orders assigned categories: active first, then by name. */
const assignedCategoryOrder = [sql`${categories.archivedAt} is not null`, categories.name];

export interface ArtifactListItem {
  id: string;
  slug: string;
  name: string;
  type: ArtifactType;
  description: string | null;
  /** `artifacts.format`: the chosen version's format, like `type` (issue 260, SPEC-126 §11.6 J2). */
  format: string | null;
  /** The highest version number, not necessarily the one `format` comes from. */
  latestVersion: number | null;
  /** Active categories first, then archived ones, each by name (SPEC-124 §8.2). */
  categories: ArtifactCategory[];
  /** Repositories with at least one active occurrence, ordered by name (FR-101-10). */
  repositories: { id: string; name: string }[];
  /** Active occurrences across all repositories (a path found in several places counts each). */
  occurrenceCount: number;
  /** No active occurrence anywhere (SPEC-125 FR-125-08, A8): shown as missing. */
  missing: boolean;
  benchmarkCount: number;
  latestEvaluation: LatestEvaluation | null;
  /**
   * Other artifacts with the same stored format (`artifacts.format`, the chosen version's) and
   * exactly the same name, for a format of `POSSIBLE_DUPLICATE_FORMATS` (SPEC-126 FR-126-11,
   * FR-126-12, issue 246); 0 otherwise.
   */
  possibleDuplicates: number;
  /**
   * Another artifact, of any type, has exactly this name, so the list adds the slug (issue 236,
   * decision L2). Wider than `possibleDuplicates`, which needs the same format.
   */
  nameShared: boolean;
}

/**
 * Formats whose same-named artifacts are possible duplicates (SPEC-126 FR-126-11, A3, §11.4 G14):
 * the formats rule 3 can link. The format alone decides, so a skill without a frontmatter `name`
 * (named after its directory) is flagged too, and nothing is parsed on read.
 */
export const POSSIBLE_DUPLICATE_FORMATS: readonly ArtifactFormat[] = [
  'skill-md',
  'cursor-rule',
  'claude-rule',
  'copilot-path-instructions',
];

/** At most this many possible duplicates are listed on an artifact page (SPEC-126 FR-126-13). */
export const MAX_LISTED_DUPLICATES = 20;

/** Another artifact with the same name and format (SPEC-126 FR-126-13, §8.3). */
export interface PossibleDuplicate {
  id: string;
  slug: string;
  name: string;
  /** Active occurrences across all repositories; 0 when it is missing (§11.4 G13). */
  activeOccurrences: number;
  /** Repositories with at least one active occurrence, ordered by name (§11.4 G8, FR-101-10). */
  repositories: { id: string; name: string }[];
  /**
   * Its chosen version's `content_hash` (`artifacts.source_version_id`, FR-126-07) equals this
   * artifact's chosen version's; false when either has none (FR-126-13, issue 260).
   */
  sameContent: boolean;
}

/**
 * The key of a possible-duplicate group: the stored format (the chosen version's, FR-126-07) and
 * the exact name (FR-126-11, issue 246). The type is the format's type, so it is not part of it.
 */
function duplicateKey(format: string, name: string): string {
  return `${format}\u0000${name}`;
}

/** The others in an artifact's possible-duplicate group (FR-126-12); 0 outside any group. */
function otherDuplicates(
  groups: ReadonlyMap<string, number>,
  artifact: { format: string | null; name: string },
): number {
  const size =
    artifact.format === null ? undefined : groups.get(duplicateKey(artifact.format, artifact.name));
  return size === undefined ? 0 : size - 1;
}

/**
 * The size of every group of two or more artifacts with the same stored format among
 * `POSSIBLE_DUPLICATE_FORMATS` and the same name (FR-126-11), keyed by `duplicateKey`. One grouped
 * statement over all artifacts that reads only the covering `artifacts_format_name_idx`
 * (NFR-126-02, issue 246), whatever the list's filters: a duplicate may be filtered out of the
 * list and still count.
 */
async function possibleDuplicateGroups(db: Database): Promise<Map<string, number>> {
  const groups = await db
    .select({ format: artifacts.format, name: artifacts.name, size: count() })
    .from(artifacts)
    .where(inArray(artifacts.format, [...POSSIBLE_DUPLICATE_FORMATS]))
    .groupBy(artifacts.format, artifacts.name)
    .having(gt(count(), 1));
  // The filter excludes a null format; the type cannot say so.
  return new Map(groups.map((g) => [duplicateKey(g.format as string, g.name), g.size]));
}

/**
 * The other artifacts of `artifact`'s possible-duplicate group (FR-126-13): at most
 * `MAX_LISTED_DUPLICATES`, oldest first (`created_at`, then `id`), with the total. A stored
 * format outside `POSSIBLE_DUPLICATE_FORMATS`, or none (no version), has none. The group is keyed
 * on the stored format (issue 246); `sameContent` compares the chosen versions, the ones
 * `artifacts.source_version_id` names (issue 260), so the content compared is the content the
 * group was formed by.
 */
async function readPossibleDuplicates(
  db: Database,
  artifact: { id: string; format: string | null; name: string },
  chosen: { contentHash: string } | undefined,
): Promise<{ items: PossibleDuplicate[]; total: number }> {
  const format = artifact.format;
  if (format === null || !(POSSIBLE_DUPLICATE_FORMATS as readonly string[]).includes(format)) {
    return { items: [], total: 0 };
  }
  // Seeks `artifacts_format_name_idx` (NFR-126-02).
  const sameGroup = and(
    eq(artifacts.format, format),
    eq(artifacts.name, artifact.name),
    ne(artifacts.id, artifact.id),
  );
  const listed = await db
    .select({
      id: artifacts.id,
      slug: artifacts.slug,
      name: artifacts.name,
      contentHash: artifactVersions.contentHash,
      total: sql<number>`count(*) over ()`,
    })
    .from(artifacts)
    // Left: the list counts the group from `artifacts` alone, so a row without a version counts.
    .leftJoin(artifactVersions, eq(artifactVersions.id, artifacts.sourceVersionId))
    .where(sameGroup)
    .orderBy(artifacts.createdAt, artifacts.id)
    .limit(MAX_LISTED_DUPLICATES);
  const [first] = listed;
  if (!first) return { items: [], total: 0 };
  // Every listed row carries the size of the whole group (a window over the unlimited result).
  const total = first.total;
  const active = await db
    .select({
      artifactId: artifactOccurrences.artifactId,
      repositoryId: repositories.id,
      repositoryName: repositories.name,
    })
    .from(artifactOccurrences)
    .innerJoin(repositories, eq(artifactOccurrences.repositoryId, repositories.id))
    .where(
      and(
        inArray(
          artifactOccurrences.artifactId,
          listed.map((row) => row.id),
        ),
        eq(artifactOccurrences.status, 'active'),
      ),
    )
    .orderBy(repositories.name, repositories.id);
  const items = listed.map((row) => {
    const found = active.filter((occurrence) => occurrence.artifactId === row.id);
    return {
      id: row.id,
      slug: row.slug,
      name: row.name,
      activeOccurrences: found.length,
      repositories: [
        ...new Map(
          found.map((o) => [o.repositoryId, { id: o.repositoryId, name: o.repositoryName }]),
        ).values(),
      ],
      sameContent: row.contentHash !== null && row.contentHash === chosen?.contentHash,
    };
  });
  return { items, total };
}

export const ARTIFACT_LIFECYCLES = ['active', 'missing', 'all'] as const;
/** Which artifacts the list shows by their occurrences (SPEC-129 Q4): active ones by default. */
export type ArtifactLifecycle = (typeof ARTIFACT_LIFECYCLES)[number];

/**
 * Filters of the artifacts list (SPEC-101 FR-101-11 subset, SPEC-129). Every field is optional and
 * they combine with AND. Values are compared exactly, except `q`, a case-insensitive substring
 * (`listSearch`).
 */
export interface ArtifactListFilter {
  q?: string;
  type?: ArtifactType;
  /** A category slug: artifacts assigned to that category. */
  category?: string;
  /**
   * A repository id: artifacts with an occurrence in that repository, an active one under the
   * default lifecycle, active or removed under `missing` and `all` (SPEC-129 Q4).
   */
  repository?: string;
  /** `artifacts.format`, the chosen version's format. */
  format?: ArtifactFormat;
  /** One tag, compared exactly. */
  tag?: string;
  /** The display status of the latest run; `not-tested` includes artifacts without a run. */
  status?: DisplayStatus;
  /**
   * Absent means `active`: at least one active occurrence. `missing`: none (SPEC-125 A8); `all`:
   * either.
   */
  lifecycle?: ArtifactLifecycle;
}

export const ARTIFACT_LIST_SORTS = ['name', 'type', 'score', 'delta', 'evaluated'] as const;
export type ArtifactListSort = (typeof ARTIFACT_LIST_SORTS)[number];
export type ArtifactListDirection = 'asc' | 'desc';

/** How the list is ordered and which page is shown; never part of the bulk action (SPEC-129). */
export interface ArtifactListView {
  sort?: ArtifactListSort;
  dir?: ArtifactListDirection;
  /** 1-based; clamped to the last page. */
  page?: number;
}

/** Rows per page of the artifacts list (SPEC-101 FR-101-11, SPEC-129 Q6). */
export const ARTIFACT_LIST_PAGE_SIZE = 50;

export interface ArtifactListPage {
  items: ArtifactListItem[];
  /** Every match, on all pages. */
  total: number;
  /** The page shown, after clamping to `1..pageCount`. */
  page: number;
  /** At least 1, also for an empty list. */
  pageCount: number;
  /** The page asked for, so the caller can tell the user it was clamped. */
  requestedPage: number;
}

/** The default direction of each sort key: text ascending, numbers and dates newest first. */
export function defaultListDirection(sort: ArtifactListSort): ArtifactListDirection {
  return sort === 'name' || sort === 'type' ? 'asc' : 'desc';
}

interface RunSummaryShape {
  candidateOutcome?: string | null;
  baseline?: { meanScore?: number | null };
  candidate?: { meanScore?: number | null };
  delta?: number | null;
}

function toLatestEvaluation(run: typeof benchmarkRuns.$inferSelect): LatestEvaluation {
  const summary = (run.summary ?? {}) as RunSummaryShape;
  return {
    runId: run.id,
    verdict: run.verdict,
    status: run.status,
    delta: summary.delta ?? null,
    candidateOutcome: summary.candidateOutcome ?? null,
    candidateScore: summary.candidate?.meanScore ?? null,
    baselineScore: summary.baseline?.meanScore ?? null,
    agentAdapterId: run.agentAdapterId,
    finishedAt: run.finishedAt,
    startedAt: run.startedAt,
  };
}

/** The values of an artifact's latest run the list filters and sorts by (SPEC-129). */
interface LatestRunKeys {
  runId: string;
  status: DisplayStatus;
  score: number | null;
  delta: number | null;
  /** When the run finished, or started when it has not: the "Last evaluation" column. */
  evaluatedAt: string;
}

/**
 * The latest run of each artifact (of `artifactIds`, or of every artifact), keyed by artifact id.
 * "Latest" has one definition, `started_at` then run id, both descending, so the run a filter or
 * sort used is the run the row shows on a tied timestamp. Only the summary fields the list needs
 * are read, via `json_extract`, not the whole summary.
 */
async function latestRunKeys(
  db: Database,
  artifactIds: readonly string[] | null,
): Promise<Map<string, LatestRunKeys>> {
  const ranked = db
    .select({
      runId: sql<string>`${benchmarkRuns.id}`.as('run_id'),
      artifactId: sql<string>`${artifactVersions.artifactId}`.as('ranked_artifact_id'),
      status: sql<string>`${benchmarkRuns.status}`.as('run_status'),
      verdict: sql<string | null>`${benchmarkRuns.verdict}`.as('run_verdict'),
      outcome: sql<string | null>`json_extract(${benchmarkRuns.summary}, '$.candidateOutcome')`.as(
        'run_outcome',
      ),
      score: sql<number | null>`json_extract(${benchmarkRuns.summary}, '$.candidate.meanScore')`.as(
        'run_score',
      ),
      delta: sql<number | null>`json_extract(${benchmarkRuns.summary}, '$.delta')`.as('run_delta'),
      evaluatedAt:
        sql<string>`coalesce(${benchmarkRuns.finishedAt}, ${benchmarkRuns.startedAt})`.as(
          'run_evaluated_at',
        ),
      rank: sql<number>`row_number() over (partition by ${artifactVersions.artifactId} order by ${benchmarkRuns.startedAt} desc, ${benchmarkRuns.id} desc)`.as(
        'run_rank',
      ),
    })
    .from(benchmarkRuns)
    .innerJoin(artifactVersions, eq(benchmarkRuns.artifactVersionId, artifactVersions.id))
    .where(artifactIds ? inArray(artifactVersions.artifactId, [...artifactIds]) : undefined)
    .as('ranked_runs');
  const rows = await db.select().from(ranked).where(eq(ranked.rank, 1));
  const result = new Map<string, LatestRunKeys>();
  for (const row of rows) {
    result.set(row.artifactId, {
      runId: row.runId,
      status: runDisplayStatus({
        status: row.status,
        verdict: row.verdict,
        summary: { candidateOutcome: row.outcome },
      }),
      score: row.score,
      delta: row.delta,
      evaluatedAt: row.evaluatedAt,
    });
  }
  return result;
}

/** The shortest query the trigram index can match, in code points (SPEC-129 Q2). */
export const MIN_CONTENT_SEARCH_LENGTH = 3;

/**
 * A control character (U+0000 to U+001F, U+007F to U+009F): never part of a search (SPEC-129
 * §Edge Cases), as tags never hold one.
 */
const CONTROL_CHARACTER = /\p{Cc}/u;

/**
 * How the list searches for `q` (SPEC-129 Q2, ADR-0016): from `MIN_CONTENT_SEARCH_LENGTH` code
 * points through `artifact_search` (name, slug, description, tags and the chosen version's
 * files), as one quoted FTS5 string so its operators are literal text; below that, name, slug,
 * description and tags in JavaScript (`toLowerCase` folding), without content. A query with a
 * control character is refused: FTS5 ends a query at U+0000, and the index separates tags and
 * files with a line feed, so a query without one never matches across two of them.
 */
function listSearch(
  filter: ArtifactListFilter,
): { kind: 'none' } | { kind: 'index'; match: string } | { kind: 'text'; folded: string } {
  if (filter.q !== undefined && CONTROL_CHARACTER.test(filter.q)) {
    throw new RangeError('The artifacts list search must not contain control characters');
  }
  const q = filter.q?.trim() ?? '';
  if (q === '') return { kind: 'none' };
  if ([...q].length >= MIN_CONTENT_SEARCH_LENGTH) {
    return { kind: 'index', match: `"${q.replaceAll('"', '""')}"` };
  }
  return { kind: 'text', folded: q.toLowerCase() };
}

/** A short query's match: name, slug, description or one tag, folded with `toLowerCase`. */
function matchesShortQuery(
  row: { name: string; slug: string; description: string | null; tags: string[] },
  folded: string,
): boolean {
  return [row.name, row.slug, row.description ?? '', ...row.tags].some((text) =>
    text.toLowerCase().includes(folded),
  );
}

/**
 * The SQL conditions of the artifacts list (every filter but `q`), shared by `listArtifacts` and
 * `listArtifactIds` so the bulk category action recomputes exactly the list the page showed
 * (SPEC-124 §8.2).
 */
function listConditions(db: Database, filter: ArtifactListFilter): SQL[] {
  const conditions: SQL[] = [];
  if (filter.type) conditions.push(eq(artifacts.type, filter.type));
  if (filter.category) {
    conditions.push(
      exists(
        db
          .select({ one: sql`1` })
          .from(artifactCategories)
          .innerJoin(categories, eq(artifactCategories.categoryId, categories.id))
          .where(
            and(
              eq(artifactCategories.artifactId, artifacts.id),
              eq(categories.slug, filter.category),
            ),
          ),
      ),
    );
  }
  const lifecycle = filter.lifecycle ?? 'active';
  if (filter.repository) {
    conditions.push(
      exists(
        db
          .select({ one: sql`1` })
          .from(artifactOccurrences)
          .where(
            and(
              eq(artifactOccurrences.artifactId, artifacts.id),
              eq(artifactOccurrences.repositoryId, filter.repository),
              // Under `missing` and `all` a removed occurrence there counts (SPEC-129 Q4).
              lifecycle === 'active' ? eq(artifactOccurrences.status, 'active') : undefined,
            ),
          ),
      ),
    );
  }
  if (lifecycle !== 'all') {
    const active = db
      .select({ one: sql`1` })
      .from(artifactOccurrences)
      .where(
        and(
          eq(artifactOccurrences.artifactId, artifacts.id),
          eq(artifactOccurrences.status, 'active'),
        ),
      );
    conditions.push(lifecycle === 'active' ? exists(active) : notExists(active));
  }
  if (filter.format) conditions.push(eq(artifacts.format, filter.format));
  if (filter.tag !== undefined) {
    conditions.push(
      sql`exists (select 1 from json_each(${artifacts.tags}) where value = ${filter.tag})`,
    );
  }
  return conditions;
}

/** What the list sorts, filters and pages on, for one matching artifact (SPEC-129). */
interface ListKey {
  id: string;
  name: string;
  type: string;
  run: LatestRunKeys | null;
}

/** Where a batch of `matchingListKeys` starts and how many artifact rows it reads. */
interface ListKeyBatch {
  /** After this row in the order name, then id; absent for the first batch. */
  after?: { id: string; name: string };
  limit: number;
}

/**
 * The one definition of "the artifacts the list shows" (SPEC-129): `listArtifacts`, and through
 * `collectListedIds` the bulk category action, both read it. It applies the SQL conditions and a
 * search through the index, then a short `q` and `status` in JavaScript, and attaches each
 * artifact's latest run. Without `batch` it reads every
 * match; with one, at most `batch.limit` artifact rows after `batch.after`, and `next` is where
 * the following batch starts (the last row read, before the JavaScript filters), absent after the
 * last batch. A batch attaches runs only when a filter needs them: the bulk path reads ids only.
 */
async function matchingListKeys(
  db: Database,
  filter: ArtifactListFilter,
  batch?: ListKeyBatch,
): Promise<{ keys: ListKey[]; next: { id: string; name: string } | undefined }> {
  const after = batch?.after
    ? or(
        gt(artifacts.name, batch.after.name),
        and(eq(artifacts.name, batch.after.name), gt(artifacts.id, batch.after.id)),
      )
    : undefined;
  const search = listSearch(filter);
  const indexed =
    search.kind === 'index'
      ? sql`${artifacts}.rowid in (select rowid from artifact_search where artifact_search match ${search.match})`
      : undefined;
  const query = db
    .select({
      id: artifacts.id,
      name: artifacts.name,
      slug: artifacts.slug,
      type: artifacts.type,
      description: artifacts.description,
      tags: artifacts.tags,
    })
    .from(artifacts)
    .where(and(...listConditions(db, filter), indexed, after))
    .orderBy(artifacts.name, artifacts.id);
  const rows = batch ? await query.limit(batch.limit) : await query;
  const matching =
    search.kind === 'text' ? rows.filter((row) => matchesShortQuery(row, search.folded)) : rows;
  // A batch (the bulk path) reads runs only for the status filter, and only for its own rows.
  const runs =
    !batch || filter.status
      ? await latestRunKeys(db, batch ? matching.map((row) => row.id) : null)
      : new Map<string, LatestRunKeys>();
  const keys = matching
    .map((row) => ({ id: row.id, name: row.name, type: row.type, run: runs.get(row.id) ?? null }))
    .filter((key) => !filter.status || (key.run?.status ?? 'not-tested') === filter.status);
  return { keys, next: batch && rows.length === batch.limit ? rows.at(-1) : undefined };
}

/** Binary order, as SQLite's default collation orders the list today. */
function compareText(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

/**
 * The value a key is sorted by, `null` when it has none. A run without a score or delta, or no
 * run at all, has none (SPEC-129: empty values sort last in both directions).
 */
function sortValue(key: ListKey, sort: ArtifactListSort): string | number | null {
  switch (sort) {
    case 'name':
      return key.name;
    case 'type':
      return key.type;
    case 'score':
      return key.run?.score ?? null;
    case 'delta':
      return key.run?.delta ?? null;
    case 'evaluated':
      return key.run?.evaluatedAt ?? null;
  }
}

/** A total order: the sort key in `dir` with empty values last, then name, then id. */
function compareListKeys(
  sort: ArtifactListSort,
  dir: ArtifactListDirection,
): (a: ListKey, b: ListKey) => number {
  const sign = dir === 'asc' ? 1 : -1;
  return (a, b) => {
    const left = sortValue(a, sort);
    const right = sortValue(b, sort);
    if (left !== right) {
      if (left === null) return 1;
      if (right === null) return -1;
      const order =
        typeof left === 'number' && typeof right === 'number'
          ? left - right
          : compareText(String(left), String(right));
      if (order !== 0) return sign * order;
    }
    return compareText(a.name, b.name) || compareText(a.id, b.id);
  };
}

/**
 * One page of the artifacts list (SPEC-101 FR-101-11, SPEC-129): every artifact `filter`
 * matches, ordered by `view` (name ascending by default), `ARTIFACT_LIST_PAGE_SIZE` per page. Only
 * the shown page is hydrated with versions, categories, occurrences and its latest run. A page past
 * the last shows the last page. Read it in one `withReadTransaction` with `listArtifactIds` when
 * both describe one page.
 */
export async function listArtifacts(
  db: Database,
  filter: ArtifactListFilter = {},
  view: ArtifactListView = {},
): Promise<ArtifactListPage> {
  const sort = view.sort ?? 'name';
  const dir = view.dir ?? defaultListDirection(sort);
  const { keys } = await matchingListKeys(db, filter);
  keys.sort(compareListKeys(sort, dir));
  const total = keys.length;
  const pageCount = Math.max(1, Math.ceil(total / ARTIFACT_LIST_PAGE_SIZE));
  const requestedPage = view.page ?? 1;
  const page = Math.min(Math.max(1, requestedPage), pageCount);
  const shown = keys.slice((page - 1) * ARTIFACT_LIST_PAGE_SIZE, page * ARTIFACT_LIST_PAGE_SIZE);
  return { items: await hydrateListItems(db, shown), total, page, pageCount, requestedPage };
}

/** The rows of one page, in the order of `keys`. */
async function hydrateListItems(db: Database, keys: ListKey[]): Promise<ArtifactListItem[]> {
  const ids = keys.map((key) => key.id);
  if (ids.length === 0) return [];
  const rows = await db
    .select({ ...getTableColumns(artifacts), nameShared: artifactNameShared })
    .from(artifacts)
    .where(inArray(artifacts.id, ids));
  // In the keys' order; every id is in `rows`, read in the same snapshot as the keys.
  const position = new Map(ids.map((id, index) => [id, index]));
  rows.sort((a, b) => Number(position.get(a.id)) - Number(position.get(b.id)));

  const versions = await db
    .select({
      artifactId: artifactVersions.artifactId,
      version: artifactVersions.version,
    })
    .from(artifactVersions)
    .where(inArray(artifactVersions.artifactId, ids))
    .orderBy(desc(artifactVersions.version));
  const cats = await db
    .select({
      artifactId: artifactCategories.artifactId,
      id: categories.id,
      slug: categories.slug,
      name: categories.name,
      archivedAt: categories.archivedAt,
      chipShared: categoryChipShared,
    })
    .from(artifactCategories)
    .innerJoin(categories, eq(artifactCategories.categoryId, categories.id))
    .where(inArray(artifactCategories.artifactId, ids))
    .orderBy(...assignedCategoryOrder);
  const occurrences = await db
    .select({
      artifactId: artifactOccurrences.artifactId,
      repositoryId: repositories.id,
      name: repositories.name,
    })
    .from(artifactOccurrences)
    .innerJoin(repositories, eq(artifactOccurrences.repositoryId, repositories.id))
    .where(
      and(inArray(artifactOccurrences.artifactId, ids), eq(artifactOccurrences.status, 'active')),
    )
    .orderBy(repositories.name, repositories.id);
  const assignments = await db
    .select({ artifactId: artifactBenchmarkAssignments.artifactId })
    .from(artifactBenchmarkAssignments)
    .where(inArray(artifactBenchmarkAssignments.artifactId, ids));
  // The run each key was filtered and sorted by, never a re-derived "latest" (SPEC-129).
  const runIds = keys.flatMap((key) => (key.run ? [key.run.runId] : []));
  const runs =
    runIds.length === 0
      ? []
      : await db.select().from(benchmarkRuns).where(inArray(benchmarkRuns.id, runIds));
  const runById = new Map(runs.map((run) => [run.id, toLatestEvaluation(run)]));
  const runIdOf = new Map(keys.flatMap((key) => (key.run ? [[key.id, key.run.runId]] : [])));
  const duplicateGroups = await possibleDuplicateGroups(db);

  // Grouped once, so building the rows is linear in the number of related rows (NFR-101-01).
  const byArtifact = <T extends { artifactId: string }>(items: T[]) => {
    const groups = new Map<string, T[]>();
    for (const item of items) {
      const group = groups.get(item.artifactId);
      if (group) group.push(item);
      else groups.set(item.artifactId, [item]);
    }
    return (id: string): T[] => groups.get(id) ?? [];
  };
  const versionsOf = byArtifact(versions);
  const categoriesOf = byArtifact(cats);
  const occurrencesOf = byArtifact(occurrences);
  const assignmentsOf = byArtifact(assignments);

  return rows.map((row) => {
    const latestVersion = versionsOf(row.id)[0];
    const found = occurrencesOf(row.id);
    return {
      id: row.id,
      slug: row.slug,
      name: row.name,
      type: row.type,
      description: row.description,
      // The chosen version's format, like `type` (issue 260, SPEC-126 §11.6 J2).
      format: row.format,
      latestVersion: latestVersion?.version ?? null,
      categories: categoriesOf(row.id).map(toArtifactCategory),
      repositories: [
        ...new Map(
          found.map((o) => [o.repositoryId, { id: o.repositoryId, name: o.name }]),
        ).values(),
      ],
      occurrenceCount: found.length,
      missing: found.length === 0,
      benchmarkCount: assignmentsOf(row.id).length,
      latestEvaluation: runById.get(runIdOf.get(row.id) ?? '') ?? null,
      possibleDuplicates: otherDuplicates(duplicateGroups, row),
      nameShared: row.nameShared,
    };
  });
}

/** Rows read per query while collecting listed ids, so the bulk path's memory stays bounded. */
const LISTED_ID_BATCH_SIZE = 1_000;

/**
 * The first `keep` ids the list matches for `filter`, ordered by name, then id, and whether it
 * matches more. Reads `matchingListKeys` in keyset batches ordered by name and id, so at most
 * `keep` ids and one batch of rows are held at a time (SPEC-124 §8.2). The order is the
 * fingerprint's, never the page's sort: the bulk action covers every page in any order.
 */
async function collectListedIds(
  db: Database,
  filter: ArtifactListFilter,
  keep: number,
): Promise<{ ids: string[]; more: boolean }> {
  const ids: string[] = [];
  let after: { id: string; name: string } | undefined;
  for (;;) {
    const { keys, next } = await matchingListKeys(db, filter, {
      after,
      limit: LISTED_ID_BATCH_SIZE,
    });
    for (const key of keys) {
      if (ids.length === keep) return { ids, more: true };
      ids.push(key.id);
    }
    if (!next) return { ids, more: false };
    after = next;
  }
}

/**
 * The ids `listArtifacts(db, filter)` matches on all its pages, ordered by name, then id, without
 * loading versions, runs and occurrences (SPEC-124 §8.2): the bulk category action recomputes the
 * list with it.
 */
export async function listArtifactIds(
  db: Database,
  filter: ArtifactListFilter = {},
): Promise<string[]> {
  return (await collectListedIds(db, filter, Number.POSITIVE_INFINITY)).ids;
}

/** The most artifacts one bulk category change acts on (SPEC-124 A16, NFR-106-01 sizing). */
export const MAX_BULK_CATEGORY_ARTIFACTS = 10_000;
/** Ids per `IN (…)` list of a bulk write, far below SQLite's bound-variable limit (32,766). */
const BULK_WRITE_BATCH_SIZE = 500;

export type BulkCategoryMode = 'assign' | 'remove';

export interface SetCategoryForListedArtifactsInput {
  categoryId: string;
  mode: BulkCategoryMode;
  /** The filters the page listed with, re-parsed on the server. */
  filter: ArtifactListFilter;
  /** `idListFingerprint` of the ids the page listed. */
  listFingerprint: string;
  /** Defaults to `MAX_BULK_CATEGORY_ARTIFACTS`; injectable for tests (SPEC-124 §15). */
  limit?: number;
}

export type SetCategoryForListedArtifactsOutcome =
  | { status: 'done'; changed: number; unchanged: number; category: CategoryRef }
  | { status: 'list-changed'; actualCount: number }
  | { status: 'category-archived'; category: CategoryRef }
  | { status: 'category-not-found' }
  | { status: 'too-many'; actualCount: number; limit: number };

function batches(ids: readonly string[]): string[][] {
  const result: string[][] = [];
  for (let start = 0; start < ids.length; start += BULK_WRITE_BATCH_SIZE) {
    result.push(ids.slice(start, start + BULK_WRITE_BATCH_SIZE));
  }
  return result;
}

/** Assigns an active category to the listed artifacts; returns how many were newly assigned. */
async function insertListedAssignments(
  db: Database,
  categoryId: string,
  ids: readonly string[],
): Promise<number> {
  const createdAt = nowIso();
  let changed = 0;
  for (const batch of batches(ids)) {
    const inserted = await db
      .insert(artifactCategories)
      .select(
        db
          .select({
            artifactId: sql<string>`${artifacts.id}`.as('artifact_id'),
            categoryId: sql<string>`${categories.id}`.as('category_id'),
            createdAt: sql<string>`${createdAt}`.as('created_at'),
          })
          .from(artifacts)
          .innerJoin(categories, eq(categories.id, categoryId))
          .where(and(inArray(artifacts.id, batch), isNull(categories.archivedAt))),
      )
      .onConflictDoNothing()
      .returning({ artifactId: artifactCategories.artifactId });
    changed += inserted.length;
  }
  return changed;
}

/** Removes a category from the listed artifacts; returns how many had it. */
async function deleteListedAssignments(
  db: Database,
  categoryId: string,
  ids: readonly string[],
): Promise<number> {
  let changed = 0;
  for (const batch of batches(ids)) {
    const removed = await db
      .delete(artifactCategories)
      .where(
        and(
          eq(artifactCategories.categoryId, categoryId),
          inArray(artifactCategories.artifactId, batch),
        ),
      )
      .returning({ artifactId: artifactCategories.artifactId });
    changed += removed.length;
  }
  return changed;
}

/**
 * Assigns or removes one active category for every artifact `filter` lists (SPEC-124 FR-124-13,
 * §8.2, D33). One `withTransaction` (`BEGIN IMMEDIATE`) recomputes the list with the shared list
 * conditions, then refuses, in this order: a list whose fingerprint differs from the one the page
 * posted, an unknown or archived category (both modes), more than `limit` artifacts. Otherwise it
 * inserts (`ON CONFLICT DO NOTHING`) or deletes in batches and counts the rows changed. Any
 * refusal, and any error, writes nothing. No artifact id comes from the browser.
 *
 * At most `limit + 1` ids are kept under the write lock: a list with even more cannot match a
 * page that offered the action (the page hides it above the limit, D28), so it is `list-changed`,
 * and its count is read after the transaction, outside the lock.
 */
export async function setCategoryForListedArtifacts(
  handle: DatabaseHandle,
  input: SetCategoryForListedArtifactsInput,
): Promise<SetCategoryForListedArtifactsOutcome> {
  const { categoryId, mode, filter, listFingerprint, limit = MAX_BULK_CATEGORY_ARTIFACTS } = input;
  const outcome = await withTransaction(
    handle,
    async (db): Promise<SetCategoryForListedArtifactsOutcome | null> => {
      const listed = await collectListedIds(db, filter, limit + 1);
      if (listed.more) return null;
      const { ids } = listed;
      // The page never offers the action on an empty list (D28), so an empty one has changed.
      if (ids.length === 0 || idListFingerprint(ids) !== listFingerprint) {
        return { status: 'list-changed', actualCount: ids.length };
      }
      const category = await readCategoryRef(db, categoryId);
      if (!category) return { status: 'category-not-found' };
      if (category.archived) return { status: 'category-archived', category };
      if (ids.length > limit) return { status: 'too-many', actualCount: ids.length, limit };
      const changed =
        mode === 'assign'
          ? await insertListedAssignments(db, categoryId, ids)
          : await deleteListedAssignments(db, categoryId, ids);
      // Read inside the write transaction, the category is the same after the write as before.
      return { status: 'done', changed, unchanged: ids.length - changed, category };
    },
  );
  return (
    outcome ?? {
      status: 'list-changed',
      actualCount: (await listArtifactIds(handle.db, filter)).length,
    }
  );
}

/** Whether the registry holds any artifact (the list's empty state). */
export async function hasArtifacts(db: Database): Promise<boolean> {
  return (await db.select({ id: artifacts.id }).from(artifacts).limit(1).get()) !== undefined;
}

export async function getArtifactDetail(db: Database, artifactId: string) {
  const artifact = await db.select().from(artifacts).where(eq(artifacts.id, artifactId)).get();
  if (!artifact) return null;
  const versions = await db
    .select()
    .from(artifactVersions)
    .where(eq(artifactVersions.artifactId, artifactId))
    .orderBy(desc(artifactVersions.version));
  // The repositories the versions were first seen in (FR-103-15). A version keeps its
  // provenance after its occurrence moves or disappears, so these are not the occurrences'.
  const sourceRepositories = await db
    .selectDistinct({
      id: repositories.id,
      name: repositories.name,
      provider: repositories.provider,
    })
    .from(artifactVersions)
    .innerJoin(repositories, eq(artifactVersions.sourceRepositoryId, repositories.id))
    .where(eq(artifactVersions.artifactId, artifactId))
    .orderBy(repositories.name, repositories.id);
  // Each occurrence with the number of the version it holds (SPEC-126 UD-3): copies diverge.
  const occurrences = await db
    .select({
      occurrence: artifactOccurrences,
      repository: repositories,
      version: artifactVersions.version,
    })
    .from(artifactOccurrences)
    .innerJoin(repositories, eq(artifactOccurrences.repositoryId, repositories.id))
    .innerJoin(artifactVersions, eq(artifactVersions.id, artifactOccurrences.latestVersionId))
    .where(eq(artifactOccurrences.artifactId, artifactId))
    .orderBy(repositories.name, repositories.id, artifactOccurrences.path);
  const cats = await db
    .select({
      id: categories.id,
      slug: categories.slug,
      name: categories.name,
      archivedAt: categories.archivedAt,
      chipShared: categoryChipShared,
    })
    .from(artifactCategories)
    .innerJoin(categories, eq(artifactCategories.categoryId, categories.id))
    .where(eq(artifactCategories.artifactId, artifactId))
    .orderBy(...assignedCategoryOrder);
  const suites = await db
    .select({
      id: benchmarkSuites.id,
      slug: benchmarkSuites.slug,
      name: benchmarkSuites.name,
      /** Another suite has the name; the suite link's name adds the ID (issue 227). */
      nameShared: suiteNameShared,
    })
    .from(artifactBenchmarkAssignments)
    .innerJoin(benchmarkSuites, eq(artifactBenchmarkAssignments.suiteId, benchmarkSuites.id))
    .where(eq(artifactBenchmarkAssignments.artifactId, artifactId));
  const versionIds = versions.map((v) => v.id);
  const runs =
    versionIds.length === 0
      ? []
      : await db
          .select({
            run: benchmarkRuns,
            artifactVersion: artifactVersions.version,
          })
          .from(benchmarkRuns)
          .innerJoin(artifactVersions, eq(benchmarkRuns.artifactVersionId, artifactVersions.id))
          .where(inArray(benchmarkRuns.artifactVersionId, versionIds))
          .orderBy(desc(benchmarkRuns.startedAt));
  // Missing: no active occurrence (SPEC-125 FR-125-08, A8). Last found: the latest `last_seen_at`
  // of its occurrences (ISO strings order as dates), or null when none is left.
  const missing = !occurrences.some(({ occurrence }) => occurrence.status === 'active');
  let lastFoundAt: string | null = null;
  if (missing) {
    for (const { occurrence } of occurrences) {
      if (lastFoundAt === null || occurrence.lastSeenAt > lastFoundAt) {
        lastFoundAt = occurrence.lastSeenAt;
      }
    }
  }
  const possibleDuplicates = await readPossibleDuplicates(
    db,
    artifact,
    versions.find((version) => version.id === artifact.sourceVersionId),
  );
  return {
    artifact,
    missing,
    lastFoundAt,
    possibleDuplicates,
    versions,
    sourceRepositories,
    occurrences,
    categories: cats.map(toArtifactCategory),
    suites,
    evaluations: runs.map((r) => ({
      ...toLatestEvaluation(r.run),
      artifactVersion: r.artifactVersion,
    })),
  };
}

export type ArtifactDetail = NonNullable<Awaited<ReturnType<typeof getArtifactDetail>>>;

/** The last segment of a repository-relative path, or null for the repository root. */
function folderOf(path: string | null): string | null {
  return path ? posix.basename(path) : null;
}

/**
 * The folder a skill version without a frontmatter `name` is installed in and named after
 * (SPEC-203 §4.1, issue 245). The repository's own agent sees the folder of the current
 * occurrence, so this is the basename of the path of the artifact's representative active
 * occurrence (`compareRepresentative`, the one that names the artifact). A folder rename creates
 * no version (FR-103-09), so the version's own `source_path` is only the fallback (no active
 * occurrence, or one at the repository root); null when neither names a folder, and the adapter
 * then uses the slug.
 */
async function skillFolderName(
  db: Database,
  artifactId: string,
  sourcePath: string | null,
): Promise<string | null> {
  const occurrences = await db
    .select({
      id: artifactOccurrences.id,
      path: artifactOccurrences.path,
      createdAt: artifactOccurrences.createdAt,
      version: artifactVersions.version,
    })
    .from(artifactOccurrences)
    .innerJoin(artifactVersions, eq(artifactVersions.id, artifactOccurrences.latestVersionId))
    .where(
      and(eq(artifactOccurrences.artifactId, artifactId), eq(artifactOccurrences.status, 'active')),
    );
  const [chosen] = occurrences.sort(compareRepresentative);
  return (chosen ? folderOf(chosen.path) : null) ?? folderOf(sourcePath);
}

/**
 * Loads one exact artifact version as agent adapters install it. Its `type` is the type of the
 * version's format, not the artifact's current type (SPEC-118 FR-118-25, SPEC-103 FR-103-16), and
 * for a `skill-md` version `folderName` is the folder of SPEC-203 §4.1
 * (`skillFolderName`; null for every other format). The CLI plan and the runner both load bundles
 * through this function, so both resolve the same name for the same repository state.
 */
export async function getArtifactBundle(
  db: Database,
  versionId: string,
): Promise<ArtifactBundle | null> {
  const row = await db
    .select({ version: artifactVersions, artifact: artifacts })
    .from(artifactVersions)
    .innerJoin(artifacts, eq(artifactVersions.artifactId, artifacts.id))
    .where(eq(artifactVersions.id, versionId))
    .get();
  if (!row) return null;
  const format = row.version.format as ArtifactFormat;
  return {
    artifactId: row.artifact.id,
    versionId: row.version.id,
    slug: row.artifact.slug,
    name: row.artifact.name,
    // The bundled version's own type: an artifact may hold versions of two formats (N2).
    type: artifactTypeOf(row.version),
    format,
    contentHash: row.version.contentHash,
    files: row.version.files,
    folderName:
      format === 'skill-md'
        ? await skillFolderName(db, row.artifact.id, row.version.sourcePath)
        : null,
  };
}

export async function getLatestArtifactVersionId(
  db: Database,
  artifactId: string,
): Promise<string | null> {
  const row = await db
    .select({ id: artifactVersions.id })
    .from(artifactVersions)
    .where(eq(artifactVersions.artifactId, artifactId))
    .orderBy(desc(artifactVersions.version))
    .limit(1)
    .get();
  return row?.id ?? null;
}

/** Closest artifacts (or newest versions) named when a reference matches none (FR-118-22). */
export const ARTIFACT_REF_SUGGESTIONS = 5;

export type ArtifactRefErrorCode = 'artifact-not-found' | 'version-not-found';

/** A `--artifact <ref>` (and `--version <n>`) that names nothing (SPEC-118 FR-118-22). */
export class ArtifactRefError extends Error {
  override name = 'ArtifactRefError';
  constructor(
    readonly code: ArtifactRefErrorCode,
    message: string,
    /** Closest artifact slugs, or the artifact's version numbers (newest first). */
    readonly candidates: string[],
  ) {
    super(message);
  }
}

export interface ResolvedArtifactRef {
  artifact: { id: string; slug: string; name: string; type: ArtifactType };
  version: { id: string; version: number; format: string; contentHash: string };
  /** How many versions the artifact has; `--baseline vN` needs at least two. */
  versionCount: number;
}

/** `%` and `_` are LIKE wildcards; `\` escapes them (and itself). */
function likePattern(text: string): string {
  return `%${text.replace(/[\\%_]/g, (character) => `\\${character}`)}%`;
}

/**
 * Resolves an artifact reference for the CLI (SPEC-118 FR-118-22): an artifact id, else a slug
 * (both are unique, and the id wins when one artifact's id is another's slug). `version` selects a
 * version number; without it the latest version is chosen. Throws {@link ArtifactRefError} with
 * the closest slugs (substring of slug or name) or the newest version numbers, at most
 * {@link ARTIFACT_REF_SUGGESTIONS} each.
 */
export async function resolveArtifactRef(
  db: Database,
  ref: string,
  version?: number,
): Promise<ResolvedArtifactRef> {
  const columns = {
    id: artifacts.id,
    slug: artifacts.slug,
    name: artifacts.name,
    type: artifacts.type,
  };
  const artifact =
    (await db.select(columns).from(artifacts).where(eq(artifacts.id, ref)).get()) ??
    (await db.select(columns).from(artifacts).where(eq(artifacts.slug, ref)).get());
  if (!artifact) {
    const pattern = likePattern(ref.toLowerCase());
    const close = await db
      .select({ slug: artifacts.slug })
      .from(artifacts)
      .where(
        or(
          sql`lower(${artifacts.slug}) like ${pattern} escape '\\'`,
          sql`lower(${artifacts.name}) like ${pattern} escape '\\'`,
        ),
      )
      .orderBy(artifacts.slug)
      .limit(ARTIFACT_REF_SUGGESTIONS);
    throw new ArtifactRefError(
      'artifact-not-found',
      `No artifact has the id or slug "${ref}".`,
      close.map((row) => row.slug),
    );
  }
  const versions = await db
    .select({
      id: artifactVersions.id,
      version: artifactVersions.version,
      format: artifactVersions.format,
      contentHash: artifactVersions.contentHash,
    })
    .from(artifactVersions)
    .where(eq(artifactVersions.artifactId, artifact.id))
    .orderBy(desc(artifactVersions.version));
  const chosen =
    version === undefined ? versions[0] : versions.find((row) => row.version === version);
  if (!chosen) {
    throw new ArtifactRefError(
      'version-not-found',
      version === undefined
        ? `Artifact "${artifact.slug}" has no versions.`
        : `Artifact "${artifact.slug}" has no version ${version}.`,
      versions.slice(0, ARTIFACT_REF_SUGGESTIONS).map((row) => `v${row.version}`),
    );
  }
  return { artifact, version: chosen, versionCount: versions.length };
}
