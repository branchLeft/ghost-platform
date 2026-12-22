---
bump: minor
---
A database customer's stack can now be built with mail on, signed in as the site's own host and sent through the host's mail spool; with media on the storage gateway; and with a folder prefix on `s3` media so that customers sharing one bucket stay apart. Three optional `customerStack` facts carry what a gateway customer needs (`gatewayAddress`, `mediaAddress` and `gatewayRegion`), and a register row that needs a fact the configuration leaves out is refused by name, as is a media folder that is not one plain folder name.
