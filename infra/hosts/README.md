# infra/hosts

The Pulumi program for the estate's application and database hosts (`app1`,
`db1`), stack `branchleft-ghost-platform-hosts/production`. Its entry point is
`index.ts`.

On a push to `main`, `infra-hosts-ci.yml` plans this stack and skips its apply
job when the plan changes nothing, so no `production` approval is asked for a
no-op push. Pull requests run only the typecheck and unit tests.
