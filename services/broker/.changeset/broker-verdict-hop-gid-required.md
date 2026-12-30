---
"ghost-platform-broker": minor
---

The broker now pins render-core 0.13.0 and requires `BROKER_VERDICT_HOP_GID` at start: it refuses to start without the machine's hop group gid, rather than failing every render.
