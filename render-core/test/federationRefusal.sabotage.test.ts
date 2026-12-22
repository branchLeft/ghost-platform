/**
 * The demo refusal in validate() is proven by sabotage. The real source of
 * validate.ts is copied with the refusal removed and run on a demo that says
 * federation `on` (RED: nothing refuses it, so it would render with
 * federation). The real module is then run on the same demo (GREEN: refused).
 */
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import type { TenantDescriptor } from '../src/descriptor.js';
import * as real from '../src/validate.js';
import { TEST_ZONES, demoDescriptor } from './fixtures.js';

type ValidateModule = typeof import('../src/validate.js');

const srcDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'src');
const REFUSAL =
  "if (descriptor.kind === 'demo') {\n    throw new FieldValidationError('activitypub'";
const REMOVED = "if (false) {\n    throw new FieldValidationError('activitypub'";
const written: string[] = [];

afterAll(() => {
  for (const path of written) rmSync(path, { force: true });
});

async function sabotagedValidate(): Promise<ValidateModule['validate']> {
  const original = readFileSync(join(srcDir, 'validate.ts'), 'utf-8');
  if (!original.includes(REFUSAL)) {
    throw new Error('sabotage target not found in validate.ts: update it');
  }
  const mutated = original.replace(REFUSAL, REMOVED);
  if (mutated === original) {
    throw new Error('the mutation did not change validate.ts: it would be a no-op');
  }
  // Written beside the real file so its relative imports resolve unchanged.
  const outPath = join(
    srcDir,
    `.sabotage-validate-${Date.now()}-${Math.random().toString(36).slice(2)}.ts`
  );
  writeFileSync(outPath, mutated);
  written.push(outPath);
  const mod = (await import(/* @vite-ignore */ outPath)) as ValidateModule;
  return mod.validate;
}

function demoSayingOn(): TenantDescriptor {
  return { ...demoDescriptor(), activitypub: { kind: 'on' } };
}

describe('the demo refusal in validate() is proven by sabotage', () => {
  it('RED: with the refusal removed, nothing refuses a demo that says federation on', async () => {
    const validate = await sabotagedValidate();
    let message = '';
    try {
      validate(demoSayingOn(), TEST_ZONES);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).not.toMatch(/may not turn federation on/);
  });

  it('GREEN: the real validate() refuses the same demo', () => {
    expect(() => real.validate(demoSayingOn(), TEST_ZONES)).toThrow(
      /demo descriptor may not turn federation on/
    );
  });
});
