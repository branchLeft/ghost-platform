---
bump: minor
---
New optional `backupEnrolDir` setting, absent by default. When it is set, onboarding asks the host to enrol the tenant in the nightly backup and waits until the first backup is proven before it records the tenant as backed up. Install this version before adding the setting: an older bundle refuses a configuration that holds it.
