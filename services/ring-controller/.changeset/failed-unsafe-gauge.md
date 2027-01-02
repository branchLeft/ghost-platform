---
'@branchleft/ghost-platform-ring-controller': patch
---

Adds the failed-unsafe gauge writer (`markFailedUnsafe`, `clearFailedUnsafe`) and `withFailedUnsafeGauge`, a wrapper for the bump's `page` dependency. Not yet wired: the host entry does not use the wrapper, so the running controller writes no gauge until it does.
