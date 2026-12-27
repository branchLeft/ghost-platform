import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { tenantCredential } from '../../src/service/auth.js';
import {
  RegisterSnapshot,
  TenantSourceError,
  type RegisterRow,
  type TenantSource,
} from '../../src/service/tenantSource.js';
import { raw } from '../support/mockHarness.js';
import {
  OWNER_CREDENTIAL,
  TENANT_A,
  TENANT_KEY,
  makeRig,
  type Rig,
  type RunningService,
} from '../support/serviceHarness.js';

/**
 * A ticket holds the address and the words a person typed. It goes when every read of the
 * register over a whole day had no row for its customer, and at no other time.
 */
const GONE = '33333333-3333-4333-8333-333333333333';
const NEW = '66666666-6666-4666-8666-666666666666';
const row = (tenantId: string, kind: RegisterRow['kind'] = 'REAL'): RegisterRow => ({
  tenantId,
  kind,
  placed: false,
  demoId: null,
});

/** A register the test changes while the service runs, breaks, or holds back an answer of. */
class Register implements TenantSource {
  fail = false;
  /** When set, the next read takes its rows now and answers only when this resolves. */
  held: Promise<void> | undefined;
  constructor(public rows: RegisterRow[]) {}
  async snapshot(): Promise<RegisterSnapshot> {
    if (this.fail) throw new TenantSourceError('unreachable');
    const answer = new RegisterSnapshot([...this.rows]);
    const wait = this.held;
    this.held = undefined;
    await wait;
    return answer;
  }
}

let rig: Rig;
let register: Register;
let running: RunningService;
const problems: string[] = [];
const START = Date.parse('2026-12-23T10:00:00.000Z');
const HOUR = 60 * 60 * 1000;
/** The service's own clock, moved by the test. */
let clock = START;
const later = (hours: number): void => {
  clock += hours * HOUR;
};

const start = async (): Promise<RunningService> =>
  rig.start({
    config: {
      port: 0,
      host: '127.0.0.1',
      ownerCredentialFile: rig.files.owner,
      tenantKeyFile: rig.files.tenantKey,
      stateDir: rig.files.state,
    },
    tenants: register,
    now: () => new Date(clock),
    onProblem: (code) => problems.push(code),
  });

beforeEach(async () => {
  problems.length = 0;
  clock = START;
  rig = makeRig();
  register = new Register([row(TENANT_A), row(GONE)]);
  running = await start();
});
afterEach(async () => {
  await rig.cleanup();
});

const JSON_HEADER = { 'content-type': 'application/json' };
const owner = { ...JSON_HEADER, 'x-owner-credential': OWNER_CREDENTIAL };

async function writes(tenantId: string, message: string): Promise<string> {
  const made = await raw(running.baseUrl, 'POST', `/tenants/${tenantId}/tickets`, {
    headers: { ...JSON_HEADER, 'x-tenant-credential': tenantCredential(TENANT_KEY, tenantId) },
    body: JSON.stringify({ kind: 'support', contact: `${message}@example.test`, message }),
  });
  expect(made.status).toBe(201);
  return (made.json as { ticket_id: string }).ticket_id;
}
async function listed(): Promise<string[]> {
  const answer = await raw(running.baseUrl, 'GET', '/tickets', { headers: owner });
  expect(answer.status).toBe(200);
  return (answer.json as { items: { message: string }[] }).items.map((item) => item.message);
}
const onDisk = (): string => readFileSync(join(rig.files.state, 'state.json'), 'utf8');

const missingFile = (): string => join(rig.files.state, 'missing-tenants.json');
/** The customer's row goes, and a first read notices it. */
async function leaves(): Promise<void> {
  register.rows = [row(TENANT_A)];
  await listed();
}

