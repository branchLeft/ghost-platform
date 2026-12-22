---
bump: minor
---

Before a tenant's media key is disabled or made through the storage gateway, the controller asks the app host whether the site already has its secrets, and refuses the step by name when it does, so a lost record of finished steps cannot replace a working key. The `storageGateway` section now needs `sshEntry`, the way the app host is asked; a configuration without it is refused when read. The step's digest is unchanged.
