---
"ghost-platform-storage-gateway": patch
---

The storage gateway can judge an upload's picture from its bytes before it is stored. With the picture check switched on (`STORAGE_GATEWAY_PICTURE_CHECK=true`, off by default), a picture it cannot read, an icon, SVG, or a file that claims to be a picture and is not one is refused with one fixed message and nothing is stored.
