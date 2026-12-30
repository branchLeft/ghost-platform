import {
  InvalidSafetyReportError,
  SAFETY_REPORT_OUTCOMES,
  type OwnerDb,
  type SafetyReportInput,
} from 'ghost-platform-portal-data/owner';
import type { Signed } from '../shell/app.js';
import { escapeHtml, type NavItem } from '../shell/html.js';

type Page = (bound: true, identity: Signed) => Promise<string>;
type Action = (bound: true, identity: Signed, form: URLSearchParams) => Promise<string>;

export interface SafetyScreen {
  readonly nav: readonly NavItem[];
  readonly pages: Readonly<Record<string, Page>>;
  readonly actions: Readonly<Record<string, Action>>;
}

/** What the shell logs when a safety record is refused by the owner check: the name, never the message. */
export class SafetyError extends Error {
  constructor(step: string) {
    super(step);
    this.name = 'SafetyError';
  }
}

export const SAFETY_PATH = '/safety';
export const RECORD_PATH = '/safety/record';
export const SAVED_PATH = '/safety/saved';
export const REFUSED_SITE_PATH = '/safety/refused/site';
export const REFUSED_ITEM_PATH = '/safety/refused/item';
export const REFUSED_OUTCOME_PATH = '/safety/refused/outcome';
export const REFUSED_TIME_PATH = '/safety/refused/time';

const SITE_MAX = 64;
const ITEM_MAX = 2_147_483_647;
/** `datetime-local` as a browser sends it: a date, a time, no zone. Read as UTC, and the page says so. */
const LOCAL_TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/;
const WHOLE = /^[1-9][0-9]*$/;

/**
 * The owner console's safety screen: the owner records that a report was already made, or that the
 * recording was tried, for one sealed item at one site. It writes one row through
 * `OwnerDb.recordSafetyReport` and sends nothing to anyone: it records a fact the owner made elsewhere.
 *
 * Each record runs only for a session whose organisation is the owner's, as the billing screen does.
 * The data layer checks the input again; the checks here are the screen's first refusal, each named by page.
 * Every label is an ALL_CAPS placeholder until the owner approves the words.
 */
export function createSafetyScreen(
  db: Pick<OwnerDb, 'recordSafetyReport'>,
  ownerOrgId: string,
  onFault: (line: string) => void = () => undefined,
  now: () => Date = () => new Date()
): SafetyScreen {
  const form: Page = () =>
    Promise.resolve(
      `<h1>SAFETY_HEADING</h1><p>SAFETY_RECORDS_ONLY</p>
<form method="post" action="${RECORD_PATH}"><p><label>SAFETY_SITE <input type="text" name="site_label" maxlength="${SITE_MAX}" required></label></p>
<p><label>SAFETY_ITEM <input type="text" name="item_number" inputmode="numeric" required></label></p>
<p><label>SAFETY_OUTCOME <select name="outcome">${SAFETY_REPORT_OUTCOMES.map(
        (outcome) => `<option value="${escapeHtml(outcome)}">${escapeHtml(outcome)}</option>`
      ).join('')}</select></label></p>
<p><label>SAFETY_REPORT_MADE_AT_UTC <input type="datetime-local" name="report_made_at" required></label></p>
<p><button type="submit">SAFETY_RECORD</button></p></form>`
    );

  const outcome =
    (line: string): Page =>
    () =>
      Promise.resolve(`<p>${line}</p><p><a href="${SAFETY_PATH}">BACK_TO_SAFETY</a></p>`);

  const record: Action = async (_bound, identity, fields) => {
    if (identity.orgId !== ownerOrgId) throw new SafetyError('not-owner');
    const siteLabel = fields.get('site_label') ?? '';
    const itemText = fields.get('item_number') ?? '';
    const outcomeText = fields.get('outcome') ?? '';
    if (siteLabel.length === 0 || siteLabel.length > SITE_MAX) return REFUSED_SITE_PATH;
    if (!WHOLE.test(itemText) || Number(itemText) > ITEM_MAX) return REFUSED_ITEM_PATH;
    if (!(SAFETY_REPORT_OUTCOMES as readonly string[]).includes(outcomeText)) {
      return REFUSED_OUTCOME_PATH;
    }
    const reportMadeAt = parseLocalTime(fields.get('report_made_at') ?? '');
    if (reportMadeAt === undefined || reportMadeAt.getTime() > now().getTime()) {
      return REFUSED_TIME_PATH;
    }
    const input: SafetyReportInput = {
      siteLabel,
      itemNumber: Number(itemText),
      outcome: outcomeText as SafetyReportInput['outcome'],
      reportMadeAt,
    };
    try {
      await db.recordSafetyReport(input);
    } catch (error) {
      return refusalFor(error, onFault);
    }
    return SAVED_PATH;
  };

  return {
    nav: [{ label: 'NAV_SAFETY', href: SAFETY_PATH }],
    pages: {
      [SAFETY_PATH]: form,
      [SAVED_PATH]: outcome('SAFETY_SAVED'),
      [REFUSED_SITE_PATH]: outcome('SAFETY_SITE_REFUSED'),
      [REFUSED_ITEM_PATH]: outcome('SAFETY_ITEM_REFUSED'),
      [REFUSED_OUTCOME_PATH]: outcome('SAFETY_OUTCOME_REFUSED'),
      [REFUSED_TIME_PATH]: outcome('SAFETY_TIME_REFUSED'),
    },
    actions: { [RECORD_PATH]: record },
  };
}

/** A `datetime-local` value read as UTC, or undefined when it is not one. Rejects an impossible date. */
function parseLocalTime(value: string): Date | undefined {
  const match = LOCAL_TIME.exec(value);
  if (match === null) return undefined;
  const [year, month, day, hour, minute] = match.slice(1).map(Number) as [
    number,
    number,
    number,
    number,
    number,
  ];
  const date = new Date(Date.UTC(year, month - 1, day, hour, minute));
  if (
    Number.isNaN(date.getTime()) ||
    date.getUTCDate() !== day ||
    date.getUTCHours() !== hour ||
    date.getUTCMinutes() !== minute
  ) {
    return undefined;
  }
  return date;
}

/** The data layer's refusals name a page; anything else is not the owner's to see, so it is thrown. */
function refusalFor(error: unknown, onFault: (line: string) => void): string {
  if (error instanceof InvalidSafetyReportError) {
    if (error.field === 'siteLabel') return REFUSED_SITE_PATH;
    if (error.field === 'itemNumber') return REFUSED_ITEM_PATH;
    if (error.field === 'outcome') return REFUSED_OUTCOME_PATH;
    return REFUSED_TIME_PATH;
  }
  onFault('SafetyFault: a safety record was refused by the database');
  throw error;
}
