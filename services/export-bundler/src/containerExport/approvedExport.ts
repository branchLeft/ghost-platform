/**
 * The approved export of a demo: the bundle is read from the demo's own running container (no login,
 * no break-glass token, no scratch copy, no colour), encrypted only to the approval's recipient.
 *
 * The approval is the host's: shared-infra's export_entry.py checks the owner's approval document
 * and passes its values as the `--approval-*` flags. This module never reads the owner's record, so
 * its gate trusts exactly those flags; the program inside the container still checks the gate
 * against the container's own identity before it reads anything.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { assertAgeRecipient } from '../ageEncryption.js';
import type { AuditRecorder } from '../auditLog.js';
import { collectExtensions, type MediaConfig, type MediaTreeConfig } from '../extensions.js';
import { bundle, type ExportResult } from '../exportRunner.js';
import type { MediaProbe } from '../mediaManifest.js';
import { createContainerMediaSource } from '../mediaSource.js';
import { parseSupportGrant, type SupportGrant } from '../supportGrant.js';
import { createContainerExportClient, dockerExecRunner, type ApprovalGate } from './client.js';
import type { ApprovalBinding } from './approval.js';
import { mediaBaseUrlOf } from '../tenantConfig.js';

const execFileAsync = promisify(execFile);
const CONTENT_DIR = '/var/lib/ghost/content';

/** A refusal by name, raised before anything is read from the container. */
export class ApprovedExportRefusedError extends Error {
  constructor(readonly reason: string) {
    super(`refused: ${reason}; nothing was read from the container`);
    this.name = 'ApprovedExportRefusedError';
  }
}

/** The part of `docker inspect` output this module reads. */
export interface InspectedContainer {
  readonly Name: string;
  readonly Config: {
    readonly Image: string;
    readonly User?: string;
    readonly Env?: string[];
    readonly Labels?: Readonly<Record<string, string>>;
  };
  readonly Mounts?: readonly { readonly Name?: string; readonly Destination: string }[];
  readonly NetworkSettings?: {
    readonly Ports?: Readonly<Record<string, readonly { readonly HostPort: string }[] | null>>;
  };
}

export interface DemoContainer {
  readonly name: string;
  readonly image: string;
  readonly user: string;
  readonly volume: string;
  readonly env: Readonly<Record<string, string>>;
  /** The host ports this container publishes. */
  readonly ports: readonly number[];
}

function publishedPorts(c: InspectedContainer): number[] {
  const ports: number[] = [];
  for (const bindings of Object.values(c.NetworkSettings?.Ports ?? {})) {
    for (const binding of bindings ?? []) ports.push(Number(binding.HostPort));
  }
  return ports;
}

function envOf(entries: readonly string[] | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const entry of entries ?? []) {
    const at = entry.indexOf('=');
    if (at > 0) out[entry.slice(0, at)] = entry.slice(at + 1);
  }
  return out;
}

/** The live colour the host read from the broker's slot record: its published port and its colour. */
export interface LiveColour {
  readonly port: number;
  readonly colour: string;
  /** The hostname the broker's record holds for this slot's current customer. */
  readonly hostname: string;
}

/** The host part of a container's own public address, or `undefined` when it has none. */
function hostOf(url: string | undefined): string | undefined {
  if (url === undefined) return undefined;
  try {
    return new URL(url).hostname;
  } catch {
    return undefined;
  }
}

/**
 * The one running container of the approved demo that publishes the live colour's port. The demo's
 * slug comes from its environment; the port and colour come from the broker's slot record, which
 * the host read and checked against the approval. The container's compose service must be
 * `ghost-<colour>`. Zero containers, or more than one, are refused; so is a service that does not
 * match the colour.
 */
