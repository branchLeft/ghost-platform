// RFC 1123 label, applied per label. See hostname.md#syntactic-validity.
const LABEL_PATTERN = /^[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/;
const MAX_HOSTNAME_LENGTH = 253;

/** Whether `value` could syntactically be a DNS hostname at all. See hostname.md#syntactic-validity. */
export function isSyntacticallyValidHostname(value: string): boolean {
  if (value.length === 0 || value.length > MAX_HOSTNAME_LENGTH) {
    return false;
  }
  // A single trailing dot is a valid FQDN spelling; more than one is not.
  const withoutTrailingDot = value.endsWith('.') ? value.slice(0, -1) : value;
  if (withoutTrailingDot.length === 0 || withoutTrailingDot.includes('..')) {
    return false;
  }
  const labels = withoutTrailingDot.split('.');
  return labels.every((label) => LABEL_PATTERN.test(label));
}

/** Lower-case, no trailing dot. See hostname.md#normalisation. */
export function normalizeHostname(value: string): string {
  const lower = value.toLowerCase();
  return lower.endsWith('.') ? lower.slice(0, -1) : lower;
}

/** Whether `address` is what `net` binds an "every interface" request to. See hostname.md#every-interface-address. */
export function isEveryInterfaceAddress(address: string): boolean {
  return address === '0.0.0.0' || address === '::' || address === '::ffff:0.0.0.0';
}

// Which hostname a descriptor is served on is render-core's `servedHostnameOf`. See hostname.md#served-hostnames.
