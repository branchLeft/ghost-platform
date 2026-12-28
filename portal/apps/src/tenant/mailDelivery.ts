/**
 * The bound site, as this file needs it. A type-only import of the data layer would pull
 * that tree into the build and move tsc's output root, so the image has no dist/tenant/main.js.
 */
export interface TenantScopeLike {
  readonly tenantId: string;
}

/** How far back the delivery page counts. */
export const DELIVERY_WINDOW_DAYS = 30;

export const DELIVERY_OUTCOMES = ['SENT', 'DELIVERED', 'DELAYED', 'REFUSED', 'SPAM'] as const;
export type DeliveryOutcome = (typeof DELIVERY_OUTCOMES)[number];
export type DeliveryCounts = Readonly<Record<DeliveryOutcome, number>>;

/**
 * One outcome for one message. It carries no reader address: the page can only
 * show counts, so no address can reach the screen from this type.
 */
export interface DeliveryEvent {
  readonly tenantId: string;
  readonly outcome: DeliveryOutcome;
  readonly at: Date;
}

/**
 * Counts the bound site's outcomes inside the window ending at `now`. Events
 * for any other site are not counted, and nothing outside the window is.
 */
export function summariseOwnDelivery(
  scope: TenantScopeLike,
  events: readonly DeliveryEvent[],
  now: Date
): DeliveryCounts {
  const counts: Record<DeliveryOutcome, number> = {
    SENT: 0,
    DELIVERED: 0,
    DELAYED: 0,
    REFUSED: 0,
    SPAM: 0,
  };
  const start = now.getTime() - DELIVERY_WINDOW_DAYS * 24 * 60 * 60 * 1000;
  for (const event of events) {
    if (event.tenantId !== scope.tenantId) continue;
    const at = event.at.getTime();
    if (at < start || at > now.getTime()) continue;
    counts[event.outcome] += 1;
  }
  return counts;
}

/** The page body. Labels are ALL_CAPS placeholders until the owner approves the words. */
export function renderDeliveryPage(counts: DeliveryCounts): string {
  const rows = DELIVERY_OUTCOMES.map(
    (outcome) => `<tr><th>DELIVERY_${outcome}</th><td>${counts[outcome]}</td></tr>`
  ).join('');
  return `<h1>DELIVERY_TITLE</h1><p>DELIVERY_WINDOW</p><table>${rows}</table>`;
}
