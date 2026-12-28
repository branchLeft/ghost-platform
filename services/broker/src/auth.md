# auth.ts

## verifyRequest check order

Checked in this order deliberately:

1. **Format** (timestamp, nonce shape) — free, and a malformed nonce must
   never reach the store below regardless of what else is wrong.
2. **The replay window, including the process-start floor** — stateless, no
   side effect, so checking it before the signature costs nothing and
   rejects a stale or replayed-after-restart request before the expensive
   step. A timestamp older than `processStartSeconds` is refused
   unconditionally: the nonce store is in-memory, so a restart forgets
   every nonce it had claimed, and a request captured seconds before a
   restart can otherwise still be inside an ordinary window (default 60s,
   up to 3600s) once the process comes back.
3. **The signature** — the only step with real cost, and the one that
   actually authenticates the caller.
4. **The nonce claim, last, and only once the signature has verified.**
   Claiming first would let anyone — signed or not — burn a nonce by
   sending its shape with a garbage signature, denying the legitimate
   signer the one nonce they meant to use. This ordering is a control in
   its own right: `auth.test.ts` proves it by sabotage — moving the claim
   above the signature check turns that regression test red.

## One check, two answers

`checkRequest` is the one place the order above lives. It returns a fixed
code (`timestamp`, `nonce`, `signature-missing`, `window`, `before-start`,
`signature`, `replay`) and `verifyRequest` puts the broker's own words to it.
The verdict host answers with the code itself, because its refusal codes are
the labels of `verdict_host_refused_total`; see `signedRequestScheme.md`. A
new code is a change to that metric too, so it is added together with its
consumers, never alone.

## The promotion key (a route-specific second key)

`BROKER_PROMOTION_VERIFY_KEY_FILE` names the provisioning controller's public key. It is
accepted only on the promotion routes (`PROMOTION_ROUTE_IDS` in `auth.ts`: `POST /demo-drain`
and `POST /demo-undrain`), and only as a fallback after the main key. Every other route,
`POST /image` included, verifies with the main key alone, so this key cannot reconcile,
reset, stop, freeze or push an image. Unset, it changes nothing.
