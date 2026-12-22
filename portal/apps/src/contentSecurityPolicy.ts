/**
 * The one Content-Security-Policy every page of the portal's two applications
 * (the shell and the front door) is served with. Each application imports it
 * rather than typing it out, so a change here reaches both.
 *
 * Every page loads nothing from anywhere except its own origin's stylesheet,
 * submits forms only back to its own origin, cannot be framed, and cannot
 * re-point its base URL. Anything else (scripts, images, other origins) is
 * refused by default.
 */
export const PORTAL_CONTENT_SECURITY_POLICY =
  "default-src 'none'; style-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";
