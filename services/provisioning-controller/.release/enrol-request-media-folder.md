---
bump: minor
---
The controller's backup enrolment request now carries the tenant's media bucket and folder, both or neither, on every request including re-requests after an incomplete result, and refuses a pair outside the root side's shape before writing anything.
