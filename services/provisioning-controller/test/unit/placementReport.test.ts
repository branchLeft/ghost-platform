import {
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  EXIT,
  MAX_REPORT_TENANTS,
  StatusClaims,
  buildPlacementReport,
  reportText,
  runCli,
  writePlacementReport,
  type EntryClaim,
  type EntryReply,
  type EntryTransport,
  type PlacementReport,
  type RecordedApproval,
  type RegisterEntry,
  type StateRecord,
} from '../../src/index.js';
import { APPROVAL, ENTRY, MemoryStore } from '../support/doubles.js';
import { Workdir } from '../support/workdir.js';

let work: Workdir;
beforeEach(async () => {
  work = await Workdir.create();
});
afterEach(async () => {
  await work.remove();
});

const CLAIM: EntryClaim = { uid: 30004, portA: 40012, portB: 40013, portHealth: 40014 };
const DEPARTURE: RecordedApproval = {
  ...APPROVAL,
  approvalId: 'DEPART_PLACEHOLDER',
  scopes: ['departure'],
};
const finished = (approvalId: string): StateRecord => ({
  at: '2026-12-12T00:00:00Z',
  approvalId,
  event: 'run-complete',
});

interface Rig {
  readonly state: MemoryStore;
  readonly asked: string[];
  inputs(over?: {
    approvals?: readonly RecordedApproval[];
    entries?: readonly RegisterEntry[];
    claim?: (slot: string) => EntryClaim | null | Error;
  }): Parameters<typeof buildPlacementReport>[0];
}

const rig = (): Rig => {
  const state = new MemoryStore();
  const asked: string[] = [];
  return {
    state,
    asked,
    inputs: (over = {}) => ({
      state,
      approvals: {
        find: async (id) =>
          (over.approvals ?? [APPROVAL, DEPARTURE]).find((a) => a.approvalId === id),
      },
      register: {
        read: async (id) => (over.entries ?? [ENTRY]).find((e) => e.tenantId === id),
      },
      claims: {
        claimOf: async (slot) => {
          asked.push(slot);
          const answer = over.claim === undefined ? CLAIM : over.claim(slot);
          if (answer instanceof Error) throw answer;
          return answer;
        },
      },
    }),
  };
};

describe('the placement report', () => {
  it('holds the slot, port and uid the host claimed, for a tenant whose onboarding run is complete', async () => {
    const r = rig();
    r.state.records.push(finished(APPROVAL.approvalId));
    const { report, unread } = await buildPlacementReport(r.inputs());
    expect(report).toEqual({
      version: 1,
      tenants: [{ tenantId: ENTRY.tenantId, slot: ENTRY.appHostSlot, port: 40012, uid: 30004 }],
    });
    expect(unread).toBe(0);
    // The host's own number, not the register's: the entry's earlier numbers are 20001.
    expect(JSON.stringify(report)).not.toContain('20001');
  });

  it('leaves out a run that is not complete, a departure, an unknown approval and a slot the host never claimed', async () => {
    const stopped = rig();
    stopped.state.records.push({ ...finished(APPROVAL.approvalId), event: 'run-halted' });
    expect((await buildPlacementReport(stopped.inputs())).report.tenants).toEqual([]);
    expect(stopped.asked).toEqual([]);

    const departed = rig();
    departed.state.records.push(finished(DEPARTURE.approvalId), finished('UNKNOWN_PLACEHOLDER'));
    expect((await buildPlacementReport(departed.inputs())).report.tenants).toEqual([]);
    expect(departed.asked).toEqual([]);

    const unclaimed = rig();
    unclaimed.state.records.push(finished(APPROVAL.approvalId));
    const none = await buildPlacementReport(unclaimed.inputs({ claim: () => null }));
    expect(none.report.tenants).toEqual([]);
    expect(none.unread).toBe(0);
  });

  it('counts a tenant whose host could not be asked, and still reports the others', async () => {
    const other: RegisterEntry = { ...ENTRY, tenantId: 'OTHER_TENANT', appHostSlot: 'OTHER_SLOT' };
    const otherApproval: RecordedApproval = {
      ...APPROVAL,
      approvalId: 'OTHER_APPROVAL',
      tenantId: other.tenantId,
    };
    const r = rig();
    r.state.records.push(finished(APPROVAL.approvalId), finished(otherApproval.approvalId));
    const { report, unread } = await buildPlacementReport(
      r.inputs({
        approvals: [APPROVAL, otherApproval],
        entries: [ENTRY, other],
        claim: (slot) => (slot === ENTRY.appHostSlot ? new Error('HOST_DOWN') : CLAIM),
      })
    );
    expect(unread).toBe(1);
    expect(report.tenants.map((t) => t.slot)).toEqual(['OTHER_SLOT']);
  });

  it('names a tenant once, however many of its approvals ran to completion', async () => {
    const again: RecordedApproval = { ...APPROVAL, approvalId: 'AGAIN_PLACEHOLDER' };
    const r = rig();
    r.state.records.push(finished(APPROVAL.approvalId), finished(again.approvalId));
    const { report } = await buildPlacementReport(r.inputs({ approvals: [APPROVAL, again] }));
    expect(report.tenants).toHaveLength(1);
    expect(r.asked).toEqual([ENTRY.appHostSlot]);
  });

  it('refuses to hold more tenants than the recorder will read', async () => {
    const many = Array.from({ length: MAX_REPORT_TENANTS + 1 }, (_, i) => i);
    const approvals = many.map((i): RecordedApproval => ({
      ...APPROVAL,
      approvalId: `A${String(i)}`,
      tenantId: `T${String(i)}`,
    }));
    const entries = many.map((i): RegisterEntry => ({
      ...ENTRY,
      tenantId: `T${String(i)}`,
      appHostSlot: `S${String(i)}`,
    }));
    const r = rig();
    r.state.records.push(...approvals.map((a) => finished(a.approvalId)));
    await expect(buildPlacementReport(r.inputs({ approvals, entries }))).rejects.toThrow(
      'more tenants'
    );
  });
});

