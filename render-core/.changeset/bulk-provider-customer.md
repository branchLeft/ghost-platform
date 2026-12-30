---
"@branchleft/ghost-platform-render-core": patch
---

`mail.bulkProvider` is a new optional field: `ours` (the default, when absent) or `customer`. A paying tenant set to `customer` renders none of the three `bulkEmail__*` keys, so Ghost reads the site's own bulk account from its settings, and turns on `mail__ownMailgun` (Ghost's `mail:ownMailgun`) for the module that sends through that account. Log-in mail is unchanged. A demo may not set it, and it may not be set beside `mail.bulk`.
