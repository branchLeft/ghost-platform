// The content-policy violation listener both live captures share: the magic-link
// round trip (capture-magic-link.ts) and the customer-site checks
// (capture-customer-site.ts). It listens in EVERY frame (Portal is an iframe),
// through a context binding rather than a per-page array, so a blocked script
// inside a frame cannot hide. Each violation is appended to the array the caller
// owns, with the URL of the frame that reported it.
import type { BrowserContext } from 'playwright';

export interface Violation {
  readonly directive: string;
  readonly blockedURI: string;
  readonly disposition: string;
  readonly documentURI: string;
  readonly frame: string;
}

type Reported = Omit<Violation, 'frame'>;

declare global {
  interface Window {
    __reportCsp: (violation: Reported) => void;
  }
}

/** Must be called before the context opens a page. */
export async function listenForViolations(
  context: BrowserContext,
  sink: Violation[]
): Promise<void> {
  await context.exposeBinding('__reportCsp', (source, violation: Reported) => {
    sink.push({ ...violation, frame: source.frame.url() });
  });
  await context.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', (e) => {
      window.__reportCsp({
        directive: e.violatedDirective,
        blockedURI: e.blockedURI,
        disposition: e.disposition,
        documentURI: e.documentURI,
      });
    });
  });
}
