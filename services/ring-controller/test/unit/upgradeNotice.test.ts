import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createFileNoticeLedger,
  noticeKey,
  PENDING_WORDING,
  sendUpgradeNotice,
  unreplacedPlaceholders,
  type NoticeLedger,
  type NoticeRecord,
  type OutgoingNotice,
  type UpgradeNoticeDependencies,
  type UpgradeNoticeInput,
  type UpgradeNoticeWording,
} from '../../src/upgradeNotice.js';

const WRITTEN: UpgradeNoticeWording = {
  sender: 'notices@example.invalid',
  subject: 'Your site moved from {fromVersion} to {toVersion}',
  text: 'Release notes: {releaseNotesUrl}',
};

const ADMINS = ['admin-one@example.invalid', 'admin-two@example.invalid'];

function memoryLedger(): NoticeLedger & { readonly entries: Map<string, NoticeRecord> } {
  const entries = new Map<string, NoticeRecord>();
  return {
    entries,
    get: async (key) => entries.get(key),
    put: async (key, record) => {
      entries.set(key, record);
    },
  };
}

function input(overrides: Partial<UpgradeNoticeInput> = {}): UpgradeNoticeInput {
  return {
    tenantId: 'tenant-opaque-1',
    fromVersion: 'v6.65.0',
    toVersion: 'v6.66.0',
    moveOutcome: 'succeeded',
    release: { ghostVersion: 'v6.66.0', releaseNotesUrl: 'https://example.invalid/notes' },
    ...overrides,
  };
}

function deps(overrides: Partial<UpgradeNoticeDependencies> = {}): {
  readonly deps: UpgradeNoticeDependencies;
  readonly sent: OutgoingNotice[];
  readonly ledger: ReturnType<typeof memoryLedger>;
} {
  const sent: OutgoingNotice[] = [];
  const ledger = memoryLedger();
  const base: UpgradeNoticeDependencies = {
    adminsOf: async () => ADMINS,
    send: async (notice) => {
      sent.push(notice);
    },
    ledger,
    wording: WRITTEN,
  };
  return { deps: { ...base, ...overrides }, sent, ledger };
}

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

