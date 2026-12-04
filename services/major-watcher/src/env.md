# env.ts

## Why the names are listed once

`CLI_ENV_VARS` names the exact environment variables `cli.ts` reads, once, so
a test can check the scheduled workflow's own `env:` block against this list
rather than against a second, hand-copied list that can drift from it
silently. A workflow env-var typo would otherwise turn every future run into
a no-op indistinguishable from ntfy not being deployed yet, and nothing would
catch it. The test is `test/unit/workflowWiring.test.ts`.

## The filing variables

`FILING_TOKEN` is the filing identity's token, never the ambient Actions
token, which cannot write the workspace. `LAUNCH_ITEM` is the workspace issue
number of the launch item the filed item is added to. Both are read only when
a new major is found.
