---
bump: minor
---
The controller can read the newest accepted Ghost release from the release records in our own storage, when a `releaseRecord` block is configured. Off by default; nothing is read without the block, and it refuses to start if its trusted keys file is missing or holds no key.
