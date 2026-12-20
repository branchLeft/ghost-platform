---
bump: minor
---
The promotion's bundle now goes from the demo host straight into the tenant host through a pipe, over the host's own verbs (send-bundle, discard-bundle, import-key, import-status, import-reset, import-publishing, import), with the idle limit stopping at the last byte. Switched off unless a promotion is configured.
