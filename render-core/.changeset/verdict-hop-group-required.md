---
"@branchleft/ghost-platform-render-core": minor
---

**Breaking, for a caller of `render()` with a production verdict source:** `RenderOptions.verdictHopGid` is now required. A render that names the production verdict source fails without it. The verdict host end's inbound socket lives in the slot's own subpath of the machine's hop volume, and the sidecar takes the hop group as its only supplementary group.
