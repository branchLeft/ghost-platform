import type { DemoEstate } from 'ghost-platform-broker/demo-descriptor';

/** The estate file is not the shape the worker needs. It names the keys at fault and nothing else. */
export class EstateFileError extends Error {
  readonly keys: readonly string[];

  constructor(keys: readonly string[]) {
    super(`the demo estate file is missing or malformed: ${keys.join(', ')}`);
    this.name = 'EstateFileError';
    this.keys = keys;
  }
}

type Json = Record<string, unknown>;

const isRecord = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const isText = (value: unknown): value is string => typeof value === 'string' && value !== '';
const isCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0;
const isCap = (value: unknown): boolean => value === null || isCount(value);

/**
 * The demo estate from its JSON text. The shape is checked here so that an estate
 * the worker cannot use stops the pass before any demo is touched, rather than
 * ending every demo FAILED one at a time; what each value means is the broker's
 * descriptor validation. Keys only in a refusal: no value, no text of the file.
 *
 * @throws EstateFileError
 */
export function parseEstate(text: string): DemoEstate {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new EstateFileError(['(not JSON)']);
  }
  if (!isRecord(parsed)) throw new EstateFileError(['(not an object)']);
  const bad: string[] = [];
  const check = (key: string, ok: boolean): void => {
    if (!ok) bad.push(key);
  };

  const zones = parsed['zones'];
  check(
    'zones',
    isRecord(zones) &&
      isText(zones['demoZone']) &&
      isText(zones['platformZone']) &&
      isText(zones['demoMailDomain']) &&
      Array.isArray(zones['ownedDomains']) &&
      zones['ownedDomains'].every(isText)
  );
  check('image', isText(parsed['image']));
  check('appHostIp', isText(parsed['appHostIp']));
  check('uidBase', isCount(parsed['uidBase']));
  check('appPortBase', isCount(parsed['appPortBase']));
  check('healthPortBase', isCount(parsed['healthPortBase']));
  check('dataRoot', isText(parsed['dataRoot']));
  check('spoolRoot', isText(parsed['spoolRoot']));
  const mail = parsed['mail'];
  check('mail', isRecord(mail) && isCount(mail['ceiling']) && isCount(mail['estateCeiling']));
  const limits = parsed['limits'];
  check('limits', isRecord(limits) && isCap(limits['membersCap']) && isCap(limits['staffCap']));
  const caps = parsed['caps'];
  check(
    'caps',
    isRecord(caps) &&
      isText(caps['cpus']) &&
      isCount(caps['cpuShares']) &&
      isCount(caps['pidsLimit']) &&
      isCount(caps['nofile'])
  );
  if (bad.length > 0) throw new EstateFileError(bad);
  return parsed as unknown as DemoEstate;
}
