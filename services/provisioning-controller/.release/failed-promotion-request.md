---
bump: minor
---
A promotion request can be `failed`, with the step and reason it stopped at, and keeps every earlier approval, consent and failure on record. A failed request holds no live approval; asking again reopens it as pending, and approving it records a fresh approval with its own time. The state file reads requests written before these fields existed.
