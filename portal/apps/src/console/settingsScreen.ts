import {
  InvalidTenantSettingError,
  SettingTenantNotRegisteredError,
  type HistoryEntry,
  type OwnerDb,
  type TenantLimits,
  type TenantSettingsView,
} from 'ghost-platform-portal-data/owner';
import type { Signed } from '../shell/app.js';
import { escapeHtml, type NavItem } from '../shell/html.js';

type Page = (bound: true, identity: Signed, query: URLSearchParams) => Promise<string>;
type Action = (bound: true, identity: Signed, form: URLSearchParams) => Promise<string>;

export interface SettingsScreen {
  readonly nav: readonly NavItem[];
  readonly pages: Readonly<Record<string, Page>>;
  readonly actions: Readonly<Record<string, Action>>;
}

/** What the shell logs when a settings change is refused by the owner check: the name, never the message. */
export class SettingsError extends Error {
  constructor(step: string) {
    super(step);
    this.name = 'SettingsError';
  }
}

export const TENANTS_PATH = '/tenants';
/** The shell routes by exact path, so one tenant is named by `?id=`, as a named item is elsewhere. */
export const TENANT_PATH = '/tenants/detail';
export const LIMITS_PATH = '/tenants/limits';
export const SAVED_PATH = '/tenants/saved';
export const REFUSED_LIMITS_PATH = '/tenants/refused/limits';
export const REFUSED_TENANT_PATH = '/tenants/refused/tenant';
/** A change for a tenant the register does not hold: named, and logged as a fault. */
export const NOT_REGISTERED_PATH = '/tenants/refused/not-registered';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const WHOLE = /^[0-9]{1,9}$/;
/** The largest limit the form accepts; the data layer holds its own minimum per limit. */
const LIMIT_MAX = 999_999_999;
const MIN: Readonly<Record<keyof TenantLimits, number>> = {
  storageMb: 1,
  monthlyMail: 0,
  memoryMb: 1,
};
const FIELD: Readonly<Record<keyof TenantLimits, string>> = {
  storageMb: 'storage_mb',
  monthlyMail: 'monthly_mail',
  memoryMb: 'memory_mb',
};

/**
 * The owner console's settings screen: the owner sees every tenant, and one
 * tenant's three limits with the history of every change to its settings. The
 * owner sets the three limits together, in one change. The data layer's
 * `setLimits` does the write, and the register's trigger writes the history row
 * in the same transaction; this screen only reads, checks and shows.
 *
 * Each change runs only for a session whose organisation is the owner's, checked
 * here again as billing checks it, before anything is written.
 */
