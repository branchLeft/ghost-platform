// The Content-Security-Policy of both portal applications: one home, imported by each.
export const PORTAL_CONTENT_SECURITY_POLICY =
  "default-src 'none'; style-src 'self'; font-src 'self'; img-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";

// The form's own page: the same policy, plus one script from our own origin. Nothing else is opened.
export const DEMO_REQUEST_CONTENT_SECURITY_POLICY =
  "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";
