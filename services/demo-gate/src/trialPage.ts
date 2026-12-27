/** The one optional setting that names the portal's "Your trial" page. */
export const TRIAL_PAGE_SETTING = 'GATE_TRIAL_PAGE_URL';

/**
 * Parses the address an expired or used arrival link points to. Unset or
 * empty means no link: both notices then render exactly as before the
 * setting existed. A present value must be an https address with no user
 * name, password, query or fragment, and no space or control character.
 * The error names the setting and never its value, so a bad address does not
 * reach a log.
 */
export function parseTrialPageUrl(raw: string | undefined): string | undefined {
  if (raw === undefined || raw === '') return undefined;
  const refuse = (): never => {
    throw new Error(
      `${TRIAL_PAGE_SETTING} must be an https address with no user name, password, query or fragment`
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