export function createSettingsScreen(
  db: Pick<OwnerDb, 'listTenants' | 'settingsOf' | 'historyOf' | 'setLimits'>,
  ownerOrgId: string,
  onFault: (line: string) => void = () => undefined
): SettingsScreen {
  const list: Page = async () => {
    const tenants = await db.listTenants();
    const items = tenants
      .map(
        (t) =>
          `<li><a href="${TENANT_PATH}?id=${escapeHtml(encodeURIComponent(t.tenantId))}"><code>${escapeHtml(t.tenantId)}</code></a> ${escapeHtml(t.kind)}</li>`
      )
      .join('');
    return `<h1>SETTINGS_TENANTS_HEADING</h1><ul>${items}</ul>`;
  };

  const detail: Page = async (_bound, _identity, query) => {
    const tenant = query.get('id') ?? '';
    if (!UUID.test(tenant)) return outcomeText('SETTINGS_TENANT_REFUSED');
    const settings = await db.settingsOf(tenant);
    if (settings === null) return outcomeText('SETTINGS_TENANT_NOT_REGISTERED');
    const history = await db.historyOf(tenant);
    return `<h1>SETTINGS_TENANT_HEADING</h1>${limitsSummary(settings)}${historyList(history)}
<form method="post" action="${LIMITS_PATH}"><input type="hidden" name="tenant_id" value="${escapeHtml(tenant)}">
<p><label>SETTINGS_STORAGE_MB <input type="text" name="storage_mb" inputmode="numeric"></label></p>
<p><label>SETTINGS_MONTHLY_MAIL <input type="text" name="monthly_mail" inputmode="numeric"></label></p>
<p><label>SETTINGS_MEMORY_MB <input type="text" name="memory_mb" inputmode="numeric"></label></p>
<p><button type="submit">SETTINGS_SAVE_LIMITS</button></p></form>
<p><a href="${TENANTS_PATH}">BACK_TO_TENANTS</a></p>`;
  };

  const outcome =
    (line: string): Page =>
    () =>
      Promise.resolve(outcomeText(line));

  const limits: Action = async (_bound, identity, fields) => {
    if (identity.orgId !== ownerOrgId) throw new SettingsError('not-owner');
    const tenant = fields.get('tenant_id') ?? '';
    if (!UUID.test(tenant)) return REFUSED_TENANT_PATH;
    const current = await db.settingsOf(tenant);
    if (current === null) {
      onFault('SettingsFault: a limits change named a tenant the register does not hold');
      return NOT_REGISTERED_PATH;
    }
    // A blank field keeps the current value; any other value must be a whole number in range.
    const next: Record<keyof TenantLimits, number | null> = { ...current.limits };
    for (const key of Object.keys(FIELD) as (keyof TenantLimits)[]) {
      const value = (fields.get(FIELD[key]) ?? '').trim();
      if (value === '') continue;
      if (!WHOLE.test(value)) return REFUSED_LIMITS_PATH;
      const number = Number(value);
      if (number < MIN[key] || number > LIMIT_MAX) return REFUSED_LIMITS_PATH;
      next[key] = number;
    }
    try {
      await db.setLimitsUnrecorded(tenant, next, identity.subject);
    } catch (error) {
      return refusalFor(error, onFault);
    }
    return SAVED_PATH;
  };

  return {
    nav: [{ label: 'NAV_TENANTS', href: TENANTS_PATH }],
    pages: {
      [TENANTS_PATH]: list,
      [TENANT_PATH]: detail,
      [SAVED_PATH]: outcome('SETTINGS_SAVED'),
      [REFUSED_LIMITS_PATH]: outcome('SETTINGS_LIMITS_REFUSED'),
      [REFUSED_TENANT_PATH]: outcome('SETTINGS_TENANT_REFUSED'),
      [NOT_REGISTERED_PATH]: outcome('SETTINGS_TENANT_NOT_REGISTERED'),
    },
    actions: { [LIMITS_PATH]: limits },
  };
}

/** The data layer's refusals name a page; anything else is not the owner's to see, so it is thrown. */
function refusalFor(error: unknown, onFault: (line: string) => void): string {
  if (error instanceof InvalidTenantSettingError) return REFUSED_LIMITS_PATH;
  if (error instanceof SettingTenantNotRegisteredError) {
    onFault('SettingsFault: a limits change named a tenant the register does not hold');
    return NOT_REGISTERED_PATH;
  }
  throw error;
}

/** A line on its own with a way back to the list; the same shape as every outcome page. */
function outcomeText(line: string): string {
  return `<p>${line}</p><p><a href="${TENANTS_PATH}">BACK_TO_TENANTS</a></p>`;
}

/** The three limits as they stand; an unset limit says so. Every value is escaped. */
function limitsSummary(settings: TenantSettingsView): string {
  const show = (v: number | null): string => (v === null ? 'SETTINGS_UNSET' : String(v));
  return `<ul><li>SETTINGS_STORAGE_MB ${escapeHtml(show(settings.limits.storageMb))}</li><li>SETTINGS_MONTHLY_MAIL ${escapeHtml(show(settings.limits.monthlyMail))}</li><li>SETTINGS_MEMORY_MB ${escapeHtml(show(settings.limits.memoryMb))}</li></ul>`;
}

/** The tenant's history, oldest change first. Every value is escaped. */
function historyList(rows: readonly HistoryEntry[]): string {
  if (rows.length === 0) return '<h2>SETTINGS_HISTORY_HEADING</h2><p>SETTINGS_HISTORY_NONE</p>';
  const items = rows
    .map(
      (row) =>
        `<li>${escapeHtml(row.changedAt.toISOString())} ${escapeHtml(row.field)}: ${escapeHtml(row.oldValue ?? 'SETTINGS_UNSET')} to ${escapeHtml(row.newValue ?? 'SETTINGS_UNSET')} by ${escapeHtml(row.changedByLogin)}</li>`
    )
    .join('');
  return `<h2>SETTINGS_HISTORY_HEADING</h2><ul>${items}</ul>`;
}
