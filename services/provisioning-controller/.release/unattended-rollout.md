---
bump: minor
---
An opt-in site rollout: with `rollout.enabled: true` and a list of site slugs, each run that completes its own work moves the listed sites, one at a time, to the newest accepted Ghost release, and sends a site back when it is unhealthy after its move. Off by default; with it off nothing is read, no host is asked, and output is unchanged.
