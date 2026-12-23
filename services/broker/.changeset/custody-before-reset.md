---
'ghost-platform-broker': patch
---

The demo kill path writes its custody record before any reset: freeze, then custody, then reset. Nothing calls it yet.
