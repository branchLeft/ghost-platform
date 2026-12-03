#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';
import { validateConfig } from './config.js';
import { desiredState } from './desired.js';
import { managementClient } from './management.js';
import { reconcile } from './reconcile.js';
import { tenantsFromRegisterJson } from './register.js';
import { readSmtpPassword } from './smtp.js';

/** Usage: `node dist/cli.js <config.json> [outputs.json]`.
 *
 * `ZITADEL_URL` names the instance. The service-account token is read from
 * the file `ZITADEL_TOKEN_FILE` names, never from argv or the environment, so
 * it appears in neither `ps` nor a process dump. When the configuration holds
 * an `smtp` block, `ZITADEL_SMTP_PASSWORD_FILE` names the file holding the
 * mail password, read the same way; with no `smtp` block that variable must be
 * unset, so a password is never silently ignored.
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
  const registerPath = flag('register');
  const unknown = flags.filter(
    (f) =>
      !f.startsWith('--local-dev-console-origin=') &&
      !f.startsWith('--local-dev-portal-origin=') &&
      !f.startsWith('--register=')
  );
  if (unknown.length > 0 || (devConsole === undefined) !== (devPortal === undefined)) {
    process.stderr.write(
      'both --local-dev-console-origin= and --local-dev-portal-origin= or neither\n'
    );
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
  let config;
  if (registerPath === undefined) {
    config = validateConfig(configured);
  } else {
    // One source for the tenant list: a list in both places could disagree.
    const named = (configured as { tenants?: unknown } | null)?.tenants;
    if (named !== undefined && !(Array.isArray(named) && named.length === 0)) {
      process.stderr.write(
        'the configuration names tenants and --register= is set: give the tenant list once, in the register\n'
      );
      return 2;
    }
    config = validateConfig({
      ...(configured as object),
      tenants: tenantsFromRegisterJson(readFileSync(registerPath, 'utf8')),
    });
  }
  const smtpPasswordFile = process.env['ZITADEL_SMTP_PASSWORD_FILE'];
  if ((config.smtp !== undefined) !== (smtpPasswordFile !== undefined && smtpPasswordFile !== '')) {
    process.stderr.write(
      config.smtp !== undefined
        ? 'the configuration has an smtp block: set ZITADEL_SMTP_PASSWORD_FILE to the file holding its password\n'
        : 'ZITADEL_SMTP_PASSWORD_FILE is set but the configuration has no smtp block\n'
    );
    return 2;
  }
  const client = managementClient({
    baseUrl: url,
    token: () => readFileSync(tokenFile, 'utf8').trim(),
    fetch: (target, init) => fetch(target, init),
  });
  const result = await reconcile(
    client,
    desiredState(
      config,
      devConsole !== undefined && devPortal !== undefined
        ? { console: devConsole, portal: devPortal }
        : undefined
    ),
    smtpPasswordFile ? { smtpPassword: readSmtpPassword(smtpPasswordFile) } : {}
  );
  for (const action of result.actions) {
    const detail = action.detail ? ` (${action.detail})` : '';
    process.stdout.write(`${action.status.padEnd(9)} ${action.kind} ${action.name}${detail}\n`);
  }
  if (outputsPath) writeFileSync(outputsPath, `${JSON.stringify(result.outputs, null, 2)}\n`);
  return result.drift ? 1 : 0;
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : 'failed'}\n`);
    process.exitCode = 1;
  }
);
