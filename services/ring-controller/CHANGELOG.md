# @branchleft/ghost-platform-ring-controller

## 0.1.4

### Patch Changes

- 8cf3916: The register file reader opens the export once without following links or blocking, then checks and reads that handle, so a symlink, a FIFO, a directory or an oversize file is refused.
- d3bdb54: The running-site engine reader fails closed: a site that does not answer, gives a non-string client, or is asked with an id that is not plain is refused rather than read as an empty engine.

## 0.1.3

### Patch Changes

- ca6a3de: The release gate list names the `core-untouched` check in place of `overlay-check`. The gate count stays at seven, in the same order, and it mirrors `REQUIRED_GATES` in `gate-set/gate-set.mjs`.
