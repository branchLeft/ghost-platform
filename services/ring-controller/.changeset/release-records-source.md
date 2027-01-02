---
'@branchleft/ghost-platform-ring-controller': minor
---

The release adapter reads the signed release records from object storage, not the GitHub Releases API. It runs no child process and makes no request to GitHub. The reader takes its endpoint, bucket, region, reader credential file and trusted keys file from the caller, and refuses with a named reason when the credential file is missing.
