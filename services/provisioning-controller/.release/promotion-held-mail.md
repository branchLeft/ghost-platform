---
bump: minor
---
A promoted site's transactional mail is held on the `stub` transport through its import and released on SMTP by a restack before it is published; the release waits until the site is active again. The host must accept the `stub` to `SMTP` change to `mail__transport` before a controller that carries this one is used for a promotion; a direct sign-up is unchanged.
