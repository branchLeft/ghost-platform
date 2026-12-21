import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  runCli: vi.fn<(argv: readonly string[], connect: unknown) => Promise<void>>(),
  failureOf: vi.fn<(error: unknown) => { message: string; exitCode: number }>(),
  createRequire: vi.fn<(path: string) => (id: string) => unknown>(),
}));

vi.mock('../../src/siteImportMain.js', () => ({
  CORE: '/unused',
  runCli: mocks.runCli,
  failureOf: mocks.failureOf,
}));

vi.mock('node:module', () => ({ createRequire: mocks.createRequire }));

/** Loads the entry point afresh, with the given argument list, as the container runs it. */
async function loadEntry(argv: string[]): Promise<void> {
  process.argv = ['node', 'site-import.cjs', ...argv];
  await import('../../src/siteImportCli.js');
  await new Promise((resolve) => setImmediate(resolve));
}

describe('the entry point', () => {
  const originalArgv = process.argv;
  const originalExitCode = process.exitCode;
  let stderr: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.resetModules();
    mocks.runCli.mockReset();
    mocks.failureOf.mockReset();
    mocks.runCli.mockResolvedValue(undefined);
    stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  });

  afterEach(() => {
    process.argv = originalArgv;
    process.exitCode = originalExitCode;
    stderr.mockRestore();
  });

  it('passes the call arguments, without the program name, to the runner', async () => {
    await loadEntry(['--site-state']);
    expect(mocks.runCli).toHaveBeenCalledTimes(1);
    expect(mocks.runCli.mock.calls[0]?.[0]).toEqual(['--site-state']);
    expect(stderr).not.toHaveBeenCalled();
  });

  it('writes the failure to stderr and ends with its exit code', async () => {
    mocks.runCli.mockRejectedValueOnce(new Error('boom'));
    mocks.failureOf.mockReturnValueOnce({ message: 'site import failed: Error\n', exitCode: 1 });
    await loadEntry(['--reset']);
    expect(mocks.failureOf).toHaveBeenCalledTimes(1);
    expect(stderr).toHaveBeenCalledWith('site import failed: Error\n');
    expect(process.exitCode).toBe(1);
  });

  it("connects through Ghost's own database module in the core it ships", async () => {
    const requireCore = vi.fn((_id: string) => ({ knex: 'db' }));
    mocks.createRequire.mockReturnValueOnce(requireCore);
    await loadEntry(['--reset']);
    const connect = mocks.runCli.mock.calls[0]?.[1] as () => unknown;
    expect(connect()).toEqual({ knex: 'db' });
    expect(mocks.createRequire).toHaveBeenCalledWith('/unused/index.js');
    expect(requireCore).toHaveBeenCalledWith('./data/db/connection.js');
  });
});
