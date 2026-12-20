---
bump: minor
---
New `offlineAttestation` option in the `sshEntry` section, off by default. When set, the first deploy reads the image's signed proof from the release-records bucket, checks it names the digest, and sends it to the app host's `prefetch`, which verifies it offline. A missing, oversized or mismatched proof, or a host that does not pass it, stops the deploy before anything starts.
