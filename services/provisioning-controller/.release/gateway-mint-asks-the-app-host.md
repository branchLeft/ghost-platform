---
bump: minor
---

Before a tenant's media key is disabled or made through the storage gateway, the controller asks the app host whether the site's secrets are already in place, and when they are, the step is done with nothing sent, so no working key is disabled. A recorded mint is asked whether it still holds: while the app host says the secrets are in place, or a copy is held, it does; otherwise it runs again, so a key lost before the secrets were written is replaced. The `storageGateway` section now needs `sshEntry`, the way the app host is asked; a configuration without it is refused when read. The step's digest is unchanged.