describe('the tickets of a customer the register has lacked for a day', () => {
  it('are gone from the owner’s list and from the disk; another customer’s stay', async () => {
    await writes(GONE, 'written-by-gone');
    await writes(TENANT_A, 'written-by-a');
    expect(onDisk()).toContain('written-by-gone@example.test');

    await leaves();
    later(24);
    expect(await listed()).toEqual(['written-by-a']);
    expect(onDisk()).not.toContain('written-by-gone');
    expect(onDisk()).toContain('written-by-a@example.test');
    // Nothing of the customer is kept once the next read has nothing left to wait for.
    await listed();
    expect(readFileSync(missingFile(), 'utf8')).not.toContain(GONE);
    expect(problems).toEqual([]);
  });

  it('are gone in every state, a closed one too', async () => {
    const id = await writes(GONE, 'written-by-gone');
    const closed = await raw(running.baseUrl, 'POST', `/tickets/${id}/state`, {
      headers: owner,
      body: JSON.stringify({ state: 'closed' }),
    });
    expect(closed.status).toBe(200);
    await leaves();
    later(24);
    expect(await listed()).toEqual([]);
  });

  it('are gone after a restart in between, which does not start the day afresh', async () => {
    await writes(GONE, 'written-by-gone');
    await leaves();
    later(12);
    await running.close();
    running = await start();
    expect(await listed()).toEqual(['written-by-gone']);
    later(12);
    expect(await listed()).toEqual([]);
    expect(onDisk()).not.toContain('written-by-gone');
  });
});

describe('a ticket is kept', () => {
  it('for the whole day, to its last minute', async () => {
    await writes(GONE, 'written-by-gone');
    await leaves();
    later(24 - 1 / 60);
    expect(await listed()).toEqual(['written-by-gone']);
    later(1 / 60);
    expect(await listed()).toEqual([]);
  });

  it('when the row comes back within the day, and the next day counts from the next loss', async () => {
    await writes(GONE, 'written-by-gone');
    await leaves();
    later(23);
    register.rows = [row(TENANT_A), row(GONE)];
    expect(await listed()).toEqual(['written-by-gone']);
    later(23);
    await leaves();
    later(23);
    expect(await listed()).toEqual(['written-by-gone']);
  });

  it('while its customer has a row, whatever kind the row is', async () => {
    await writes(GONE, 'written-by-gone');
    register.rows = [row(TENANT_A), row(GONE, 'DEMO')];
    await listed();
    later(48);
    expect(await listed()).toEqual(['written-by-gone']);
  });

  it('when the register cannot be read, however long', async () => {
    await writes(GONE, 'written-by-gone');
    register.fail = true;
    for (const hours of [0, 48]) {
      later(hours);
      const refused = await raw(running.baseUrl, 'GET', '/tickets', { headers: owner });
      expect(refused.status).toBe(503);
      expect(onDisk()).toContain('written-by-gone');
    }
    // The time it could not be read does not count: the first whole read starts the day.
    register.fail = false;
    register.rows = [row(TENANT_A)];
    expect(await listed()).toEqual(['written-by-gone']);
  });

  it('when the register answers that it holds nobody, however long', async () => {
    await writes(GONE, 'written-by-gone');
    register.rows = [];
    await listed();
    later(48);
    expect(await listed()).toEqual(['written-by-gone']);
    expect(onDisk()).toContain('written-by-gone');
  });

  it('when its customer is newer than an overlapping read that is answered late', async () => {
    let answer = (): void => undefined;
    register.held = new Promise((resolve) => {
      answer = resolve;
    });
    const slow = raw(running.baseUrl, 'GET', '/tickets', { headers: owner });
    while (register.held !== undefined) await new Promise((resolve) => setTimeout(resolve, 1));

    register.rows.push(row(NEW));
    await writes(NEW, 'written-by-new');
    later(1);
    answer();
    expect((await slow).status).toBe(200);
    expect(await listed()).toEqual(['written-by-new']);
    later(48);
    expect(await listed()).toEqual(['written-by-new']);
  });

  it('when the state cannot be written: the call is answered and the next one deletes it', async () => {
    await writes(GONE, 'written-by-gone');
    await leaves();
    later(24);
    const blocker = join(rig.files.state, `state.json.${String(process.pid)}.tmp`);
    mkdirSync(blocker);
    expect(await listed()).toEqual(['written-by-gone']);
    expect(problems).toContain('tickets-not-forgotten');
    rmSync(blocker, { recursive: true });
    expect(await listed()).toEqual([]);
  });

  it('for a day from the next read, when what was written down is damaged', async () => {
    await writes(GONE, 'written-by-gone');
    await leaves();
    await running.close();
    writeFileSync(missingFile(), '{"missing":[{"tenant_id":"x"}]}');
    later(24);
    running = await start();
    expect(await listed()).toEqual(['written-by-gone']);
    later(24);
    expect(await listed()).toEqual([]);
  });
});
