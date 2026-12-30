import { afterEach, describe, expect, it, vi } from 'vitest';
import { STEP_IDS, executeOnboarding } from '../../src/index.js';
import { APPROVAL, ENTRY, World } from '../support/doubles.js';

// The log scan (branchLeft/workspace#1795): one whole onboarding run whose every step fails with
// secret-shaped text. Every place the controller writes a run to is then scanned: the state
// records, the progress report, and every console line. None may carry a value.

const TOKEN = `ghp_${'Z'.repeat(36)}`;
const PASSWORD = 'hunter9canary';
const SECRETS = [TOKEN, PASSWORD, 'ZZZZZ'];

const key = (id: string): string => `${ENTRY.tenantId}/${id}`;

describe('a whole onboarding run: the log scan', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('finds no secret value in any state record, progress report or console line of a run that fails', async () => {
    const consoleLines: string[] = [];
    for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
        consoleLines.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
      });
    }

    const world = new World();
    for (const id of STEP_IDS) {
      world.failWith.set(
        key(id),
        new Error(`host refused for ${TOKEN} with password=${PASSWORD} token=${PASSWORD} ok`)
      );
    }
    const result = await executeOnboarding(APPROVAL.approvalId, world.ports());
    expect(result.status).toBe('stopped');

    const written = JSON.stringify(world.state.records);
    const reported = JSON.stringify(world.events);
    const logged = consoleLines.join('\n');
    expect(written).toContain('host refused');
    expect(reported.length + logged.length).toBeGreaterThan(0);
    for (const secret of SECRETS) {
      expect(written).not.toContain(secret);
      expect(reported).not.toContain(secret);
      expect(logged).not.toContain(secret);
    }
  });
});
