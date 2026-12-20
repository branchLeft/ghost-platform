---
bump: minor
---
The database settings accept `tls: "off"` when `host` is an absolute directory path (a Unix socket directory), as they already did for a loopback address, so the controller and the provisioning API can reach the portal database over a socket with no TLS.
