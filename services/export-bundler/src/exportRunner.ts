import { createHash } from 'node:crypto';
import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { isMediaEntryName, MEDIA_ENTRY_PREFIX } from './entryNames.js';
import type { DrainFlag } from './drainFlag.js';
import type { DrainFlagStore } from './drainFlagStore.js';
import { assertDrained } from './drainGate.js';
import type { ContainerRunner } from './containerRunner.js';
import type { ExportFile, GhostExportClient } from './ghostExportClient.js';
import type { GhostProbe } from './ghostProbe.js';
import { waitUntilHealthy } from './ghostProbe.js';
import {
  activeThemeOf,
  buildManifest,
  sidecarOf,
  type ExportManifest,
  type ManifestEntry,
} from './manifest.js';
import {
  collectExtensions,
  type ExtensionOutcome,
  type MediaConfig,
  type MediaTreeConfig,
} from './extensions.js';
import type { MediaProbe } from './mediaManifest.js';
import { writeEncryptedArchive, writeManifestSidecar } from './archive.js';
import type { AuditRecorder } from './auditLog.js';
import { assertAgeRecipient, recipientFingerprint } from './ageEncryption.js';
import {
  assertColourOnScratch,
  pointAtScratch,
  type DatabaseTarget,
  type ScratchDatabase,
} from './scratchDatabase.js';
import {
  assertIsSupportRole,
  assertSupportAccountActive,
  parseSupportGrant,
  SupportAccountNotActiveError,
  type SupportAccountStatusReader,
  type SupportGrant,
} from './supportGrant.js';

export interface ExportRunnerDeps {
  readonly drainFlags: DrainFlagStore;
  readonly readDrainFlag: (colourId: string) => DrainFlag;
  readonly supportAccount: SupportAccountStatusReader;
  /** The run's own copy of the tenant's database; the colour runs against nothing else. */
  readonly scratch: ScratchDatabase;
  readonly containerRunner: ContainerRunner;
  readonly probe: GhostProbe;
  readonly exportClient: GhostExportClient;
  /** Checks that a referenced media object exists before a link to it is signed. */
  readonly mediaProbe: MediaProbe;
  readonly auditLog: AuditRecorder;
  readonly nowIso: () => string;
  readonly healthTimeoutMs: number;
  readonly healthPollIntervalMs: number;
  /** The `age` binary; tests point it elsewhere. */
  readonly ageCommand?: string;
}

/**
 * Deliberately carries no subscription state, no billing status and no
 * "is the tenant's live colour up" field -- LLD-8 §08b: "it must work when
 * the relationship has ended badly... the export path cannot be gated
 * behind an active subscription or a running Ghost." What it does carry is
 * the support grant the export runs under, and the tenant's own `age`
 * recipient.
 */
export interface ExportRequest {
  readonly tenantId: string;
  readonly requestedBy: string;
  readonly deliveredTo: string;
  readonly colourId: string;
  readonly destDir: string;
  readonly grant: SupportGrant;
  /** From the tenant's rendered break-glass config (tenantConfig.ts), never typed by the operator. */
  readonly supportIdentity: string;
  /** The descriptor's `backup.encryptionRecipient`, bound in tenantConfig.ts. */
  readonly ageRecipient: string;
  /**
   * The colour's environment before its database is pointed at the copy:
   * the tenant's own, with colourIsolation.ts's overrides applied.
   */
  readonly colourBaseEnv: Readonly<Record<string, string>>;
  /** The tenant's live database, which the colour must never be pointed at. */
  readonly liveDatabase: DatabaseTarget;
  /** Where this tenant's media is served from, and how links to it are signed. */
  readonly media: MediaConfig;
  /**
   * Set for a demo slot: where its served media tree is read from. The live
   * demo's Ghost can still write to the volume, so the read is a snapshot.
   */
  readonly mediaTree?: MediaTreeConfig;
}

export interface ExportResult {
  readonly archivePath: string;
  readonly manifestPath: string;
  readonly archiveSha256: string;
  readonly manifest: ExportManifest;
  /** Present only when a teardown step failed after the archive was written. */
  readonly cleanupErrors?: readonly unknown[];
}

/**
 * Raised by the CLI, after it has printed the result, when the export itself
 * succeeded but a teardown step (colour, scratch copy, drain flag) failed: the
 * archive, manifest and audit entry exist, and so does a leftover resource.
 */
export class ExportCleanupError extends Error {
  constructor(
    readonly result: ExportResult,
    readonly cleanupErrors: readonly unknown[]
  ) {
    super(`the export succeeded but ${describeCleanupErrors(cleanupErrors)}`);
    this.name = 'ExportCleanupError';
  }
}

const CLEANUP_ERRORS = 'cleanupErrors';

/**
 * Teardown failures attached to the error that failed the export, in
 * teardown order; empty when there are none. The export's own error is
 * still the one thrown: a cleanup failure never replaces it.
 */
