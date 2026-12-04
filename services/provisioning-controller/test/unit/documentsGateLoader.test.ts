import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ServiceConfigError } from '../../src/service/config.js';
import { isGateNotConfigured } from '../../src/service/documentsGate.js';
import { loadDocumentsGate } from '../../src/service/documentsGateLoader.js';

const VARIABLE = 'PROVISIONING_DOCUMENTS_GATE_MODULE';

let dir: string | undefined;
afterEach(() => {
  if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

/** A module of the test's own, written where only it can see it. */
function moduleWith(source: string): string {
  dir = mkdtempSync(join(tmpdir(), 'documents-gate-'));
  const path = join(dir, 'gate.mjs');
  writeFileSync(path, source);
  return path;
}

const refusal = (env: Record<string, string | undefined>): Promise<unknown> =>
  loadDocumentsGate(env).then(
    () => {
      throw new Error('the gate was loaded');
    },
    (error: unknown) => error
  );

describe('loading the documents gate a deployment names', () => {
  it('starts with no module named, with a gate that refuses every promotion by name', async () => {
    for (const env of [{}, { [VARIABLE]: '' }]) {
      const gate = await loadDocumentsGate(env);
      const error = await gate.pending('00000000-0000-4000-8000-000000000001').then(
        () => undefined,
        (rejection: unknown) => rejection
      );
      expect(isGateNotConfigured(error)).toBe(true);
      expect((error as Error).message).toBe('documents gate not configured');
    }
  });

  it('refuses a path that is not absolute', async () => {
    const error = await refusal({ [VARIABLE]: 'gate.js' });
    expect((error as Error).message).toBe(`${VARIABLE} must be an absolute path`);
  });

  it('refuses a module that cannot be loaded, without naming its path', async () => {
    const error = await refusal({ [VARIABLE]: join(tmpdir(), 'no-such-gate-SECRET_MARKER.mjs') });
    expect(error).toBeInstanceOf(ServiceConfigError);
    expect((error as Error).message).not.toContain('SECRET_MARKER');
  });

  it('refuses a module with no createDocumentsGate', async () => {
    const error = await refusal({ [VARIABLE]: moduleWith('export const other = 1;') });
    expect((error as Error).message).toBe(`${VARIABLE} names a module with no createDocumentsGate`);
  });

  it('refuses a gate that cannot be made, without repeating what the module said', async () => {
    const path = moduleWith(
      "export function createDocumentsGate() { throw new Error('postgres://user:SECRET_MARKER@host/db'); }"
    );
    const error = await refusal({ [VARIABLE]: path });
    expect(error).toBeInstanceOf(ServiceConfigError);
    expect((error as Error).message).not.toContain('SECRET_MARKER');
  });

  it('refuses a module that returns something that is not a gate', async () => {
    const error = await refusal({
      [VARIABLE]: moduleWith('export function createDocumentsGate() { return {}; }'),
    });
    expect((error as Error).message).toBe('createDocumentsGate did not return a documents gate');
  });

  it('loads a gate, made from the same environment the service was given', async () => {
    const path = moduleWith(
      'export async function createDocumentsGate(env) {' +
        ' return { pending: async (tenant) => (env.GATE_TEST_PENDING === tenant ? ["terms"] : []) };' +
        ' }'
    );
    const gate = await loadDocumentsGate({ [VARIABLE]: path, GATE_TEST_PENDING: 'tenant-one' });
    expect(await gate.pending('tenant-one')).toEqual(['terms']);
    expect(await gate.pending('tenant-two')).toEqual([]);
  });
});
