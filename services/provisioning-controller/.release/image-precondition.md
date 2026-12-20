---
bump: minor
---
New `requireImageBeforeDeploy` option in the `sshEntry` section, off by default. When on, the first deploy is refused unless the app host reports that it already holds the tenant image, and nothing is started; the host's `prefetch` verb is available to fetch an image ahead of time.