describe('StatusClaims: the claim is read with the status verb and no other', () => {
  const statusReply = (lines: string[]): EntryReply => ({
    code: 0,
    stdout: lines.join('\n') + '\n',
    stderr: '',
  });
  const CLAIMED = [
    'claimed-here=yes',
    'uid=30004',
    'port_a=40012',
    'port_b=40013',
    'port_health=40014',
    'volumes=yes',
    'secrets=yes',
    'stack=yes',
    'enabled=yes',
    'slot=yes',
  ];

  it('sends only status, and returns the claim, or null for a slug the host never claimed', async () => {
    const verbs: string[] = [];
    const transport: EntryTransport = {
      send: async (verb, slug) => {
        verbs.push(`${verb} ${slug}`);
        return slug === 'claimed'
          ? statusReply(CLAIMED)
          : statusReply([
              'claimed-here=no',
              'volumes=no',
              'secrets=no',
              'stack=no',
              'enabled=no',
              'slot=no',
            ]);
      },
    };
    const claims = new StatusClaims(transport);
    expect(await claims.claimOf('claimed')).toEqual(CLAIM);
    expect(await claims.claimOf('free')).toBeNull();
    expect(verbs).toEqual(['status claimed', 'status free']);
  });

  it('throws on a host that answers with anything but done, or with text that is not a status', async () => {
    await expect(
      new StatusClaims({
        send: async () => ({ code: 1, stdout: '', stderr: 'refused: x' }),
      }).claimOf('a')
    ).rejects.toThrow('status failed');
    await expect(
      new StatusClaims({ send: async () => statusReply(['nothing useful']) }).claimOf('a')
    ).rejects.toThrow();
  });
});

