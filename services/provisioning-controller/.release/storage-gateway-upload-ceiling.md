---
bump: minor
---
Storage gateway settings: the controller refuses to start when `storageGateway.uploadCeilingMib` is above 128 (it is required, with no default), and each tenant's split threshold is the upload ceiling plus one byte. Tenants are re-rendered before the gateway that refuses their split uploads is deployed.
