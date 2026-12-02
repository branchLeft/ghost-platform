# runtimeDependencies.test.ts

## Why imports are checked against dependencies

The image build runs `pnpm prune --prod` after compiling, so only the packages
under `dependencies` exist at run time. `src/mailgunFields.ts` imports
`nodemailer`, which sat under `devDependencies` because the tests used it
first. Every unit and integration test passed, since the test run has the dev
packages; the built image then exited at start with `Cannot find package
'nodemailer'`, and the mail-spool proof saw the container go unhealthy half a
second after it started.

This reads every `.ts` file under `src/` and fails on any imported package
that is not listed under `dependencies`. A type-only import is erased by
`tsc`, so it is not counted. A `node:` import and a relative import are not
packages.

The first case checks the reader on each spelling (default, scoped with a deep
path, bare, re-export, type-only, relative, `node:`, dynamic), so a pattern
that matches nothing cannot pass the second. Sabotage: moving `nodemailer`
back under `devDependencies` makes the second case fail naming `nodemailer`.
