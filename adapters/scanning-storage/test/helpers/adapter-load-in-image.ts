// Runs INSIDE the built Ghost image: `node adapter-load-in-image.ts`, as the
// image's own user. It loads each of our adapters through Ghost's own adapter
// manager, the one boot uses, and checks that it constructs, that it satisfies
// the base class Ghost names for its type, and that the Ghost classes it names
// resolve. It runs Ghost's boot-time validation (`init`) over every configured
// adapter first, so a bad setting fails here as it would at boot.
//
// It prints one JSON line of facts; adapter_load_image.py asserts on them. The
// config comes from the environment the driver sets. Nothing here boots Ghost
// or reaches the network.
import fs from 'node:fs';
import { createRequire } from 'node:module';

const CORE = '/var/lib/ghost/current/core/server';
const requireFromGhost = createRequire('/var/lib/ghost/current/package.json');

// Ghost's config refuses to load unless the content directory exists, and its
// logger looks for a log folder inside it. Both must exist before Ghost is required.
const contentPath = process.env.paths__contentPath;
if (!contentPath) throw new Error('paths__contentPath must be set');
fs.mkdirSync(`${contentPath}/logs`, { recursive: true });

interface AdapterManagerLike {
  getAdapter(name: string): unknown;
  init(): void;
}

interface Spec {
  name: string;
  expectClass: string;
  // The Ghost package the adapter's base class comes from, resolved from the image.
  basePackage: string;
  baseClassName: string;
}

// One entry per adapter in this repo that Ghost loads by name. The scheduling
// adapter does not exist on main; it joins this list when it lands.
const SPECS: Spec[] = [
  {
    name: 'sso',
    expectClass: 'BreakGlassSSO',
    basePackage: '@tryghost/adapter-base-sso',
    baseClassName: 'SSOBase',
  },
  {
    name: 'storage:images',
    expectClass: 'ScanningStorageAdapter',
    basePackage: 'ghost-storage-base',
    baseClassName: 'StorageBase',
  },
];

interface AdapterFact {
  name: string;
  expectClass: string;
  ok: boolean;
  constructorName: string | null;
  error: string | null;
}

// The adapter manager a boot uses. Ghost 6.85 builds it in boot and reads it
// through the legacy registry, which throws until boot registers it; this script
// does not boot Ghost, so it does the two steps boot does, with the same
// bootstrap functions. Older Ghost keeps the manager as a plain singleton.
function adapterManagerFromGhost(): AdapterManagerLike {
  const legacyRegistry = `${CORE}/../legacy-registry`;
  if (fs.existsSync(legacyRegistry)) {
    const { provideAdapterManager } = requireFromGhost(`${CORE}/../../bootstrap/adapters`);
    requireFromGhost(legacyRegistry).registerAdapterManager(provideAdapterManager());
    return requireFromGhost(`${legacyRegistry}/adapter-manager`).getAdapterManager();
  }
  return requireFromGhost(`${CORE}/services/adapter-manager`).default;
}

// Ghost's base classes are the ones the image resolves; an adapter from a second
// copy of the package fails instanceof, so the name is compared too, as the
// adapter manager does.
function inherits(adapter: unknown, base: new (...args: never[]) => unknown): boolean {
  if (adapter instanceof base) return true;
  const proto = Object.getPrototypeOf(adapter) as { constructor?: { name?: string } } | null;
  return proto !== null && Object.getPrototypeOf(proto.constructor ?? {})?.name === base.name;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function checkSpec(manager: AdapterManagerLike, spec: Spec): AdapterFact {
  const fact: AdapterFact = {
    name: spec.name,
    expectClass: spec.expectClass,
    ok: false,
    constructorName: null,
    error: null,
  };
  try {
    const base = requireFromGhost(spec.basePackage)[spec.baseClassName] as new (
      ...args: never[]
    ) => unknown;
    if (typeof base !== 'function') {
      throw new Error(`${spec.basePackage} does not export ${spec.baseClassName}`);
    }
    const adapter = manager.getAdapter(spec.name);
    fact.constructorName = (adapter as object).constructor.name;
    if (!inherits(adapter, base)) {
      throw new Error(`${spec.name} adapter does not inherit ${spec.baseClassName}`);
    }
    fact.ok = true;
  } catch (err) {
    fact.error = errorMessage(err);
  }
  return fact;
}

(() => {
  const ghostVersion = requireFromGhost('/var/lib/ghost/current/package.json').version as string;
  let initError: string | null = null;
  const manager = adapterManagerFromGhost();
  try {
    manager.init();
  } catch (err) {
    initError = errorMessage(err);
  }
  const facts = SPECS.map((spec) => checkSpec(manager, spec));
  process.stdout.write(`${JSON.stringify({ ghostVersion, initError, adapters: facts })}\n`);
  // Ghost's loggers and job manager can hold the loop open.
  process.exit(0);
})();
