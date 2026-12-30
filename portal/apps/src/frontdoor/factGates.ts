/**
 * The approved sentences that state a fact are held back until the fact is true
 * on the live system. A sentence whose fact is false is never shown as true.
 *
 * A gate turns `true` only when the work that makes its fact true is Live and the
 * fact has been seen on the trial host.
 */
export const FACT_GATES = {
  /** The arrival mail reaches a real trial customer and points them to 'Your trial'. */
  arrivalMail: false,
  /** When every trial place is taken, a visitor sees their place in line. */
  waitingPlace: false,
  /** A cleared trial place goes at once to the person who has waited longest. */
  clearedPlace: false,
} satisfies Record<string, boolean>;

export type FactGate = keyof typeof FACT_GATES;

/** A sentence shown only while every fact it states is true. */
export interface GatedSentence {
  readonly facts: readonly FactGate[];
  readonly text: string;
}

/** The sentences the gated sentence's facts allow, in order. */
export function shownSentences(sentences: readonly GatedSentence[]): readonly string[] {
  return sentences
    .filter((sentence) => sentence.facts.every((fact) => FACT_GATES[fact]))
    .map((sentence) => sentence.text);
}
