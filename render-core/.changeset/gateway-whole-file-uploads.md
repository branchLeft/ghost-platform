---
'@branchleft/ghost-platform-render-core': patch
---

The storage gateway's descriptor now takes each upload whole and refuses one sent in pieces, and its split threshold follows the upload ceiling.
