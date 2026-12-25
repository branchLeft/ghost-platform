import { describe, expect, it } from 'vitest';
import {
  AppHostDepartEntry,
  DbHostDepartEntry,
  PermanentStepError,
  StepPendingError,
  type EntryReply,
  type HostEntryPoint,
  type StepId,
  type StepRequest,
} from '../../src/index.js';

const reply = (code: number, stdout = '', stderr = ''): EntryReply => ({ code, stdout, stderr });

/** Records what was sent and answers with the given reply. */
class FakeDepart<V extends string> {
  readonly sent: { verb: V; slug: string }[] = [];
  constructor(private readonly answer: EntryReply | Error) {}
  async send(verb: V, slug: string): Promise<EntryReply> {
    this.sent.push({ verb, slug });
    if (this.answer instanceof Error) throw this.answer;
    return this.answer;
  }
}

/** The fallback records each step it is asked to serve. */
class FakeFallback implements HostEntryPoint {
  readonly ran: StepId[] = [];
  async run(request: StepRequest): Promise<void> {
    this.ran.push(request.id);
  }
}

const request = (id: StepId, slot: string): StepRequest => ({
  key: `t/${id}`,
  id,
  idempotencyKey: `t/${id}@digest`,
  inputs: { slot },
});

const appStep = (slot: string): StepRequest => request('remove-app-host-slot', slot);
const dbStep = (name: string): StepRequest => request('drop-database', name);

const APP_DONE = (result: string): EntryReply =>
  reply(0, `uid-claim=kept\nmarker=kept\nresult=${result}\n`);
const DB_DONE = (name: string, result: string): EntryReply =>
  reply(0, `database=ghost_${name.replace(/-/g, '_')}\nresult=${result}\n`);

describe('AppHostDepartEntry: remove-app-host-slot', () => {
  it('sends depart for the slot and is done when the slot is removed', async () => {
    const transport = new FakeDepart<'depart'>(APP_DONE('removed'));
    const host = new AppHostDepartEntry({ transport, fallback: new FakeFallback() });
    await expect(host.run(appStep('tenant-a'))).resolves.toBeUndefined();
    expect(transport.sent).toEqual([{ verb: 'depart', slug: 'tenant-a' }]);
  });

  it('is done again on a repeat: a slot already gone says nothing-to-remove', async () => {
    const transport = new FakeDepart<'depart'>(APP_DONE('nothing-to-remove'));
    const host = new AppHostDepartEntry({ transport, fallback: new FakeFallback() });
    await expect(host.run(appStep('tenant-a'))).resolves.toBeUndefined();
  });

  it('refuses a wrong slug before anything is sent', async () => {
    for (const slug of ['Tenant-A', '1tenant', 'tenant_a', '', 'x'.repeat(30), 'tenant a']) {
      const transport = new FakeDepart<'depart'>(APP_DONE('removed'));
      const host = new AppHostDepartEntry({ transport, fallback: new FakeFallback() });
      await expect(host.run(appStep(slug))).rejects.toBeInstanceOf(PermanentStepError);
      expect(transport.sent).toEqual([]);
    }
  });

  it('serves no other step: it passes them to the fallback and sends nothing', async () => {
    const transport = new FakeDepart<'depart'>(APP_DONE('removed'));
    const fallback = new FakeFallback();
    const host = new AppHostDepartEntry({ transport, fallback });
    await host.run(request('render-host-secrets', 'tenant-a'));
    expect(fallback.ran).toEqual(['render-host-secrets']);
    expect(transport.sent).toEqual([]);
  });

  it('refuses an answer it cannot read: exit 0 with no result line is not done', async () => {
    const bad = [
      reply(0, ''),
      reply(0, 'result=maybe\n'),
      reply(0, 'result=removed\nresult=removed\n'),
    ];
    for (const answer of bad) {
      const transport = new FakeDepart<'depart'>(answer);
      const host = new AppHostDepartEntry({ transport, fallback: new FakeFallback() });
      const error = await host.run(appStep('tenant-a')).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(PermanentStepError);
    }
  });

  it('refuses a refusal the program names, permanently', async () => {
    const transport = new FakeDepart<'depart'>(reply(1, '', 'refused: not-claimed-here\n'));
    const host = new AppHostDepartEntry({ transport, fallback: new FakeFallback() });
    await expect(host.run(appStep('tenant-a'))).rejects.toBeInstanceOf(PermanentStepError);
  });

  it('refuses a usage error permanently', async () => {
    const transport = new FakeDepart<'depart'>(reply(2, '', 'usage'));
    const host = new AppHostDepartEntry({ transport, fallback: new FakeFallback() });
    await expect(host.run(appStep('tenant-a'))).rejects.toBeInstanceOf(PermanentStepError);
  });

  it('tries again, and never takes as done, when busy or failed', async () => {
    for (const busy of [reply(3, '', 'busy\n'), reply(4, '', 'failed: unit\n')]) {
      const transport = new FakeDepart<'depart'>(busy);
      const host = new AppHostDepartEntry({ transport, fallback: new FakeFallback() });
      const error = await host.run(appStep('tenant-a')).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(PermanentStepError);
    }
  });

  it('lets a lost connection through to be retried', async () => {
    const transport = new FakeDepart<'depart'>(new Error('ssh connection lost'));
    const host = new AppHostDepartEntry({ transport, fallback: new FakeFallback() });
    await expect(host.run(appStep('tenant-a'))).rejects.toThrow('ssh connection lost');
  });
});

