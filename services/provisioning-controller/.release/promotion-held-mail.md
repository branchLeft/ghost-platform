---
bump: minor
---
A promoted site's transactional mail is held on the `stub` transport through its import and released on SMTP by a restack, sent once, before it is published; later passes ask whether the site is active again and send nothing more. The host must accept the `stub` to `SMTP` change to `mail__transport` before a controller that carries this one is used for a promotion; a direct sign-up is unchanged.
