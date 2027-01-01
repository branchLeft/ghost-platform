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
 * Its words are the owner's approved page-B wording, checked verbatim by consoleWordsB.test.ts.
 */
export function createHoldsScreen(
  db: Pick<OwnerDb, 'openHolds'>,
  now: () => Date = () => new Date()
): HoldsScreen {
  const list: Page = async () => {
    const holds: readonly OpenHold[] = await db.openHolds();
    if (holds.length === 0) return `<h1>Upgrade requests.</h1><p>No upgrade requests are open.</p>`;
    const rows = holds
      .map((hold) => {
        const days = Math.floor((now().getTime() - hold.askedAt.getTime()) / DAY_MS);
        const customer = hold.customer === null ? 'No name' : escapeHtml(hold.customer);
        const slot = hold.slot === null ? 'None' : String(hold.slot);
        return `<tr><td>${customer}</td><td>${slot}</td><td><time datetime="${escapeHtml(machineTime(hold.askedAt))}">${escapeHtml(dayText(hold.askedAt))}</time></td><td>Days: ${String(days)}</td></tr>`;
      })
      .join('');
    return (
      `<h1>Upgrade requests.</h1><p>This list is for reading. You approve requests on Approvals.</p><table><thead><tr>` +
      `<th>Publication</th><th>Trial place</th><th>Asked</th><th>Waiting</th>` +
      `</tr></thead><tbody>${rows}</tbody></table>`
    );
  };
  return {
    nav: [{ label: 'Upgrade requests', href: HOLDS_PATH }],
    pages: { [HOLDS_PATH]: list },
  };
}
