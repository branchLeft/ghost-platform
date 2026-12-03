/** The local part of an address: everything before the last `@`. */
function localPartOf(address: string): string {
  return address.slice(0, address.lastIndexOf('@'));
}

/** True when a bound credential's local part differs from the address's. See localPartBinding.md. */
export function localPartDiffers(address: string, boundLocalPart: string | null): boolean {
  return (
    boundLocalPart !== null && localPartOf(address).toLowerCase() !== boundLocalPart.toLowerCase()
  );
}
