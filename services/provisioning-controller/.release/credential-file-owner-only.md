---
bump: patch
---
The controller refuses to start from, or keep using, an owner credential or tenant key file that another user can read; the files the control-plane role writes (root:1000 0440) are still accepted.
