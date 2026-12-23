/**
 * The positive control for the isolation check. run.ts runs it once on
 * Docker's default bridge, where a default route must exist. It prints one
 * line and exits 0; run.ts reads the answer.
 */
import { hasDefaultRoute } from './network.js';

process.stdout.write(`isolation: default_route=${hasDefaultRoute() ? 'yes' : 'no'}\n`);