export function cleanupErrorsOf(err: unknown): readonly unknown[] {
  if (typeof err !== 'object' || err === null) return [];
  const attached = (err as Record<string, unknown>)[CLEANUP_ERRORS];
  return Array.isArray(attached) ? (attached as unknown[]) : [];
}

/** `name: message` for each failure, for a log line. */
export function describeCleanupErrors(errors: readonly unknown[]): string {
  const parts = errors.map((e) => (e instanceof Error ? `${e.name}: ${e.message}` : String(e)));
  return `${parts.length === 1 ? 'a cleanup step' : `${parts.length} cleanup steps`} failed (${parts.join('; ')})`;
}

/** Teardown steps run to the end, each on its own, and the failures are kept for the caller. */
class CleanupFailures {
  readonly errors: unknown[] = [];
  async attempt(step: () => Promise<void>): Promise<void> {
    try {
      await step();
    } catch (err) {
      this.errors.push(err);
    }
  }
}

function withCleanupErrors(err: unknown, errors: readonly unknown[]): unknown {
  if (errors.length === 0) return err;
  if (typeof err === 'object' && err !== null) {
    try {
      Object.defineProperty(err, CLEANUP_ERRORS, {
        value: [...cleanupErrorsOf(err), ...errors],
        writable: true,
        configurable: true,
        enumerable: false,
      });
      return err;
    } catch {
      // A frozen or sealed error cannot carry the field: fall through.
    }
  }
  // Not an object, or one that cannot be written to: keep the original as the
  // first of the aggregate, so it is still what a reader sees first.
  return new AggregateError([err, ...errors], `${String(err)}; ${describeCleanupErrors(errors)}`);
}

export class GhostNeverBecameHealthyError extends Error {
  constructor(colourId: string, timeoutMs: number) {
    super(`Ghost on colour "${colourId}" never answered 200 within ${timeoutMs}ms`);
    this.name = 'GhostNeverBecameHealthyError';
  }
}

const CONTENT_ENTRY = 'content_and_settings.json';
const ANALYTICS_ENTRY = 'post_analytics.csv';

/**
 * The bundler LLD-8 §08b describes, run as a support grant (LLD-5 §05)
 * against a copy of the tenant's database (owner ruling, "the copy"):
 * refuse unless a grant is in force and the support account is active; make
 * the copy; start the tenant's image on a drained colour pointed at the
 * copy, and at nothing else; call Ghost's two existing admin exports; bundle
 * one archive encrypted to the tenant's recipient; record the audit entry.
 * The colour, then the copy, then the drain flag are removed on every exit
 * path -- signals included, through cleanup.ts.
 */
export async function runExport(
  deps: ExportRunnerDeps,
  request: ExportRequest
): Promise<ExportResult> {
  const grant = parseSupportGrant(request.grant.lane, request.grant.reference);
  assertAgeRecipient(request.ageRecipient);
  const { account } = await deps.supportAccount.readPreflight(request.supportIdentity);
  if (account === null) throw new SupportAccountNotActiveError(request.supportIdentity, null);
  assertIsSupportRole(request.supportIdentity, account.roles);
  assertSupportAccountActive(request.supportIdentity, account.status);

  // A new colour always boots drained (LLD-4 §U3b/§U7): the flag is set
  // before anything starts, then re-read rather than trusted, so this
  // function's own refusal path exercises the exact same check a stray
  // live colour would fail.
  await deps.drainFlags.set(request.colourId);
  // A teardown failure is kept, never thrown from where it happens: thrown
  // from a `finally` it would replace the export's own error, or, after a
  // finished export, hide the archive that bundle() had already written and
  // audited. Every step still runs; the failures go to the caller with the
  // outcome instead.
  const cleanup = new CleanupFailures();
  let result: ExportResult;
  try {
    result = await exportOnScratch(deps, request, grant, cleanup);
  } catch (err) {
    await cleanup.attempt(() => deps.drainFlags.clear(request.colourId));
    throw withCleanupErrors(err, cleanup.errors);
  }
  await cleanup.attempt(() => deps.drainFlags.clear(request.colourId));
  return cleanup.errors.length === 0 ? result : { ...result, cleanupErrors: cleanup.errors };
}

