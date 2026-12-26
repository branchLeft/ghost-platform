// Positive control for the isolation check; run.ts reads its one line.
import { hasDefaultRoute } from './network.js';

process.stdout.write(`isolation: default_route=${hasDefaultRoute() ? 'yes' : 'no'}\n`);
