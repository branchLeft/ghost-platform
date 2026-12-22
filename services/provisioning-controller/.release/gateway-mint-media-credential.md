---
bump: minor
---
A tenant whose media runs through the storage gateway gets its media key from the gateway's admin interface: the `mint-media-credential` step is served by a new `storageGateway` configuration section (the admin origin, its CA file, the controller's Ed25519 key file, and the upload ceiling), and the gateway's key id and secret go into the site's secrets file from a hand-over that is discarded once the host holds them. Absent the section, the step is refused as before.
