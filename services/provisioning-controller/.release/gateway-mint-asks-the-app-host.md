---
bump: minor
---

Before a tenant's media key is disabled or made through the storage gateway, the controller asks the app host whether the site's secrets are already in place, and when they are, the step is done with nothing sent, so no working key is disabled. A recorded mint is not run again. If a copy is lost after the mint is recorded and before the secrets are written, `render-host-secrets` refuses by name when the secrets template names the gateway's keys, and nothing goes live. The `storageGateway` section now needs `sshEntry`, the way the app host is asked; a configuration without it is refused when read. The step's digest is unchanged.
