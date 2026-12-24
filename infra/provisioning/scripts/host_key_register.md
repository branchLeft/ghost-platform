# host_key_register.py

## What the register is

`infra/provisioning/host-key-register.txt` holds each estate host's SSH public
host key, one line per host role, in the form `role ssh-ed25519 base64key`.
Nothing on main reads the register yet. It is kept so that a program which
connects to a host can take the host's key from here instead of trusting
whatever answers first, so a key that is wrong here would be trusted wherever
the register comes to be read. The register holds public keys only, and no
address or host name.

This tool is the checker every edit to the register must pass, and the one way a
new key is recorded.

## The two verbs

    host_key_register.py check [FILE]
    host_key_register.py record ROLE [--file FILE]

- `check` exits 0 and prints `ok: FILE` only if every line is in the format. It
  exits 1 and prints one `FILE:LINE: refused: RULE` line per fault otherwise.
- `record ROLE` reads one public key line on standard input, appends it under
  the role `ROLE`, and prints `recorded ROLE SHA256:...`. A comment field after
  the key is dropped. FILE defaults to the register beside this script's
  directory; `--file` is for tests and for a scratch copy.

The record command is the runbook's step for `app1`: pipe the host's
`/etc/ssh/ssh_host_ed25519_key.pub` into `record app1`, then compare the printed
`SHA256:...` with `ssh-keygen -lf` run on the host. The two must match. The
fingerprint is the SHA-256 of the decoded key blob, base64 without padding, which
is what `ssh-keygen -lf` prints. A public key's fingerprint is not a secret.

## What is refused

- Private key material: a `-----BEGIN` marker, a `PRIVATE KEY` word, or a PuTTY
  key-file header.
- Any host address: an IPv4 or IPv6 form, or a dotted DNS name, on any line,
  comment lines included.
- A label that reads as an address: a dot, a colon, more than one run of digits,
  or a run of more than two digits. A host is named by its role.
- A key type outside the closed list, a key that is not base64 of an SSH blob, a
  decoded type that differs from the declared one, or a blob of the wrong length.
- A duplicate role or a duplicate key.
- A register that is a symbolic link, is not a regular file, is not UTF-8, or
  already fails `check`. `record` writes nothing into such a register.
- Standard input that is empty, longer than 4096 characters, more than one line,
  or not `type base64key` with an optional comment.

A refusal names the line number and the rule. It never prints the line, because
a refused line may be exactly what must not be echoed.

## Known limits

- Two `record` runs at the same moment can lose one of the two keys. Record one
  role at a time.
- A kill at the wrong instant can leave a temporary file beside the register,
  named `.host-key-register-*.tmp`. The register itself is never partly written,
  and the temporary file is safe to delete.