describe('writePlacementReport', () => {
  const report: PlacementReport = {
    version: 1,
    tenants: [{ tenantId: 'T', slot: 'S', port: 40012, uid: 30004 }],
  };

  it('writes the file private to its owner, whole, and does not rewrite the same bytes', async () => {
    const file = work.path('state/placement.json');
    expect(await writePlacementReport(file, reportText(report))).toBe(true);
    const info = await lstat(file);
    expect(info.mode & 0o777).toBe(0o600);
    expect(info.uid).toBe(process.getuid?.());
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual(report);
    const before = info.mtimeMs;
    expect(await writePlacementReport(file, reportText(report))).toBe(false);
    expect((await lstat(file)).mtimeMs).toBe(before);
    expect(await readdir(work.path('state'))).toEqual(['placement.json']);
  });

  it('replaces the file by a rename: a reader that had it open still reads the old report whole', async () => {
    const file = work.path('state/placement.json');
    await writePlacementReport(file, reportText(report));
    const inodeBefore = (await lstat(file)).ino;
    const reader = await open(file, 'r');
    try {
      const next: PlacementReport = {
        version: 1,
        tenants: [{ tenantId: 'N', slot: 'SN', port: 40008, uid: 30002 }],
      };
      expect(await writePlacementReport(file, reportText(next))).toBe(true);
      // Written in place, the open handle would read the new bytes (or half of them); renamed over,
      // it holds the old file untouched and the path holds a new one.
      expect((await reader.readFile('utf8')).toString()).toBe(reportText(report));
      expect((await lstat(file)).ino).not.toBe(inodeBefore);
      expect(await readFile(file, 'utf8')).toBe(reportText(next));
    } finally {
      await reader.close();
    }
  });

  it('replaces a link at the path with a file, never writing through it', async () => {
    const target = work.path('elsewhere');
    await writeFile(target, 'KEEP');
    await mkdir(work.path('state'), { recursive: true });
    await symlink(target, work.path('state/placement.json'));
    await writePlacementReport(work.path('state/placement.json'), reportText(report));
    expect(await readFile(target, 'utf8')).toBe('KEEP');
    expect((await lstat(work.path('state/placement.json'))).isSymbolicLink()).toBe(false);
  });

  it('leaves the old file whole when a run is killed before its rename, and clears the leftover once it is stale', async () => {
    const file = work.path('state/placement.json');
    await writePlacementReport(file, reportText(report));
    // A killed run: half a file under a temporary name beside the real one.
    const leftover = `${file}.tmp-deadbeef`;
    await writeFile(leftover, '{"version":1,"ten');
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual(report);

    const next: PlacementReport = { version: 1, tenants: [] };
    await writePlacementReport(file, reportText(next));
    expect(await readdir(work.path('state'))).toContain('placement.json.tmp-deadbeef');
    await utimes(leftover, new Date(0), new Date(0));
    await writePlacementReport(file, reportText(report));
    expect(await readdir(work.path('state'))).toEqual(['placement.json']);
  });

  it('two writers at once leave one complete file, one of the two', async () => {
    const file = work.path('state/placement.json');
    const a: PlacementReport = {
      version: 1,
      tenants: [{ tenantId: 'A', slot: 'SA', port: 40000, uid: 30000 }],
    };
    const b: PlacementReport = {
      version: 1,
      tenants: [{ tenantId: 'B', slot: 'SB', port: 40004, uid: 30001 }],
    };
    await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        writePlacementReport(file, reportText(i % 2 === 0 ? a : b))
      )
    );
    const text = await readFile(file, 'utf8');
    expect([reportText(a), reportText(b)]).toContain(text);
    expect(await readdir(work.path('state'))).toEqual(['placement.json']);
  });
});

describe('runCli --report-placement', () => {
  const run = async (
    args: readonly string[]
  ): Promise<{ code: number; stdout: string[]; stderr: string[] }> => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const code = await runCli(args, {
      stdout: (l) => stdout.push(l),
      stderr: (l) => stderr.push(l),
      env: { PATH: process.env['PATH'] },
    });
    return { code, stdout, stderr };
  };

  it('takes the configuration and nothing else', async () => {
    const config = await work.deployment();
    expect((await run(['--config', config, '--report-placement', '--approval-id', 'X'])).code).toBe(
      EXIT.usage
    );
    expect((await run(['--report-placement'])).code).toBe(EXIT.usage);
  });

  it('is refused for a deployment with no app host to ask, and writes no file', async () => {
    const config = await work.deployment();
    const outcome = await run(['--config', config, '--report-placement']);
    expect(outcome.code).toBe(EXIT.usage);
    expect(outcome.stderr.join('')).toContain('no app host');
    expect(await readdir(work.dir)).not.toContain('placement.json');
  });
});
