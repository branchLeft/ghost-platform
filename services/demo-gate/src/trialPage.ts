/** The one optional setting that names the portal's "Your trial" page. */
export const TRIAL_PAGE_SETTING = 'GATE_TRIAL_PAGE_URL';

/**
 * An address on the portal, from configuration: https, with no user name, password, query or
 * fragment, and no space or control character. The error names the setting and never its value,
 * so a bad address does not reach a log.
 */
export function parsePortalUrl(raw: string, setting: string): string {
  const refuse = (): never => {
    throw new Error(
      `${setting} must be an https address with no user name, password, query or fragment`
    );
  };
  if ([...raw].some((char) => char.charCodeAt(0) <= 0x20 || char.charCodeAt(0) === 0x7f)) {
    return refuse();
  }
  if (raw.includes('?') || raw.includes('#')) return refuse();
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return refuse();
  }
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '') return refuse();
  return url.href;
}

/**
 * The address an expired or used link's notice points to. Unset or empty means no link.
 */
export function parseTrialPageUrl(raw: string | undefined): string | undefined {
  if (raw === undefined || raw === '') return undefined;
  return parsePortalUrl(raw, TRIAL_PAGE_SETTING);
}
