---
bump: minor
---

Before a tenant's media key is disabled or made through the storage gateway, the controller asks the app host whether the site's secrets are already in place, and refuses the step by name when they are, so no working key is disabled. The `storageGateway` section now needs `sshEntry`, the way the app host is asked; a configuration without it is refused when read. The step's digest is unchanged.
