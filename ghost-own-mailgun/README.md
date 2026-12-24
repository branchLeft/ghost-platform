# Own Mailgun for Ghost

A site whose customer chose their own Mailgun sends its single emails through the domain, region and key saved on Ghost's settings page. This folder holds:

- `branchleft-own-mailgun.ts`: the routing, compiled by esbuild into Ghost's `core/server/lib/mail/` beside the mailer. The mailer's `send()` calls it first.
- `patch.ts`: the image-build patch. It adds that one call to the mailer, and one mark to each of the two allowed callers in Ghost's compiled core.
- the two `*.test.ts` files, run with `node --experimental-strip-types --test ghost-own-mailgun/*.test.ts`.

## Routing

- Switch off (`mail:ownMailgun` absent or not `true`): nothing changes.
- Switch on, and `bulkEmail:mailgun` present in the config: every single email is refused, with one log line each. Ghost prefers that config over the saved settings, so newsletters would go through our server.
- Switch on, no key saved: only an email marked with `Symbol.for('branchleft.mail.beforeOwnKey')` goes through our transport (the set-password link and the staff device code). Every other email is refused.
- Key saved: nothing goes through our transport. The domain must be saved too; a missing domain or base URL is refused, naming the setting and no value. Ghost has no default base URL (its default is null), so a missing base URL is refused, not filled in.
- A Mailgun failure is an error back to Ghost's caller. The key is never in an error or a log line.

Sender with a key: `"<caller's name, or the site title>" <noreply@saved domain>`. Reply-To is the caller's `replyTo`, or the caller's own address.

## Image build: which Ghost versions

The patch reads the installed Ghost's version from its `package.json` and takes the shape for it from `SHAPES` in `patch.ts`:

| Ghost | Device code is sent from |
| --- | --- |
| 6.78.0 | `server/auth/session/session-service.js` |
| 6.85.0 | `server/auth/emails/sign-in-code.js` |

Both shapes patch the set-password link in `server/auth/passwordreset.js` and the mailer in `server/lib/mail/ghost-mailer.js`.

**A version not in the table is a hand check.** The patch tries the newest shape against it, and accepts it only if every edit matches exactly once. A Ghost update that does not touch these files passes. One that moves a caller fails the image build and names the file. Then someone reads the new Ghost source, adds its shape to `SHAPES`, and rebuilds.

Every edit must match exactly once, and each patched file must parse. Nothing is written unless all edits are good.

## Known limits

- The patterns were checked against the TypeScript sources of 6.78.0 and 6.85.0, and the mailer's JavaScript, not against the compiled text. CI's image build is the proof of the compiled text.
- The `bulkEmail:mailgun` guard is only as good as the site's config. Setting the switch on a site with that config is refused on purpose; the settings change that keeps it off is a separate change.