describe('DbHostDepartEntry: drop-database', () => {
  it('sends drop-tenant-db for the tenant name and is done when dropped or absent', async () => {
    const dropped = new FakeDepart<'drop-tenant-db'>(DB_DONE('tenant-a', 'dropped'));
    await new DbHostDepartEntry({ transport: dropped, fallback: new FakeFallback() }).run(
      dbStep('tenant-a')
    );
    expect(dropped.sent).toEqual([{ verb: 'drop-tenant-db', slug: 'tenant-a' }]);

    const absent = new FakeDepart<'drop-tenant-db'>(DB_DONE('tenant-a', 'absent'));
    await expect(
      new DbHostDepartEntry({ transport: absent, fallback: new FakeFallback() }).run(
        dbStep('tenant-a')
      )
    ).resolves.toBeUndefined();
  });

  it('refuses a wrong name before anything is sent', async () => {
    for (const name of ['Tenant', '9tenant', 'tenant_a', '', 'a'.repeat(27)]) {
      const transport = new FakeDepart<'drop-tenant-db'>(DB_DONE('tenant-a', 'dropped'));
      const host = new DbHostDepartEntry({ transport, fallback: new FakeFallback() });
      await expect(host.run(dbStep(name))).rejects.toBeInstanceOf(PermanentStepError);
      expect(transport.sent).toEqual([]);
    }
  });

  it('serves no other step: it passes them to the fallback', async () => {
    const transport = new FakeDepart<'drop-tenant-db'>(DB_DONE('tenant-a', 'dropped'));
    const fallback = new FakeFallback();
    await new DbHostDepartEntry({ transport, fallback }).run(
      request('create-database', 'tenant-a')
    );
    expect(fallback.ran).toEqual(['create-database']);
    expect(transport.sent).toEqual([]);
  });

  it('refuses an answer it cannot read: a database line for another name is not done', async () => {
    const other = reply(0, 'database=ghost_other\nresult=dropped\n');
    const transport = new FakeDepart<'drop-tenant-db'>(other);
    const host = new DbHostDepartEntry({ transport, fallback: new FakeFallback() });
    const error = await host.run(dbStep('tenant-a')).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(PermanentStepError);
  });

  it('is not done when the result line is missing or bad', async () => {
    const answers = [
      reply(0, 'database=ghost_tenant_a\n'),
      reply(0, 'database=ghost_tenant_a\nresult=maybe\n'),
      reply(0, 'database=ghost_tenant_a\nresult=dropped\nresult=dropped\n'),
    ];
    for (const answer of answers) {
      const transport = new FakeDepart<'drop-tenant-db'>(answer);
      const host = new DbHostDepartEntry({ transport, fallback: new FakeFallback() });
      const error = await host.run(dbStep('tenant-a')).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(PermanentStepError);
    }
  });

  it('reads a session-held refusal as busy for a later pass, with its reason kept', async () => {
    const connected = reply(
      4,
      '',
      'branchleft-tenant-db-depart-entry: refused reason=connected\n'
    );
    const transport = new FakeDepart<'drop-tenant-db'>(connected);
    const host = new DbHostDepartEntry({ transport, fallback: new FakeFallback() });
    const error = await host.run(dbStep('tenant-a')).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(StepPendingError);
    expect(error).not.toBeInstanceOf(PermanentStepError);
    expect((error as Error).message).toContain('reason=connected');
  });

  it('refuses an account or database the onboarding did not make, permanently', async () => {
    const transport = new FakeDepart<'drop-tenant-db'>(
      reply(3, '', 'branchleft-tenant-db-depart-entry: refused reason=foreign-account\n')
    );
    const host = new DbHostDepartEntry({ transport, fallback: new FakeFallback() });
    await expect(host.run(dbStep('tenant-a'))).rejects.toBeInstanceOf(PermanentStepError);
  });

  it('refuses a named refusal permanently and tries again when busy or failed', async () => {
    const refused = new FakeDepart<'drop-tenant-db'>(
      reply(2, '', 'branchleft-tenant-db-depart-entry: refused reason=bad-name\n')
    );
    const host = new DbHostDepartEntry({ transport: refused, fallback: new FakeFallback() });
    await expect(host.run(dbStep('tenant-a'))).rejects.toBeInstanceOf(PermanentStepError);

    for (const code of [4, 5]) {
      const transport = new FakeDepart<'drop-tenant-db'>(reply(code, '', 'something\n'));
      const error = await new DbHostDepartEntry({ transport, fallback: new FakeFallback() })
        .run(dbStep('tenant-a'))
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(PermanentStepError);
    }
  });
});
