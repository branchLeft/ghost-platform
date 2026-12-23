---
"ghost-platform-broker": patch
---

A demo slot whose freeze after a match did not take is never reset while that freeze is owed: the broker keeps a record of it on disk, refuses every reset while it stands, and retries the freeze on a fixed pause until a confirmed detach clears it.
