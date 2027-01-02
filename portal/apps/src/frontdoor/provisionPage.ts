import { echoed } from './placeholderGuard.js';

/**
 * What a prospect sees while their demo is being made and after: the
 * provisioning outcome's page. Structure and routing only: every word is an
 * ALL_CAPS placeholder for the owner's copy. The page is a pure function of
 * the demo's state and of the content position the prospect has asked for,
 * so a demo that has failed shows the failure and a demo that is still being
 * made shows progress that stops asking the moment the state is terminal:
 * there is no state in which the page waits for ever.
 *
 * Progress and content are independent. The content position moves only when
 * the prospect asks for the next panel; a provision that finishes at once does
 * not move it. The completion screen restates the expectations whatever the
 * position is.
 *
 * The failure page carries a real address to write to, and nothing of why it
 * failed: no error, host, slot or hostname detail reaches it. It carries no
 * booking link (owner's answer: email only).
 */

export interface ProspectContact {
  /** A real, monitored address a person can write to. */
  readonly address: string;
  /** The owner's own booking page. */
  readonly bookingUrl: string;
}

/** The contact configuration is not a usable address and booking link: the failure page would not be honest, so it is not built. */
export class ContactConfigError extends Error {
  constructor(readonly field: 'address' | 'bookingUrl') {
    super(`the prospect contact ${field} is missing or malformed`);
    this.name = 'ContactConfigError';
  }
}

const ADDRESS = /^[^@\s<>"']+@[^@\s<>"']+[.][^@\s<>"']+$/;

/** What the progress page needs from the contact configuration: one real, monitored address. */
export interface ProgressContact {
  readonly address: string;
}

export function parseProgressAddress(address: string): string {
  if (!ADDRESS.test(address)) throw new ContactConfigError('address');
  return address;
}

export function parseProspectContact(input: ProspectContact): ProspectContact {
  if (!ADDRESS.test(input.address)) throw new ContactConfigError('address');
  let url: URL;
  try {
    url = new URL(input.bookingUrl);
  } catch {
    throw new ContactConfigError('bookingUrl');
  }
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '') {
    throw new ContactConfigError('bookingUrl');
  }
  return { address: input.address, bookingUrl: url.toString() };
}

export interface ProspectDemoPage {
  /** Already-escaped markup. */
  readonly body: string;
  /** Seconds until the page should ask again; null when the state is final and it must not. */
  readonly refreshSeconds: number | null;
}

/** Page words the provisioning pages render that are placeholders for the owner's copy. The gate scans this object. */
export const PROVISION_COPY = {
  provisioningHeading: 'PROVISIONING_HEADING',
  provisioningBody: 'PROVISIONING_BODY',
  nextPanelLabel: 'NEXT_PANEL_LABEL',
  demoNoAddressYet: 'DEMO_NO_ADDRESS_YET',
  demoReadyHeading: 'DEMO_READY_HEADING',
  demoReadyBody: 'DEMO_READY_BODY',
  expectationsHeading: 'EXPECTATIONS_HEADING',
  failedHeading: 'PROVISION_FAILED_HEADING',
  failedBody: 'PROVISION_FAILED_BODY',
  failedAddressLabel: 'PROVISION_FAILED_ADDRESS_LABEL',
} as const;

/** How often a page that is still waiting asks again. */
export const PROGRESS_REFRESH_SECONDS = 5;

/** The states in which a demo is still being made. */
const IN_PROGRESS: readonly string[] = ['CLAIMED', 'PROVISIONING'];

/**
 * The named, non-technical steps a prospect sees, in order. Each is an
 * ALL_CAPS placeholder. Index 0 is the step a CLAIMED demo is on; index 1 is
 * the step a PROVISIONING demo is on. Once LIVE, every step is done.
 */
export const PROGRESS_STEPS: readonly string[] = [
  'STEP_RECEIVED_LABEL',
  'STEP_MAKING_LABEL',
  'STEP_CHECKING_LABEL',
];

/**
 * The content panels a prospect pages through at their own pace. Each is an
 * ALL_CAPS placeholder: a heading and body pair per panel. The count is fixed
 * by this list.
 */
