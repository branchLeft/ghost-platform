---
bump: minor
---
A tenant can read its own open Essentials request with GET /tenants/{tenant}/promotion-requests, using its own credential. It answers 404 request-not-found when the tenant has no open request, and never another tenant's request.
