---
"ghost-platform-broker": patch
---

The expiry reaper takes the stop lock as well as the build lock, so a purge never frees a slot a stop is about to reset; a sweep that finds either lock held is skipped.
