import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { zonesFromEnv } from '../../src/config.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const ENV_EXAMPLE = join(HERE, '../../systemd/broker.env.example');
const SLOT_PROVISIONER = join(HERE, '../../../../demo-host/provision/branchleft_slot.py');

/**
 * The demo domain is held in two places written separately: the broker's env
 * example (`BROKER_DEMO_ZONE`, `BROKER_DEMO_MAIL_DOMAIN`) and the slot
 * provisioner's `DEMO_MAIL_DOMAIN`, which names the sending domain of every
 * slot (`slot-<uid>.<domain>`). The provisioner's `start` refuses a slot whose
 * domain differs from the broker's, so the two must name the same domain, and
 * that domain must be the bare demo zone the DNS stack holds: a slot host is one
 * label below the base, and a demo under two labels is refused by the renderer.
 */
function envFileValues(path: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rawLine of readFileSync(path, 'utf8').split('\n')) {
    const line = rawLine.trim();
    if (line === '' || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    out[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
  }
  return out;
}

/** The value of one key the example must set; a missing key fails the test. */
function required(values: Record<string, string>, key: string): string {
  const value = values[key];
  if (value === undefined) throw new Error(`${key} is not set in the broker env example`);
  return value;
}

function slotMailDomain(path: string): string {
  const matches = [...readFileSync(path, 'utf8').matchAll(/^DEMO_MAIL_DOMAIN = "([^"]+)"$/gm)];
  const only = matches[0];
  if (matches.length !== 1 || only === undefined || only[1] === undefined) {
    throw new Error('the provisioner must set DEMO_MAIL_DOMAIN exactly once');
  }
  return only[1];
}

describe('the demo domain agrees between the broker and the slot provisioner', () => {
  const env = envFileValues(ENV_EXAMPLE);
  const zone = required(env, 'BROKER_DEMO_ZONE');

  it('the broker demo zone, its mail domain and the slot provisioner name the same bare zone', () => {
    expect(required(env, 'BROKER_DEMO_MAIL_DOMAIN')).toBe(zone);
    expect(slotMailDomain(SLOT_PROVISIONER)).toBe(zone);
  });

  it('the owned domains include the demo zone', () => {
    const owned = required(env, 'BROKER_OWNED_DOMAINS').split(',').map((d) => d.trim());
    expect(owned).toContain(zone);
  });

  it('the broker reads the demo zone the example names', () => {
    expect(zonesFromEnv(env).demoZone).toBe(zone);
  });

  it('the demo zone is the apex the DNS stack holds, not a subdomain of it', () => {
    expect(zone).toBe('trypublicpress.co.uk');
  });
});
