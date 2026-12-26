---
"ghost-platform-broker": patch
---

The lifecycle heartbeat's unhealthy-slot count counts only slots the broker shows as broken (phase error, or running and not healthy, or no usable answer). A free slot is not counted.
