---
bump: minor
---
A promoted site's mail is held on the `stub` transport through its import and released on SMTP by a restack before it is published, so the import's own mail is no longer sent. The host must accept the `stub` to `SMTP` change to `mail__transport` before a controller that carries this one is used for a promotion; a direct sign-up is unchanged.
