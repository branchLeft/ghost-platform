# contracts.ts

## Refusal codes

`RefusalCode` is a set of stable strings: they are logged and tested, so a
name is never reused for another meaning.

| Code | Meaning |
| --- | --- |
| `internal-error` | A dependency (verifier or credential store) failed; the gateway fails closed. |
| `signature-refused` | The signature check refused the request (unsigned, presigned, bad signature, unknown key). |
| `credential-not-active` | The credential exists but is not currently usable (see `CredentialState`). |
| `credential-invalid` | The credential record is malformed, for example an empty or multi-segment folder. |
| `profile-not-allowed` | The credential is valid, but not on this listener: a media credential on the state endpoint, or the reverse. |
| `operation-not-allowed` | The request is not one of the seven shapes Ghost sends. |
| `target-malformed` | The request target is malformed or uses an encoding trick. |
| `bucket-not-allowed` | The request names a bucket other than the tenant's assigned bucket. |
| `key-outside-folder` | The object key is outside the tenant's folder. |
| `multipart-not-allowed` | The request is a multipart call (create, part, complete or abort). Refused before the body is read; not retryable as sent, so the object must be sent in one request. |
| `rate-limited` | The tenant is over its request rate. Retryable: the SDK retries a SlowDown. |
| `writes-disabled` | Writes are switched off for this tenant or for every tenant. Reads still work. |
| `upstream-timeout` | The storage service did not answer inside the gateway's deadline. Retryable. |
| `upstream-unavailable` | The storage service could not be reached or sent an answer the gateway cannot relay. Retryable. |
| `upstream-throttled` | The storage service kept asking the gateway to slow down until the deadline. Retryable. |
| `tenant-upload-limit` | The tenant already has its share of uploads in flight. Retryable: the SDK retries a SlowDown. |
| `body-too-large` | The body is larger than the tenant's upload ceiling. Not retryable as sent. |
| `body-incomplete` | The body ended short of, ran past, or was cut off before its declared length. |
| `file-kind-refused` | The upload is an SVG or an icon, judged by its bytes, its object name or its declared type. Nothing is stored. |
| `picture-refused` | With the picture check on, the upload is not stored: its bytes are SVG or an icon, a picture the gateway cannot read, or a file that claims to be a picture and is not one. The message is one fixed sentence and never says what was found. Not retryable as sent. |
