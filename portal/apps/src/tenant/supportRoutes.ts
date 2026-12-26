import type { TenantScope } from 'ghost-platform-portal-data/tenant';
import type { NavItem } from '../shell/html.js';
import { SupportLimiter } from './supportLimiter.js';
import type { SupportSettings } from './supportMailer.js';
import type { TicketRecorder } from './ticketRecorder.js';
import {
  renderObjectionSent,
  renderSupportForm,
  renderSupportLink,
  renderTicketLimited,
  renderTicketSent,
} from './supportPages.js';
import {
  entryFor,
  screenForSendPath,
  SUPPORT_SCREENS,
  type SupportScreen,
} from './supportScreens.js';
import {
  LIMITED_PATH,
  SENT_PATH,
  TicketSubmitter,
  type SupportReader,
  type TicketCategory,
} from './supportSubmitter.js';
import type { UpcomingShown } from '../shell/documentsHtml.js';

/** Where the objection form to a coming change of sub-processors is served, and where it posts. */
export const OBJECT_PATH = '/documents/object';
export const OBJECT_SEND_PATH = '/documents/object/send';
/** Where a sent objection lands. */
export const OBJECTION_SENT_PATH = '/documents/object/sent';

/** The announced sub-processor changes a tenant can object to: the same read the documents page makes. */
export interface UpcomingReader {
  upcomingSubprocessors(scope: TenantScope, now: Date): Promise<readonly UpcomingShown[]>;
}

type SupportPage = () => Promise<string>;
type SupportAction = (
  scope: TenantScope,
  identity: { readonly subject: string },
  form: URLSearchParams
) => Promise<string>;

/**
 * What the tenant portal adds when support is on. With no settings every part
 * is empty, so the portal registers nothing and renders nothing extra.
 */
export interface SupportRoutes {
  readonly nav: readonly NavItem[];
  readonly pages: Readonly<Record<string, SupportPage>>;
  readonly actions: Readonly<Record<string, SupportAction>>;
  /** The link a screen carries to its own support form; empty when support is off. */
  linkFrom(screen: SupportScreen): string;
  /** The objection form's path, given only when support is on: the documents page links to it. */
  readonly objectPath?: string;
}

const OFF: SupportRoutes = { nav: [], pages: {}, actions: {}, linkFrom: () => '' };

/** The fixed category of an objection: fixed in source, never read from the request. */
function objectionCategory(version: number): TicketCategory {
  return {
    subject: 'OBJECTION',
    subjectSuffix: ` SUBPROCESSORS_V${version}`,
    lines: ['CATEGORY: OBJECTION', `DOCUMENT: SUBPROCESSORS VERSION ${version}`],
    sentPath: OBJECTION_SENT_PATH,
  };
}

/**
 * Builds the support pages and actions. The action for each screen's send path
 * knows its screen from the fixed table, so the screen is never read from the
 * request.
 *
 * @throws {SupportTicketError} INVALID_HEADER_VALUE when the recipient or sender is unusable:
 *   an invalid injected address stops the portal being built rather than turning support off.
 */
export function createSupportRoutes(
  settings: SupportSettings | undefined,
  reader: SupportReader & UpcomingReader,
  clock: () => number,
  recorder?: TicketRecorder
): SupportRoutes {
  if (settings === undefined) return OFF;
  const submitter = new TicketSubmitter({
    reader,
    mailer: settings.mailer,
    recipient: settings.recipient,
    sender: settings.sender,
    limiter: new SupportLimiter(clock),
    ...(recorder === undefined ? {} : { recorder }),
  });
  const pages: Record<string, SupportPage> = {
    [SENT_PATH]: async () => renderTicketSent(),
    [LIMITED_PATH]: async () => renderTicketLimited(),
    [OBJECTION_SENT_PATH]: async () => renderObjectionSent(),
    [OBJECT_PATH]: async () => renderSupportForm(OBJECT_SEND_PATH, 'HOW_TO_OBJECT_TITLE'),
  };
  const actions: Record<string, SupportAction> = {};
  for (const entry of SUPPORT_SCREENS) {
    pages[entry.pagePath] = async () => renderSupportForm(entry.sendPath);
    const screen = screenForSendPath(entry.sendPath);
    actions[entry.sendPath] = (scope, _identity, form) => submitter.submit(screen, scope, form);
  }
  // An objection is about the announced change in force for this tenant, read now from the
  // database bound to the session. With none announced, the post sends nothing.
  actions[OBJECT_SEND_PATH] = async (scope, _identity, form) => {
    const upcoming = await reader.upcomingSubprocessors(scope, new Date(clock() * 1000));
    const first = upcoming[0];
    if (first === undefined) return '/documents';
    return submitter.submit('DOCUMENTS', scope, form, objectionCategory(first.document.version));
  };
  return {
    nav: [{ label: 'NAV_SUPPORT', href: entryFor('SUPPORT').pagePath }],
    pages,
    actions,
    linkFrom: (screen) => renderSupportLink(entryFor(screen).pagePath),
    objectPath: OBJECT_PATH,
  };
}
