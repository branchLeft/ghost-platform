#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';
import { checkReconcile, unusable } from './check.js';
import { validateConfig } from './config.js';
import { readBrandingAssets } from './brandingAssets.js';
import { desiredState } from './desired.js';
import type { BrandingAssets } from './desired.js';
import { ConfigError } from './errors.js';
import { managementClient } from './management.js';
import { ensureProspectLogins, invitableAddresses } from './prospectInvites.js';
import { reconcile } from './reconcile.js';
import { withRegisterTenants } from './register.js';
import { readSmtpPassword } from './smtp.js';

/** Usage: `node dist/cli.js <config.json> [outputs.json]`.
 *
 * `ZITADEL_URL` names the instance. The service-account token is read from
 * the file `ZITADEL_TOKEN_FILE` names, never from argv or the environment, so
 * it appears in neither `ps` nor a process dump. When the configuration holds
 * an `smtp` block, `ZITADEL_SMTP_PASSWORD_FILE` names the file holding the
 * mail password, read the same way; with no `smtp` block that variable must be
 * unset, so a password is never silently ignored.
 * `--check` reads the instance and says, per object, whether it is as wanted,
 * would be created, or differs; it changes nothing in Zitadel, writes no
 * identifiers file (an outputs path is refused) and no password file, and prints
 * a kind and a name per object, never a token, address or identifier. Exit 0:
 * everything is as wanted; 3: something would be created or differs; 4: the
 * instance could not be read; 2: the command line or configuration is unusable.
 *
 * `ZITADEL_OWNER_LOGIN` names an existing, verified person of the owner organisation to
 * hold the owner role; unset or empty, nothing is granted.
 *
 * `--register=<file>` takes the tenant list from an export of the tenant
 * register (see `register.ts`) instead of the configuration, which must then
 * name no tenants. */
async function main(argv: readonly string[]): Promise<number> {
  const flags = argv.filter((a) => a.startsWith('--'));
  const [configPath, outputsPath] = argv.filter((a) => !a.startsWith('--'));
  const flag = (name: string): string | undefined =>
    flags.find((f) => f.startsWith(`--${name}=`))?.slice(name.length + 3);
  const devConsole = flag('local-dev-console-origin');
  const devPortal = flag('local-dev-portal-origin');
  const devFrontdoor = flag('local-dev-frontdoor-origin');
  const registerPath = flag('register');
  const check = flags.includes('--check');
  const unknown = flags.filter(
    (f) =>
      !f.startsWith('--local-dev-console-origin=') &&
      !f.startsWith('--local-dev-portal-origin=') &&
      !f.startsWith('--local-dev-frontdoor-origin=') &&
      !f.startsWith('--register=') &&
      f !== '--check'
  );
  const devCount = [devConsole, devPortal, devFrontdoor].filter((v) => v !== undefined).length;
  if (unknown.length > 0 || (devCount !== 0 && devCount !== 3)) {
    process.stderr.write(
      'all of --local-dev-console-origin=, --local-dev-portal-origin= and --local-dev-frontdoor-origin= or none\n'
    );
    return 2;
  }
  if (check && outputsPath !== undefined) {
    process.stderr.write('--check writes no identifiers file: give it no outputs path\n');
    return 2;
  }
  const url = process.env['ZITADEL_URL'];
  const tokenFile = process.env['ZITADEL_TOKEN_FILE'];
  if (!configPath || !url || !tokenFile) {
    process.stderr.write(
      'usage: ZITADEL_URL=... ZITADEL_TOKEN_FILE=... cli <config.json> [outputs.json]\n'
    );
    return 2;
  }
  const configured: unknown = JSON.parse(readFileSync(configPath, 'utf8'));
  let raw: unknown = configured;
  if (registerPath !== undefined) {
    const merged = withRegisterTenants(configured, () => readFileSync(registerPath, 'utf8'));
    if ('refusal' in merged) {
      process.stderr.write(`${merged.refusal}\n`);
      return 2;
    }
    raw = merged.raw;
  }
  const config = validateConfig(raw);
  const smtpPasswordFile = process.env['ZITADEL_SMTP_PASSWORD_FILE'];
  if ((config.smtp !== undefined) !== (smtpPasswordFile !== undefined && smtpPasswordFile !== '')) {
    process.stderr.write(
      config.smtp !== undefined
        ? 'the configuration has an smtp block: set ZITADEL_SMTP_PASSWORD_FILE to the file holding its password\n'
        : 'ZITADEL_SMTP_PASSWORD_FILE is set but the configuration has no smtp block\n'
    );
    return 2;
  }
  let assets: BrandingAssets;
  try {
    assets = readBrandingAssets();
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    process.stderr.write(`${error.message}\n`);
    return 2;
  }
  const client = managementClient({
    baseUrl: url,
    token: () => readFileSync(tokenFile, 'utf8').trim(),
    fetch: (target, init) => fetch(target, init),
  });
  const desired = desiredState(
    config,
    devConsole !== undefined && devPortal !== undefined && devFrontdoor !== undefined
      ? { console: devConsole, portal: devPortal, frontdoor: devFrontdoor }
      : undefined
  );
  // The owner's login is an input, not a secret: empty or unset grants nothing.
  const ownerLogin = (process.env['ZITADEL_OWNER_LOGIN'] ?? '').trim();
  const inputs = ownerLogin === '' ? {} : { ownerLogin };
  const secrets = {
    ...(smtpPasswordFile ? { smtpPassword: readSmtpPassword(smtpPasswordFile) } : {}),
  };
  if (check) {
    const report = await checkReconcile(client, desired, secrets, assets, inputs);
    process.stdout.write(report.text);
    if (report.problem !== undefined) process.stderr.write(`${report.problem}\n`);
    return report.code;
  }
  const result = await reconcile(client, desired, secrets, assets, inputs);
  // Invitations go only to the owner's listed addresses, and only when the front door
  // is set to `listed`; the list is read here, never printed.
  const invites = await ensureProspectLogins(
    client,
    {
      ownerOrgId: result.outputs.ownerOrgId,
      projectId: result.outputs.projectId,
      prospectOrgId: result.outputs.prospectOrgId,
    },
    invitableAddresses(process.env, (path) => readFileSync(path, 'utf8')),
    // A deliberate re-run: FRONTDOOR_RESEND_INVITES=1 sends again; a login with a password is skipped.
    process.env['FRONTDOOR_RESEND_INVITES'] === '1'
  );
  for (const action of [...result.actions, ...invites]) {
    const detail = action.detail ? ` (${action.detail})` : '';
    process.stdout.write(`${action.status.padEnd(9)} ${action.kind} ${action.name}${detail}\n`);
  }
  if (outputsPath) writeFileSync(outputsPath, `${JSON.stringify(result.outputs, null, 2)}\n`);
  return result.drift || invites.some((a) => a.status === 'drift') ? 1 : 0;
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    if (process.argv.includes('--check')) {
      // Whatever stopped a check before it could read the instance is a fault in
      // what it was given: exit 2, as documented, and never a path or a value.
      process.stderr.write(`${unusable(error).problem}\n`);
      process.exitCode = 2;
      return;
    }
    process.stderr.write(`${error instanceof Error ? error.message : 'failed'}\n`);
    process.exitCode = 1;
  }
);
