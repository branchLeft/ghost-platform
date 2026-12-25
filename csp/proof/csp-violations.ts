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
    __cspDiag: (line: string) => void;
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
  await context.exposeBinding('__cspDiag', (_source, line: string) => {
    process.stderr.write(`CSP-DIAG ${line}\n`);
  });
  await context.addInitScript(() => {
    // DIAGNOSTIC (throwaway): name each inline script the policy refuses.
    const digest = async (text: string): Promise<string> => {
      const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
      return btoa(String.fromCharCode(...new Uint8Array(buf)));
    };
    document.addEventListener('securitypolicyviolation', (e) => {
      window.__reportCsp({
        directive: e.violatedDirective,
        blockedURI: e.blockedURI,
        disposition: e.disposition,
        documentURI: e.documentURI,
      });
      window.__cspDiag(`violation blocked=${e.blockedURI} directive=${e.violatedDirective} doc=${e.documentURI} policy=${e.originalPolicy}`);
      if (e.blockedURI !== 'inline') return;
      for (const el of Array.from(document.querySelectorAll('script:not([src])'))) {
        const text = el.textContent ?? '';
        void digest(text).then((h) => {
          window.__cspDiag(`script sha256-${h} listed=${e.originalPolicy.includes(h)} tag=${JSON.stringify(el.outerHTML.slice(0, 160))} head=${JSON.stringify(text.slice(0, 200))}`);
        });
      }
    });
  });
}
