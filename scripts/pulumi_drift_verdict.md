# Pulumi drift verdict

`pulumi_drift_verdict.py` judges the nightly drift check, `.github/workflows/pulumi-drift-check.yml`. That workflow asks, for each Pulumi stack this repository applies from CI (`infra/hosts` and `infra/demo-host`), what `pulumi preview --refresh` of the default branch's head would change. The refresh reads the running resources from the cloud provider, so a change made by hand or by another tool shows up. The workflow applies nothing, writes no state and files no issue: a red scheduled run is the signal.

The script has three commands, one per kind of job.

## `guard`: is an apply in flight?

Run by the `guard` job, which holds only `contents: read` and `actions: read`, no environment and no secret. For each stack it reads, from the Actions API, every push run of the stack's apply workflow that is `queued`, `in_progress`, `waiting`, `pending` or `requested` (the last two are how a run looks in the moment after a push), then the jobs of each such run.

- The stack is **SKIPPED** if one of those runs has its apply job not completed, or has not listed it yet (the run has not reached it and may still apply). No pulumi command runs for it. This is not red: a merged change that waits for its apply approval is not drift.
- The stack is **UNREADABLE** if any read fails, answers something that is not a whole page (fewer items than `total_count`), or lacks a run id or a job name or status. A read that failed is never SKIPPED and never read as nothing in flight.
- Otherwise the stack proceeds.

The stack's apply job is named by the workflow that applies it (`WATCHED` in the script); `test_pulumi_drift_check_workflow.py` holds those names equal to the workflows', so a renamed job fails a test rather than leaving the guard watching nothing.

## `check`: one stack's verdict

Run by each stack job after its preview. The inputs are the preview's outcome, `preview.json`, the `plan-has-changes` verdict, and a fingerprint of the stack's exported state taken before and after the previews (a hash only, never the export).

| Verdict | Meaning | Run |
| --- | --- | --- |
| CLEAN | the preview succeeded, parsed, reported no error, left the state as found, and `plan-has-changes` says nothing changes | green |
| DRIFT | the refreshed preview lists changes, or `plan-has-changes` and the steps disagree | red |
| UNREADABLE | no preview, a preview that is not a preview, an error diagnostic, a missing or empty or changed state fingerprint, or no verdict from `plan-has-changes` | red |
| SKIPPED | the guard found an apply in flight for the stack | green |

DRIFT reports the changed resources as a count and the operations as counts (`update=2`); it never prints a resource name, a URN or a value. A changed resource is counted once however many steps list it, so a replacement is one resource. An error diagnostic's first line is the reason of an UNREADABLE, cleaned to printable ASCII with anything that could break a table or a link replaced, and cut at 120 characters.

## `overview`: one table, red unless every stack is clean or skipped

Reads each stack's guard answer and job outputs from the environment, checks each against its fixed form before printing it, and exits 1 if any stack is not CLEAN or SKIPPED. A job that gave no verdict is UNREADABLE and says how it ended. A guard that crashed or answered nothing is UNREADABLE.

## What the first night may look like

`plan-has-changes` has not been given a `--refresh` preview or a plan saved with a refresh before. A shape it does not know is read as changes, so the first run may be red on both stacks as DRIFT with the reason "plan-has-changes says changes, but no resource step changes". That fails closed. Read the stack's own job summary: if the counts are `none` and the changed resources are 0, it is most likely that shape, not drift.

## Tests

`test_pulumi_drift_verdict.py` covers the verdict, the guard and the overview; `test_pulumi_drift_check_workflow.py` pins the workflow to the plan jobs it copies and carries a sabotage test per stack. Both run in `repo-tooling-ci.yml`, and the script is type-checked there with `mypy --strict`.
