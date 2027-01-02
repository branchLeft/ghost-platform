/**
 * Whether a real prospect may be sent the trial mail. Only the arrival setting decides:
 * a set `arrivalAccepts` gives the sender and the accept rule; absent, nothing is passed,
 * so a real address is refused before anything is sent. The mail links to the trial page,
 * and the settings refuse an accept rule with no trial page address, so one without the
 * other here is a fault in the caller and nothing is sent.
 */
export function prospectWiring<S>(
  arrivalAccepts: ((address: string) => boolean) | undefined,
  trialPageUrl: string | undefined,
  makeSender: (trialPageUrl: string) => S
): { sendToProspect?: S; acceptsProspect?: (address: string) => boolean } {
  if (arrivalAccepts === undefined || trialPageUrl === undefined) return {};
  return { sendToProspect: makeSender(trialPageUrl), acceptsProspect: arrivalAccepts };
}
