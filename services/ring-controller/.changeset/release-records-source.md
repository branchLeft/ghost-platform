---
"@branchleft/ghost-platform-ring-controller": patch
---

The release source reads the signed release records from our own object storage under `release-records/v1/`, and verifies each record's signature in process before using it. It no longer asks GitHub or runs a verifier process. The read-only key is a file path (`RING_CONTROLLER_RELEASE_READER_KEY_FILE`), refused by name when unset.
