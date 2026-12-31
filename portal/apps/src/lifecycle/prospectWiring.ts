/**
 * Whether a real prospect may be sent the trial mail. Only the arrival setting decides:
 * a set `arrivalAccepts` gives the sender and the accept rule; absent, nothing is passed,
 * so a real address is refused before anything is sent. The trial page address is not
 * part of this decision: the trial-ready mail no longer links to it.
 */
export function prospectWiring<S>(
  arrivalAccepts: ((address: string) => boolean) | undefined,
  makeSender: () => S,
): { sendToProspect: S; acceptsProspect: (address: string) => boolean } | Record<never, never> {
  if (arrivalAccepts === undefined) return {};
  return { sendToProspect: makeSender(), acceptsProspect: arrivalAccepts };
}