describe('sendUpgradeNotice', () => {
  it('sends one email to each admin naming both versions and the release notes', async () => {
    const { deps: d, sent } = deps();
    const result = await sendUpgradeNotice(input(), d);
    expect(result).toEqual({ kind: 'sent', attempted: 2, failed: 0, recorded: true });
    expect(sent.map((m) => m.to)).toEqual(ADMINS);
    for (const m of sent) {
      expect(m.from).toBe('notices@example.invalid');
      expect(m.subject).toBe('Your site moved from v6.65.0 to v6.66.0');
      expect(m.text).toBe('Release notes: https://example.invalid/notes');
    }
  });

  it('sends nothing when the move did not succeed', async () => {
    for (const moveOutcome of ['failed', 'held'] as const) {
      const adminsOf = vi.fn(async () => ADMINS);
      const { deps: d, sent, ledger } = deps({ adminsOf });
      const result = await sendUpgradeNotice(input({ moveOutcome }), d);
      expect(result).toEqual({ kind: 'not-sent', reason: 'move-not-succeeded' });
      expect(sent).toHaveLength(0);
      expect(adminsOf).not.toHaveBeenCalled();
      expect(ledger.entries.size).toBe(0);
    }
  });

  it('refuses every send while any placeholder is unreplaced, before touching a port', async () => {
    const adminsOf = vi.fn(async () => ADMINS);
    const send = vi.fn(async () => undefined);
    const { deps: d, ledger } = deps({ adminsOf, send, wording: PENDING_WORDING });
    const result = await sendUpgradeNotice(input(), d);
    expect(result).toEqual({ kind: 'refused', reason: 'wording-pending' });
    expect(adminsOf).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(ledger.entries.size).toBe(0);
  });

  it('refuses when only one field is still a placeholder', async () => {
    const { deps: d, sent } = deps({ wording: { ...WRITTEN, subject: 'ALL_CAPS_UPGRADE_NOTICE_SUBJECT' } });
    expect(await sendUpgradeNotice(input(), d)).toEqual({ kind: 'refused', reason: 'wording-pending' });
    expect(sent).toHaveLength(0);
  });

  it('names the unreplaced placeholders and nothing else', () => {
    expect(unreplacedPlaceholders(PENDING_WORDING)).toEqual([
      'ALL_CAPS_UPGRADE_NOTICE_SENDER',
      'ALL_CAPS_UPGRADE_NOTICE_SUBJECT',
      'ALL_CAPS_UPGRADE_NOTICE_BODY',
    ]);
    expect(unreplacedPlaceholders(WRITTEN)).toEqual([]);
  });

  it('refuses a release that is not the version the site moved to', async () => {
    const { deps: d, sent } = deps();
    const result = await sendUpgradeNotice(
      input({ release: { ghostVersion: 'v6.67.0', releaseNotesUrl: 'https://example.invalid/notes' } }),
      d
    );
    expect(result).toEqual({ kind: 'refused', reason: 'release-mismatch' });
    expect(sent).toHaveLength(0);
  });

  it('refuses a release-notes link that is not https', async () => {
    const { deps: d, sent } = deps();
    const result = await sendUpgradeNotice(
      input({ release: { ghostVersion: 'v6.66.0', releaseNotesUrl: 'http://example.invalid/notes' } }),
      d
    );
    expect(result).toEqual({ kind: 'refused', reason: 'invalid-input' });
    expect(sent).toHaveLength(0);
  });

  it('counts a failed send without failing, and records only the count', async () => {
    let calls = 0;
    const send = async (): Promise<void> => {
      calls += 1;
      if (calls === 1) throw new Error('smtp said admin-one@example.invalid is bad');
    };
    const { deps: d, ledger } = deps({ send });
    const result = await sendUpgradeNotice(input(), d);
    expect(result).toEqual({ kind: 'sent', attempted: 2, failed: 1, recorded: true });
    const stored = JSON.stringify([...ledger.entries.entries()]);
    expect(stored).not.toContain('example.invalid');
    expect(stored).not.toContain('admin-one');
  });

  it('never sends twice for the same site and version', async () => {
    const { deps: d, sent, ledger } = deps();
    await sendUpgradeNotice(input(), d);
    const again = await sendUpgradeNotice(input(), d);
    expect(again).toEqual({ kind: 'not-sent', reason: 'already-sent' });
    expect(sent).toHaveLength(2);
    expect([...ledger.entries.keys()]).toEqual([noticeKey('tenant-opaque-1', 'v6.66.0')]);
  });

  it('does not send when the ledger cannot be read', async () => {
    const ledger = memoryLedger();
    ledger.get = async () => {
      throw new Error('disk gone');
    };
    const { deps: d, sent } = deps({ ledger });
    expect(await sendUpgradeNotice(input(), d)).toEqual({ kind: 'hold', reason: 'ledger-unavailable' });
    expect(sent).toHaveLength(0);
  });

  it('does not send when the started entry cannot be written', async () => {
    const ledger = memoryLedger();
    ledger.put = async () => {
      throw new Error('read-only');
    };
    const { deps: d, sent } = deps({ ledger });
    expect(await sendUpgradeNotice(input(), d)).toEqual({ kind: 'hold', reason: 'ledger-unavailable' });
    expect(sent).toHaveLength(0);
  });

  it('holds, sends nothing and records nothing when the admin list cannot be read', async () => {
    const { deps: d, sent, ledger } = deps({
      adminsOf: async () => {
        throw new Error('portal unreachable');
      },
    });
    expect(await sendUpgradeNotice(input(), d)).toEqual({ kind: 'hold', reason: 'lookup-failed' });
    expect(sent).toHaveLength(0);
    expect(ledger.entries.size).toBe(0);
  });

  it('sends nothing to a site with no admin addresses', async () => {
    const { deps: d, sent } = deps({ adminsOf: async () => [] });
    expect(await sendUpgradeNotice(input(), d)).toEqual({ kind: 'not-sent', reason: 'no-recipients' });
    expect(sent).toHaveLength(0);
  });

  it('keeps the move result even when the finished entry cannot be written', async () => {
    const ledger = memoryLedger();
    let puts = 0;
    ledger.put = async (key, record) => {
      puts += 1;
      if (puts === 2) throw new Error('disk full');
      ledger.entries.set(key, record);
    };
    const { deps: d, sent } = deps({ ledger });
    const result = await sendUpgradeNotice(input(), d);
    expect(result).toEqual({ kind: 'sent', attempted: 2, failed: 0, recorded: false });
    expect(sent).toHaveLength(2);
  });
});

describe('createFileNoticeLedger', () => {
  it('survives a restart: a second ledger on the same file sees the entry', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'notice-ledger-'));
    dirs.push(dir);
    const path = join(dir, 'notices.json');
    const first = createFileNoticeLedger(path);
    const { deps: d, sent } = deps({ ledger: first });
    await sendUpgradeNotice(input(), d);
    const afterRestart = createFileNoticeLedger(path);
    const again = await sendUpgradeNotice(input(), deps({ ledger: afterRestart }).deps);
    expect(again).toEqual({ kind: 'not-sent', reason: 'already-sent' });
    expect(sent).toHaveLength(2);
  });

  it('throws on a file that is not an object rather than reading it as empty', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'notice-ledger-'));
    dirs.push(dir);
    const { writeFile } = await import('node:fs/promises');
    const path = join(dir, 'notices.json');
    await writeFile(path, '[]', 'utf8');
    await expect(createFileNoticeLedger(path).get('x')).rejects.toThrow();
  });
});
