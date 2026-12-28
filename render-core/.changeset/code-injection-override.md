---
"@branchleft/ghost-platform-render-core": patch
---

A site rendered with a `blocked` or `granted` code injection now carries `hostSettings__settingsOverrides__codeinjection_head` and `hostSettings__settingsOverrides__codeinjection_foot` set to the empty string, so Ghost shows its two site-wide code-injection boxes as empty and read-only in Admin. A `managed` site renders neither key.