export const CONTENT_PANELS: readonly {
  readonly heading: string;
  readonly body: string;
}[] = [
  { heading: 'PANEL_ONE_HEADING', body: 'PANEL_ONE_BODY' },
  { heading: 'PANEL_TWO_HEADING', body: 'PANEL_TWO_BODY' },
  { heading: 'PANEL_THREE_HEADING', body: 'PANEL_THREE_BODY' },
];

/**
 * The expectations restated on the completion screen, whatever the content
 * position is. Each is an ALL_CAPS placeholder.
 */
export const RESTATED_EXPECTATIONS: readonly string[] = [
  'EXPECTATION_MAIL_SPAM',
  'EXPECTATION_PASSPHRASE_GATED',
  'EXPECTATION_DEMO_ISOLATED',
];

/**
 * Clamps a requested content position into the panel range. Anything that is
 * not a whole number from zero to the last panel is the first panel, so a
 * malformed position never leaves the prospect on an empty screen.
 */
export function clampPanel(requested: number): number {
  if (!Number.isInteger(requested) || requested < 0) return 0;
  return Math.min(requested, CONTENT_PANELS.length - 1);
}

/**
 * The page for a demo's provisioning outcome, or undefined for a state this
 * page does not speak to (the caller routes it elsewhere). `address` is the
 * demo's own hostname, shown only once it is LIVE. `panel` is the content
 * position the prospect asked for; it is clamped, and no state changes it.
 */
export function renderProvisioningPage(
  state: string,
  contact: ProgressContact,
  address: string | null,
  panel = 0
): ProspectDemoPage | undefined {
  if (state === 'FAILED')
    return {
      body: renderFailed(parseProgressAddress(contact.address)),
      refreshSeconds: null,
    };
  if (IN_PROGRESS.includes(state)) {
    const active = state === 'CLAIMED' ? 0 : 1;
    return {
      body: renderInProgress(active, clampPanel(panel)),
      refreshSeconds: PROGRESS_REFRESH_SECONDS,
    };
  }
  if (state === 'LIVE' && address === null) {
    // LIVE without an address is not ready: the ready page is never shown
    // without one, so the page is still checking and keeps asking.
    return {
      body: renderInProgress(PROGRESS_STEPS.length - 1, clampPanel(panel)),
      refreshSeconds: PROGRESS_REFRESH_SECONDS,
    };
  }
  if (state === 'LIVE') {
    const where =
      address === null
        ? PROVISION_COPY.demoNoAddressYet
        : `<a href="https://${echoed(address)}/">${echoed(address)}</a>`;
    const restated = RESTATED_EXPECTATIONS.map((text) => `<li>${text}</li>`).join('');
    return {
      body:
        `<h1>${PROVISION_COPY.demoReadyHeading}</h1><p>${PROVISION_COPY.demoReadyBody}</p><p>${where}</p>` +
        `<h2>${PROVISION_COPY.expectationsHeading}</h2><ul>${restated}</ul>`,
      refreshSeconds: null,
    };
  }
  return undefined;
}

function renderInProgress(activeStep: number, position: number): string {
  const steps = PROGRESS_STEPS.map((label, index) => {
    const mark = index < activeStep ? 'DONE' : index === activeStep ? 'ACTIVE' : 'TODO';
    return `<li data-step="${mark}">${label}</li>`;
  }).join('');
  const panel = CONTENT_PANELS[position]!;
  const isLast = position === CONTENT_PANELS.length - 1;
  // A next link only when there is a next panel. The refresh of this page
  // keeps the same position, because the position is in the URL.
  const next = isLast
    ? ''
    : `<p><a href="?panel=${position + 1}">${PROVISION_COPY.nextPanelLabel}</a></p>`;
  return (
    `<h1>${PROVISION_COPY.provisioningHeading}</h1><p>${PROVISION_COPY.provisioningBody}</p>` +
    `<ol>${steps}</ol>` +
    `<h2>${panel.heading}</h2><p>${panel.body}</p>` +
    next
  );
}

function renderFailed(address: string): string {
  return (
    `<h1>${PROVISION_COPY.failedHeading}</h1><p>${PROVISION_COPY.failedBody}</p>` +
    `<p>${PROVISION_COPY.failedAddressLabel} <a href="mailto:${echoed(address)}">` +
    `${echoed(address)}</a></p>`
  );
}