export function pickDemoContainer(
  inspected: readonly InspectedContainer[],
  binding: ApprovalBinding,
  live: LiveColour
): DemoContainer {
  // The compose project render-core gives the approved slug, the name the broker renders under.
  // render-core's stackName returns the slug unchanged (render-core/src/naming.ts), so the slug is the project.
  const project = binding.demoSlot;
  const matches: DemoContainer[] = [];
  for (const c of inspected) {
    const env = envOf(c.Config.Env);
    if (env.BRANCHLEFT_DEMO_SLUG !== binding.demoSlot) continue;
    const ports = publishedPorts(c);
    if (!ports.includes(live.port)) continue;
    const content = (c.Mounts ?? []).find((m) => m.Destination === CONTENT_DIR);
    if (content?.Name === undefined || content.Name === '')
      throw new ApprovedExportRefusedError('no-content-volume');
    if (c.Config.Labels?.['com.docker.compose.project'] !== project) continue;
    // Every customer of a slot shares the slot's name, project and port; the hostname is what differs.
    if (hostOf(env.url) !== live.hostname) continue;
    if (c.Config.Labels?.['com.docker.compose.service'] !== `ghost-${live.colour}`)
      throw new ApprovedExportRefusedError('service-not-colour');
    matches.push({
      name: c.Name.replace(/^\//, ''),
      image: c.Config.Image,
      user: c.Config.User ?? '',
      volume: content.Name,
      env,
      ports,
    });
  }
  if (matches.length === 0) throw new ApprovedExportRefusedError('no-demo-container');
  if (matches.length > 1) throw new ApprovedExportRefusedError('ambiguous-demo-container');
  return matches[0]!;
}

/** Every running container, inspected, in one docker call each. */
export async function inspectRunning(dockerCommand: string): Promise<InspectedContainer[]> {
  const ps = await execFileAsync(dockerCommand, ['ps', '-q', '--no-trunc']);
  const ids = ps.stdout.split('\n').filter((id) => id.trim() !== '');
  if (ids.length === 0) return [];
  const inspect = await execFileAsync(dockerCommand, ['inspect', ...ids], { maxBuffer: 64 << 20 });
  return JSON.parse(inspect.stdout) as InspectedContainer[];
}

export interface ApprovedExportDeps {
  readonly dockerCommand: string;
  /** The compiled in-container program, sent to `node` on the container's standard input. */
  readonly program: string;
  readonly mediaProbe: MediaProbe;
  readonly auditLog: AuditRecorder;
  readonly nowIso: () => string;
  readonly ageCommand?: string;
}

export interface ApprovedExportRequest {
  readonly approval: ApprovalBinding;
  readonly grant: SupportGrant;
  readonly requestedBy: string;
  readonly deliveredTo: string;
  readonly destDir: string;
  readonly erasureDate: string;
  readonly carryMediaFiles: boolean;
  readonly uploadCeilingBytes: number;
  /** The live colour from the slot record the host read: picks the container. */
  readonly live: LiveColour;
}

/**
 * Runs one approved export and returns the same result a break-glass export returns: an archive
 * encrypted to the approval's recipient, a manifest and the audit entry.
 *
 * Raises:
 *   ApprovedExportRefusedError: no demo container has the approved identity, or more than one does.
 */
export async function runApprovedExport(
  deps: ApprovedExportDeps,
  request: ApprovedExportRequest
): Promise<ExportResult> {
  const grant = parseSupportGrant(request.grant.lane, request.grant.reference);
  if (grant.lane !== 'consented') throw new ApprovedExportRefusedError('grant-not-consented');
  assertAgeRecipient(request.approval.recipientKey);
  const container = pickDemoContainer(
    await inspectRunning(deps.dockerCommand),
    request.approval,
    request.live
  );
  const gate: ApprovalGate = {
    verify: async (binding) => {
      if (
        binding.demoSlot !== request.approval.demoSlot ||
        binding.demoId !== request.approval.demoId ||
        binding.promotionId !== request.approval.promotionId ||
        binding.attemptId !== request.approval.attemptId ||
        binding.recipientKey !== request.approval.recipientKey
      )
        throw new ApprovedExportRefusedError('binding-mismatch');
    },
  };
  const client = createContainerExportClient({
    grant,
    approval: gate,
    binding: request.approval,
    run: dockerExecRunner(container.name),
    program: deps.program,
  });
  const mediaTree: MediaTreeConfig | undefined = request.carryMediaFiles
    ? {
        source: createContainerMediaSource(
          {
            runId: `promo-${request.approval.attemptId}`,
            image: container.image,
            user: container.user,
            volume: container.volume,
          },
          { dockerCommand: deps.dockerCommand }
        ),
        uploadCeilingBytes: request.uploadCeilingBytes,
      }
    : undefined;
  // The demo's own object-storage media address, from its own environment (null when it has none).
  const media: MediaConfig = {
    baseUrl: mediaBaseUrlOf(container.env),
    erasureDate: request.erasureDate,
  };

  const contentAndSettings = await client.fetchContentAndSettings('');
  const postAnalytics = await client.fetchPostAnalytics('');
  const extensions = await collectExtensions({
    client,
    mediaProbe: deps.mediaProbe,
    baseUrl: '',
    tenantId: request.approval.demoSlot,
    media,
    ...(mediaTree === undefined ? {} : { mediaTree }),
    nowSeconds: Math.floor(Date.parse(deps.nowIso()) / 1000),
    contentJson: contentAndSettings.body.toString('utf8'),
    // A promotion carries a demo's comments as a count only: no text, status or author.
    commentsAsCount: true,
  });
  return bundle(
    { nowIso: deps.nowIso, auditLog: deps.auditLog, ageCommand: deps.ageCommand },
    {
      tenantId: request.approval.demoSlot,
      requestedBy: request.requestedBy,
      deliveredTo: request.deliveredTo,
      destDir: request.destDir,
      ageRecipient: request.approval.recipientKey,
      supportIdentity: `approved-export:${request.approval.promotionId}`,
    },
    grant,
    contentAndSettings,
    postAnalytics,
    extensions
  );
}
