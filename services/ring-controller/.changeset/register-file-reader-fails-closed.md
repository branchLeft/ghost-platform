---
"@branchleft/ghost-platform-ring-controller": patch
---

The register file reader opens the export once without following links or blocking, then checks and reads that handle, so a symlink, a FIFO, a directory or an oversize file is refused.
