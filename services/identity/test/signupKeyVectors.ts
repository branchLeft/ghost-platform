/** The inputs the sign-up key is held to, with their SHA-256 of the UTF-8 bytes
 * in lower-case hex. Each value was made with `shasum -a 256` on the exact bytes,
 * not by the code under test. The portal database's own test of the stored
 * `pending:<key>` placeholder is held to this same list, so the two sides that
 * must agree are checked against one set of known answers. */
export interface SignupKeyVector {
  readonly name: string;
  readonly subject: string;
  readonly key: string;
}

export const SIGNUP_KEY_VECTORS: readonly SignupKeyVector[] = [
  {
    name: 'plain',
    subject: 'abc',
    key: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
  },
  {
    name: 'upper case is not folded to lower',
    subject: 'ABC',
    key: 'b5d4045c3f466fa91fe2cc6abe79232a1a57cdf104f7a26e716e0a1e2789df78',
  },
  {
    name: 'empty',
    subject: '',
    key: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
  },
  {
    name: 'non-ASCII, composed',
    subject: 'sub-ünï-ca-d€',
    key: 'e21d31134be38f6a090fcdbad01b9e577a6df55c2b811649c6458ce4878c9781',
  },
  {
    name: 'non-ASCII, decomposed: not normalised',
    subject: 'sub-ün̈ï',
    key: '63a40bd6fba6057c7fcd0fb236a6e114558d89090b4a560034337e0227fc7680',
  },
  {
    name: 'surrounding space is not trimmed',
    subject: ' abc ',
    key: '3eaf1941003943dfaa935adecffcaaa217e290def6fb0181141ced6c9daabaad',
  },
  {
    name: 'a trailing newline is kept',
    subject: 'abc\n',
    key: 'edeaaff3f1774ad2888673770c6d64097e391bc362d7d6fb34982ddf0efd18cb',
  },
  {
    name: 'a subject as the identity service issues it',
    subject: '403689068136759299',
    key: '8163939c877daa8bee3cf95eb05c2ca619e71b990317953e60367ef9f004e27a',
  },
  {
    name: 'long',
    subject: 'a'.repeat(1000),
    key: '41edece42d63e8d9bf515a9ba6932e1c20cbc9f5a5d134645adb5db1b9737ea3',
  },
];
