import { DemoEndHeldError, NoDemoToEndError } from 'ghost-platform-portal-data/prospect';

/**
 * The front door's end route: `GET /end` asks the signed-in prospect to
 * confirm and `POST /end` records the request to end their own demo now. It
 * records and nothing more: the demo is ended by the lifecycle worker, which
 * moves the term to now, and the slot is reset by the reaper's ordinary sweep,
 * so this route holds no connection that can reset anything. Every prospect has
 * it, and it gives none of them anything another lacks: the only effect is to
 * give a slot back early.
 *
 * The demo is the one the signed-in verified address holds, and the data
 * layer's row policy makes that the only demo it can name. A request with
 * nobody signed in is refused 401 before the port is called. Asking again is
 * the same as asking once. Every word is an ALL_CAPS placeholder for the owner's
 * copy, but for the page of a trial that cannot end yet: those words are approved.
 */
export interface EndPorts {
  /** Records the signed-in address's request to end its own demo; the demo's id comes back. */
  requestEnd(verifiedAddress: string): Promise<{ demoId: string }>;
}

export interface EndRequest {
  readonly method: string;
  /** The address the identity service verified; undefined when nobody is signed in. */
  readonly verifiedAddress: string | undefined;
}

export interface EndResponse {
  readonly status: number;
  /** Already-escaped markup. */
  readonly body: string;
}

export interface EndDeps {
  readonly ports: EndPorts;
}

const SIGN_IN_REQUIRED = '<h1>END_DEMO_SIGN_IN_HEADING</h1><p>END_DEMO_SIGN_IN_BODY</p>';
const CONFIRM =
  '<h1>END_DEMO_HEADING</h1><p>END_DEMO_BODY</p>' +
  '<form method="post" action="/end"><button type="submit">END_DEMO_CONFIRM</button></form>';
const DONE = '<h1>END_DEMO_DONE_HEADING</h1><p>END_DEMO_DONE</p>';
const NO_DEMO = '<h1>END_DEMO_NONE_HEADING</h1><p>END_DEMO_NONE_BODY</p>';
const HELD =
  "<h1>Your trial can't end yet.</h1>" +
  "<p>You've asked to move to Essentials, so we're keeping your trial site while we look at your " +
  'request. Changed your mind? Write to us from the Support page in your portal.</p>';

export async function handleEnd(request: EndRequest, deps: EndDeps): Promise<EndResponse> {
  if (request.verifiedAddress === undefined) return { status: 401, body: SIGN_IN_REQUIRED };
  if (request.method === 'GET') return { status: 200, body: CONFIRM };
  if (request.method !== 'POST') return { status: 405, body: '' };
  try {
    await deps.ports.requestEnd(request.verifiedAddress);
  } catch (error) {
    if (error instanceof NoDemoToEndError) return { status: 404, body: NO_DEMO };
    // Not ended and not said to be ended: the held trial keeps its term until the upgrade is decided.
    if (error instanceof DemoEndHeldError) return { status: 409, body: HELD };
    throw error;
  }
  return { status: 200, body: DONE };
}
