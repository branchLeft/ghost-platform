---
"@branchleft/ghost-platform-render-core": minor
---

The demo host's mail spool takes its drain token as `SHIM_DRAIN_TOKEN_SHA256`, the SHA-256 of the token, the same as the customers' host, and no longer the plain `SHIM_DRAIN_TOKEN`. The posture check refuses the plain token on either form. Both goldens pin the image that reads a hash (`mailgun-shim` `02f1abd4`); the demo spool proof passes the hash and keeps the plain token only as its bearer.
