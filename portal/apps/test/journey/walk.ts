import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from 'playwright';
import type { Rig } from './rig.js';

/**
 * Who is looking at the screen: the demo tenant's administrator, a real
 * tenant's administrator, the owner, a visitor who has not signed in, or a
 * prospect at the front door (signed in through the test provider).
 */
export type Actor = 'tenant' | 'realTenant' | 'owner' | 'visitor' | 'prospect';

/** What a step may use. Grows as screens are added; nothing here is global state. */
export interface JourneyContext {
  /** One browser page per actor, each in its own browser context (its own cookies). */
  readonly pages: Readonly<Record<Actor, Page>>;
  /** The tenant portal's origin. */
  readonly portalOrigin: string;
  /** The owner console's origin. */
  readonly consoleOrigin: string;
  /** The test identity provider's origin. */
  readonly idpOrigin: string;
  /** The front door's origin, the prospect's application. */
  readonly frontdoorOrigin: string;
  /** The demo tenant's id, as the portal's home shows it. */
  readonly demoTenantId: string;
  /** The real tenant's id, as the portal's home shows it. */
  readonly realTenantId: string;
  /** The rig the screens run against, for a check on what a screen's action left behind. */
  readonly rig: Rig;
}

/**
 * One screen of the journey. To add a screen, add one of these to the list in
 * `steps/index.ts`: drive the actor's page there in `go`, name the placeholder
 * text it must show in `expect`, and the walk takes its screenshot.
 */
export interface JourneyStep {
  /** Kebab-case; the screenshot is `<position>-<id>.png`. */
  readonly id: string;
  /** Whose page this screen is on; that page is the one photographed. */
  readonly actor: Actor;
  /** Moves the browser to the screen. It asserts nothing; `expect` does. */
  readonly go: (context: JourneyContext) => Promise<void>;
  /** Text the screen must show. Missing any one fails the step. */
  readonly expect: readonly string[];
  /** Text the screen must not show. */
  readonly forbid?: readonly string[];
  /**
   * A check on what the screen's action left behind outside the page (the mail
   * double, the register). Returns what is wrong, or nothing when all is well;
   * each problem fails the step like missing text does.
   */
  readonly verify?: (context: JourneyContext) => Promise<readonly string[]>;
}

export interface StepResult {
  readonly id: string;
  readonly screenshot: string;
}

export class StepFailure extends Error {
  constructor(
    readonly stepId: string,
    readonly problems: readonly string[],
    readonly screenshot: string
  ) {
    super(`step "${stepId}" failed: ${problems.join('; ')} (screenshot ${screenshot})`);
    this.name = 'StepFailure';
  }
}

const position = (index: number): string => String(index + 1).padStart(2, '0');

/**
 * Walks the steps in order, one screenshot each, full page. A step whose
 * screen lacks expected text (or shows forbidden text) is saved as
 * `<position>-<id>-FAILED.png` and stops the walk with a `StepFailure`.
 */
export async function walk(
  steps: readonly JourneyStep[],
  context: JourneyContext,
  outDir: string
): Promise<StepResult[]> {
  mkdirSync(outDir, { recursive: true });
  const results: StepResult[] = [];
  for (const [index, step] of steps.entries()) {
    await step.go(context);
    const page = context.pages[step.actor];
    const text = await page.locator('body').innerText();
    const problems = [
      ...step.expect.filter((want) => !text.includes(want)).map((want) => `missing ${want}`),
      ...(step.forbid ?? []).filter((no) => text.includes(no)).map((no) => `shows ${no}`),
      ...(step.verify === undefined ? [] : await step.verify(context)),
    ];
    const name = `${position(index)}-${step.id}${problems.length === 0 ? '' : '-FAILED'}.png`;
    const file = join(outDir, name);
    writeFileSync(file, await page.screenshot({ fullPage: true }));
    if (problems.length > 0) throw new StepFailure(step.id, problems, file);
    results.push({ id: step.id, screenshot: file });
  }
  return results;
}
