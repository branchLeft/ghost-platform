/**
 * The `Renderer` seam (`render.ts`), filled — the plugin `server.ts` loads
 * via `BROKER_RENDERER_MODULE` in a real deploy. Carries no rendering
 * logic of its own, and no validation: `descriptor` reaching `render()`
 * has already passed `validate()` in `app.ts`'s `handleReconcile`.
 * See renderCorePlugin.md#rendercoreplugin.
 */

import { render } from '@branchleft/ghost-platform-render-core';
import { verdictHopGidFromEnv, zonesFromEnv } from '../config.js';
import type { Renderer } from '../render.js';
import type { SeamMarker } from '../seamReadiness.js';

const renderer: Renderer & SeamMarker = {
  real: true,
  async render(descriptor) {
    // The hop group is read on every render and refuses when missing: no default.
    return render(descriptor, zonesFromEnv(process.env), undefined, {
      verdictHopGid: verdictHopGidFromEnv(process.env),
    });
  },
};

export default renderer;
