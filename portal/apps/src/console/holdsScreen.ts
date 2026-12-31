import type { OpenHold, OwnerDb } from 'ghost-platform-portal-data/owner';
import type { Signed } from '../shell/app.js';
import { escapeHtml, type NavItem } from '../shell/html.js';
import { dayText, machineTime } from './dayText.js';

type Page = (bound: true, identity: Signed, query: URLSearchParams) => Promise<string>;

export interface HoldsScreen {
  readonly nav: readonly NavItem[];
  readonly pages: Readonly<Record<string, Page>>;
}

export const HOLDS_PATH = '/holds';
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The owner's read-only list of open upgrade holds: each trial whose customer has asked
 * for the paid plan and has not been answered, with the customer's name, the slot, the time asked and
 * how many days it has been open. The data layer gives the rows oldest first. The page only reads.
 * Every label is an ALL_CAPS placeholder until the owner approves the words.
 */
export function createHoldsScreen(
  db: Pick<OwnerDb, 'openHolds'>,
  now: () => Date = () => new Date()
): HoldsScreen {
  const list: Page = async () => {
    const holds: readonly OpenHold[] = await db.openHolds();
    if (holds.length === 0) return `<h1>HOLDS_HEADING</h1><p>HOLDS_NONE</p>`;
    const rows = holds
      .map((hold) => {
        const days = Math.floor((now().getTime() - hold.askedAt.getTime()) / DAY_MS);
        const customer = hold.customer === null ? 'HOLDS_NO_NAME' : escapeHtml(hold.customer);
        const slot = hold.slot === null ? 'HOLDS_NO_SLOT' : String(hold.slot);
        return `<tr><td>${customer}</td><td>${slot}</td><td><time datetime="${escapeHtml(machineTime(hold.askedAt))}">${escapeHtml(dayText(hold.askedAt))}</time></td><td>${String(days)} HOLDS_OPEN_FOR_DAYS</td></tr>`;
      })
      .join('');
    return (
      `<h1>HOLDS_HEADING</h1><p>HOLDS_READ_ONLY</p><table><thead><tr>` +
      `<th>HOLDS_CUSTOMER</th><th>HOLDS_SLOT</th><th>HOLDS_ASKED</th><th>HOLDS_OPEN_FOR</th>` +
      `</tr></thead><tbody>${rows}</tbody></table>`
    );
  };
  return {
    nav: [{ label: 'NAV_HOLDS', href: HOLDS_PATH }],
    pages: { [HOLDS_PATH]: list },
  };
}
