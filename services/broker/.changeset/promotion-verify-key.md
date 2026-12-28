---
"ghost-platform-broker": patch
---

The broker takes the provisioning controller's key as a second, route-specific key (`BROKER_PROMOTION_VERIFY_KEY_FILE`), accepted on the promotion routes `POST /demo-drain` and `POST /demo-undrain` only. The main key is unchanged; unset, nothing changes.
