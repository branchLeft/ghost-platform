# ghost-platform

## 0.0.3

### Patch Changes

- 419bd04: An email address with a plus tag, such as `person+tag@`, is now an address like any other: the front door, arrival and trusted-picture mail, the alpha owner check and the request limits all use it as written. A listed address no longer admits or receives a `+signup` form of itself, and an invitation goes to the listed address itself.

## 0.0.2

### Patch Changes

- e08b4c2: The owner console's Approve and Stop buttons stay in view when a list is wider than the window.
- 17b901c: An answer typed with capitals joined by an underscore is shown back as typed, and the form is no longer withheld.
- 224438a: The trial form links to the paid sign-up only for a person who may use it.
- 2421d14: A person who already has a trial request or a trial is sent from the trial form to their trial page.
- ac87f11: The trial-ready email links to the person's trial page.
- 6909034: Tests walk a trial from the first page to its end, and publish a post through the passphrase gate on a real Ghost.
- 442f133: A listed trial owner who signs in under the derived sign-up address keeps the trusted pictures their trial allows.

## 0.0.1

### Patch Changes

- ea9e6b4: Image mirror: attest only the images that do not already verify as attested; `ATTEST_ONLY_MISSING: 'false'` attests every one again.
- d6172e1: demo-host/provision/branchleft_slot.md: the reset doc states the claim its test actually makes.
- d7d84ca: The operational runbooks for bucket fencing, backup lifecycle and tenant onboarding are no longer in this repository.