async function exportOnScratch(
  deps: ExportRunnerDeps,
  request: ExportRequest,
  grant: SupportGrant,
  cleanup: CleanupFailures
): Promise<ExportResult> {
  assertDrained(deps.readDrainFlag(request.colourId), request.colourId);
  try {
    const copy = await deps.scratch.prepare();
    const colourEnv = pointAtScratch(request.colourBaseEnv, copy);
    // Before the colour exists: a colour pointed at the live database
    // must never boot, because Ghost acts on its database during boot.
    assertColourOnScratch(colourEnv, copy.target, request.liveDatabase);
    const { baseUrl } = await deps.containerRunner.start(colourEnv, {
      network: copy.network,
      volumes: copy.colourVolumes,
    });
    try {
      const healthy = await waitUntilHealthy(
        deps.probe,
        baseUrl,
        deps.healthTimeoutMs,
        deps.healthPollIntervalMs
      );
      if (!healthy) {
        throw new GhostNeverBecameHealthyError(request.colourId, deps.healthTimeoutMs);
      }
      // Again, before any export call, on what Docker says the running
      // colour was actually given.
      assertColourOnScratch(
        await deps.containerRunner.readEnv(),
        copy.target,
        request.liveDatabase
      );

      const [contentAndSettings, postAnalytics] = await Promise.all([
        deps.exportClient.fetchContentAndSettings(baseUrl),
        deps.exportClient.fetchPostAnalytics(baseUrl),
      ]);
      const extensions = await collectExtensions({
        client: deps.exportClient,
        mediaProbe: deps.mediaProbe,
        baseUrl,
        tenantId: request.tenantId,
        media: request.media,
        ...(request.mediaTree === undefined ? {} : { mediaTree: request.mediaTree }),
        nowSeconds: Math.floor(Date.parse(deps.nowIso()) / 1000),
        contentJson: contentAndSettings.body.toString('utf8'),
      });
      return await bundle(deps, request, grant, contentAndSettings, postAnalytics, extensions);
    } finally {
      await cleanup.attempt(() => deps.containerRunner.stop());
    }
  } finally {
    await cleanup.attempt(() => deps.scratch.destroy());
  }
}

/** What bundling needs of the request: shared by the break-glass path and the approved container path. */
export type BundleRequest = Pick<
  ExportRequest,
  'tenantId' | 'requestedBy' | 'deliveredTo' | 'destDir' | 'ageRecipient' | 'supportIdentity'
>;

export async function bundle(
  deps: Pick<ExportRunnerDeps, 'nowIso' | 'auditLog' | 'ageCommand'>,
  request: BundleRequest,
  grant: SupportGrant,
  contentAndSettings: ExportFile,
  postAnalytics: ExportFile,
  extensions: readonly ExtensionOutcome[]
): Promise<ExportResult> {
  const generatedAt = deps.nowIso();
  const extensionFiles = extensions.flatMap((e) => e.files);
  const fingerprint = recipientFingerprint(request.ageRecipient);
  const manifest = buildManifest(
    request.tenantId,
    generatedAt,
    {
      encrypted: true,
      format: 'age',
      recipient: request.ageRecipient,
      recipientFingerprint: fingerprint,
    },
    [
      { name: 'content_and_settings', path: CONTENT_ENTRY },
      { name: 'post_analytics', path: ANALYTICS_ENTRY },
      ...extensionFiles
        .filter((file) => !isMediaEntryName(file.name))
        .map((file): ManifestEntry => ({
          name: file.name.replace(/\.json$/, '').replace(/\.csv$/, '_csv'),
          path: file.name,
        })),
      // One line for the whole tree: a file's name is the tenant's own content,
      // and this list sits beside the archive in the clear.
      ...(extensionFiles.some((file) => isMediaEntryName(file.name))
        ? [{ name: 'media_files', path: MEDIA_ENTRY_PREFIX }]
        : []),
    ],
    extensions.map((e) => e.report),
    undefined,
    extensions.find((e) => e.mediaFiles !== undefined)?.mediaFiles,
    activeThemeOf(contentAndSettings.body.toString('utf8'))
  );
  const manifestJson = JSON.stringify(manifest, null, 2);
  // Beside the archive, readable without the key: counts, never file names.
  const sidecarJson = JSON.stringify(sidecarOf(manifest), null, 2);

  const stem = join(
    request.destDir,
    `${request.tenantId}-export-${generatedAt.replace(/[:.]/g, '')}`
  );
  const archivePath = `${stem}.tar.age`;
  const manifestPath = `${stem}.manifest.json`;
  await writeEncryptedArchive(
    archivePath,
    [
      { name: CONTENT_ENTRY, data: contentAndSettings.body },
      { name: ANALYTICS_ENTRY, data: postAnalytics.body },
      ...extensionFiles,
      { name: 'manifest.json', data: manifestJson },
    ],
    Math.floor(Date.parse(generatedAt) / 1000),
    request.ageRecipient,
    deps.ageCommand
  );
  // An archive without its audit record must not outlive the run: any
  // failure from here on removes both files before it is reported.
  try {
    await writeManifestSidecar(manifestPath, sidecarJson);
    const archiveSha256 = createHash('sha256')
      .update(await readFile(archivePath))
      .digest('hex');
    await deps.auditLog.record({
      tenantId: request.tenantId,
      requestedBy: request.requestedBy,
      occurredAt: generatedAt,
      contents: manifest.included.map((entry) => entry.name),
      complete: manifest.complete,
      deliveredTo: request.deliveredTo,
      grant: { lane: grant.lane, reference: grant.reference },
      supportIdentity: request.supportIdentity,
      encryptedTo: fingerprint,
      archiveSha256,
    });
    return { archivePath, manifestPath, manifest, archiveSha256 };
  } catch (err) {
    await rm(archivePath, { force: true });
    await rm(manifestPath, { force: true });
    throw err;
  }
}
