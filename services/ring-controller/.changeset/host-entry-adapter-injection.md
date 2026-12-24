---
"@branchleft/ghost-platform-ring-controller": patch
---

The host entry takes its adapters by injection and refuses, by name, each one left out. It now refuses the hold sink as well as the membership source, the release, the release gates, the per-tenant bump and the health and reported-error probes. A tick given every adapter runs and exits 0 when the release completes, and exits non-zero, naming the reason, when it is held.
