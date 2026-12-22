---
bump: minor
---
With `source: database`, a customer's site is titled with the publication name they gave at sign-up, and opens with their tagline when they gave one. The portal database must be at migration `0033_signup_site_words` before this version is installed, or every register read fails. The app host's `tenant_entry` program must accept the `tagline` field, and a title that is not plain ASCII, before a customer who gave either is set up.
