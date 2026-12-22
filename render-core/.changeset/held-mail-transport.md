---
"@branchleft/ghost-platform-render-core": patch
---

`render()` takes a `mailHeld` option. With it, a queue-transport tenant with mail enabled renders Ghost's `stub` mail transport and no SMTP key, so a site made for a move sends no mail until it is published. Absent or `false` renders as before.
