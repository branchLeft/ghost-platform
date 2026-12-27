---
"@branchleft/ghost-platform-ring-controller": patch
---

The running-site engine reader fails closed: a site that does not answer, gives a non-string client, or is asked with an id that is not plain is refused rather than read as an empty engine.
