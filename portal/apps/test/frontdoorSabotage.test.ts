import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as provision from '../src/frontdoor/provisionRoute.js';
import * as demo from '../src/frontdoor/demoRequestRoute.js';
import { clearMutants, importSabotaged } from './sourceSabotage.js';

type ProvisionModule = typeof provision;
type DemoModule = typeof demo;

const PROVISION_SOURCE = 'frontdoor/provisionRoute.ts';
const DEMO_SOURCE = 'frontdoor/demoRequestRoute.ts';
const SIGNED_OUT_REFUSAL =
  'if (request.verifiedAddress === undefined) return { status: 401, body: SIGN_IN_REQUIRED };';
const LOGO_GATE = 'logoHash = await checkLogo(answers.logo, deps.logo);';

const DEPS = { ports: { ownRequest: () => Promise.resolve(undefined) } };
const DEMO_DEPS = {
  ports: {
    hasOpenRequest: () => Promise.resolve(false),
    submit: () => Promise.resolve({ demoId: 'x' }),
  },
  choices: {
    themes: [],
    fonts: [],
    outletTypes: [{ slug: 'local-news', label: 'L' }],
    platforms: [],
    logos: true,
  },
  logo: { verdicts: { getVerdict: () => Promise.resolve({ classification: 'test' }) } },
};

beforeAll(clearMutants);
afterAll(clearMutants);

describe('sabotage: the provisioning route without its signed-in check', () => {
  it('refuses a mutation whose target is not in the module', async () => {
    await expect(
      importSabotaged<ProvisionModule>('prov-missing', 'no such text', 'x', PROVISION_SOURCE)
    ).rejects.toThrow(/exactly once/);
  });

  it('holds with the real module: an unauthenticated request is 401', async () => {
    const response = await provision.handleProvision(
      { method: 'GET', verifiedAddress: undefined },
      DEPS
    );
    expect(response.status).toBe(401);
  });

  it('with the check removed, the same request is no longer refused: the 401 test would be red', async () => {
    const mutant = await importSabotaged<ProvisionModule>(
      'prov-no-check',
      SIGNED_OUT_REFUSAL,
      '',
      PROVISION_SOURCE
    );
    const response = await mutant.handleProvision(
      { method: 'GET', verifiedAddress: undefined },
      DEPS
    );
    expect(response.status).not.toBe(401);
  });
});

describe('sabotage: the demo request route without its logo check', () => {
  it('holds with the real module: a test-listed logo is refused and nothing is submitted', async () => {
    let submitted = 0;
    const deps = {
      ...DEMO_DEPS,
      ports: {
        hasOpenRequest: () => Promise.resolve(false),
        submit: () => {
          submitted += 1;
          return Promise.resolve({ demoId: 'x' });
        },
      },
    };
    const response = await demo.handleDemoRequest(
      {
        method: 'POST',
        verifiedSubject: 's',
        verifiedAddress: 'a@example.test',
        fields: {
          go: 'send',
          publicationName: 'P',
          description: 'D'.repeat(100),
          outletType: 'local-news',
          newToGhost: 'yes',
          logo: Buffer.from('LOGO').toString('base64'),
        },
      },
      deps
    );
    expect(response.status).toBe(422);
    expect(submitted).toBe(0);
  });

  it('with the gate removed, the listed logo reaches the write: the refusal test would be red', async () => {
    const mutant = await importSabotaged<DemoModule>(
      'demo-no-logo-gate',
      LOGO_GATE,
      'logoHash = undefined;',
      DEMO_SOURCE
    );
    let submitted = 0;
    const response = await mutant.handleDemoRequest(
      {
        method: 'POST',
        verifiedSubject: 's',
        verifiedAddress: 'a@example.test',
        fields: {
          go: 'send',
          publicationName: 'P',
          description: 'D'.repeat(100),
          outletType: 'local-news',
          newToGhost: 'yes',
          logo: Buffer.from('LOGO').toString('base64'),
        },
      },
      {
        ...DEMO_DEPS,
        ports: {
          hasOpenRequest: () => Promise.resolve(false),
          submit: () => {
            submitted += 1;
            return Promise.resolve({ demoId: 'x' });
          },
        },
      }
    );
    expect(response.status).toBe(200);
    expect(submitted).toBe(1);
  });
});
