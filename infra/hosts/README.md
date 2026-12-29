# infra/hosts

The Pulumi program for the estate's application and database hosts (`app1`,
`db1`), stack `branchleft-ghost-platform-hosts/production`. Its entry point is
`index.ts`.

On a push to `main`, `infra-hosts-ci.yml` plans this stack and skips its apply
job when the plan changes nothing, so no `production` approval is asked for a
no-op push. Pull requests run only the typecheck and unit tests.

## Rolling back

A push to `main` applies its head. To apply an older commit on purpose, dispatch
`infra-hosts-ci.yml` from `main` with the full sha of a commit that is on `main`:

```bash
gh workflow run infra-hosts-ci.yml --ref main -f commit=<SHA> -f allow-older-commit=true
```

or use the Run workflow button with `main` selected and the same two inputs. The
plan and apply run on that commit only; `typecheck` is not run again, since the
commit passed it on its own push. The apply always waits for the `production`
approval, a free plan included, and it refuses to run unless the plan and the apply
name the same commit.

A rollback does not last by itself. A deploy of `main`'s head that is still waiting, or is
re-run later, puts the rolled-back change back. Reject or cancel any waiting deploy first,
do not re-run one afterwards, and revert the change on `main` before the next merge.
