# localPartBinding.ts

## localPartDiffers

The one comparison behind a credential's From local part binding, kept in a
module of its own so a test can replace exactly this function and show the
refusal depends on it (`test/unit/bindingSabotage.test.ts`). The rule it
implements, and why, is senderAuthorization.md#the-local-part-binding.

Callers pass an address that already has a domain, so the last `@` splits it.
The comparison is lower-cased and whole-string, never a prefix or suffix, so a
slot cannot send as another slot's address by differing in case or by
extension. `null` (an unbound credential) never differs.
