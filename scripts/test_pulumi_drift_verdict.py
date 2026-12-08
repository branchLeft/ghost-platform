#!/usr/bin/env python3
"""Tests for pulumi_drift_verdict: only one input combination is CLEAN, every other is red,
and a stack is SKIPPED only when the guard read the Actions API and found an apply in flight.

Each test below changes one input from the clean combination. See pulumi_drift_verdict.md.
Run: python3 -m unittest discover -s scripts -p 'test_pulumi_drift_verdict.py'
"""

from __future__ import annotations

import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import pulumi_drift_verdict as verdict

BEFORE = "a" * 64
AFTER = "a" * 64
CHANGED = "b" * 64
ROOT_ONLY = json.dumps({"steps": [{"op": "same", "urn": "urn:x"}], "changeSummary": {"same": 3}})


def preview(*ops: str) -> str:
    return json.dumps({"steps": [{"op": op, "urn": f"urn:{n}"} for n, op in enumerate(ops)]})


def decide(
    outcome: str = "success",
    text: str | None = ROOT_ONLY,
    has_changes: str = "false",
    before: str = BEFORE,
    after: str = AFTER,
) -> verdict.Verdict:
    return verdict.decide(outcome, text, has_changes, before, after)


class DecideTests(unittest.TestCase):
    def test_the_one_clean_combination_is_clean(self) -> None:
        self.assertEqual(decide().verdict, verdict.CLEAN)

    def test_a_clean_stack_with_a_stack_reference_read_is_clean(self) -> None:
        self.assertEqual(decide(text=preview("same", "read")).verdict, verdict.CLEAN)

    def test_a_failed_preview_is_unreadable_whatever_else_says(self) -> None:
        for outcome in ("failure", "cancelled", "skipped", ""):
            with self.subTest(outcome=outcome):
                self.assertEqual(decide(outcome=outcome).verdict, verdict.UNREADABLE)

    def test_a_missing_or_broken_preview_is_unreadable(self) -> None:
        for text in (None, "", "not json", "[]", "{}", '{"steps": 3}', '{"steps": [3]}', '{"steps": [{}]}'):
            with self.subTest(text=text):
                self.assertEqual(decide(text=text).verdict, verdict.UNREADABLE)

    def test_a_missing_fingerprint_is_unreadable(self) -> None:
        for before, after in (("", AFTER), (BEFORE, ""), ("short", "short"), (verdict.EMPTY_INPUT_HASH,) * 2):
            with self.subTest(before=before, after=after):
                self.assertEqual(decide(before=before, after=after).verdict, verdict.UNREADABLE)

    def test_a_state_that_changed_during_the_check_is_unreadable_even_if_the_preview_is_clean(self) -> None:
        result = decide(after=CHANGED)
        self.assertEqual(result.verdict, verdict.UNREADABLE)
        self.assertEqual(result.reason, verdict.REASON_STATE_CHANGED)

    def test_each_changing_operation_is_drift(self) -> None:
        for op in ("create", "update", "replace", "delete", "create-replacement", "delete-replaced"):
            with self.subTest(op=op):
                result = decide(text=preview("same", op), has_changes="true")
                self.assertEqual(result.verdict, verdict.DRIFT)
                self.assertEqual(result.counts, {op: 1})
                self.assertEqual(result.resources, 1)

    def test_a_clean_verdict_that_contradicts_the_steps_is_drift(self) -> None:
        result = decide(text=preview("same", "update"), has_changes="false")
        self.assertEqual(result.verdict, verdict.DRIFT)
        self.assertEqual(result.reason, verdict.REASON_CONTRADICTION)

    def test_changes_with_no_resource_step_is_drift_and_says_why(self) -> None:
        result = decide(has_changes="true")
        self.assertEqual(result.verdict, verdict.DRIFT)
        self.assertEqual(result.reason, verdict.REASON_NO_STEPS)
        self.assertEqual(result.resources, 0)

    def test_no_verdict_from_plan_has_changes_is_never_clean(self) -> None:
        for value in ("", "maybe", "True", "FALSE"):
            with self.subTest(value=value):
                self.assertEqual(decide(has_changes=value).verdict, verdict.UNREADABLE)

    def test_counts_are_by_operation_and_leave_same_out(self) -> None:
        result = decide(text=preview("same", "update", "update", "delete"), has_changes="true")
        self.assertEqual(result.counts, {"update": 2, "delete": 1})
        self.assertEqual(verdict.format_counts(result.counts), "delete=1 update=2")
        self.assertEqual(verdict.format_counts({}), "none")

    def test_an_odd_operation_name_is_counted_as_other_and_never_printed(self) -> None:
        result = decide(text=preview("update", "Bad Op; rm"), has_changes="true")
        self.assertEqual(result.counts, {"update": 1, "other": 1})


class ResourceCountTests(unittest.TestCase):
    """The changed resources are counted by distinct URN; a URN itself is never kept."""

    @staticmethod
    def steps(*pairs: tuple[str, str | None]) -> str:
        return json.dumps({"steps": [{"op": op, **({"urn": urn} if urn is not None else {})} for op, urn in pairs]})

    def test_a_replacement_is_one_resource_however_many_steps_it_lists(self) -> None:
        text = self.steps(("create-replacement", "urn:a"), ("replace", "urn:a"), ("delete-replaced", "urn:a"), ("same", "urn:b"))
        self.assertEqual(decide(text=text, has_changes="true").resources, 1)

    def test_two_changed_urns_are_two_resources_and_an_unchanged_one_is_none(self) -> None:
        text = self.steps(("update", "urn:a"), ("delete", "urn:b"), ("same", "urn:c"), ("read", "urn:d"))
        self.assertEqual(decide(text=text, has_changes="true").resources, 2)

    def test_a_changing_step_with_no_urn_still_counts_as_a_resource(self) -> None:
        text = self.steps(("update", None), ("update", None), ("update", ""))
        self.assertEqual(decide(text=text, has_changes="true").resources, 3)

    def test_a_clean_preview_changes_no_resource(self) -> None:
        self.assertEqual(decide().resources, 0)

    def test_a_non_string_urn_is_not_kept(self) -> None:
        text = json.dumps({"steps": [{"op": "update", "urn": {"a": 1}}]})
        self.assertEqual(decide(text=text, has_changes="true").resources, 1)


def with_diagnostics(*diagnostics: object, ops: tuple[str, ...] = ("same",)) -> str:
    return json.dumps({"steps": [{"op": op} for op in ops], "diagnostics": list(diagnostics)})


class DiagnosticsTests(unittest.TestCase):
    def test_an_error_diagnostic_is_unreadable_not_drift_and_says_its_summary(self) -> None:
        text = with_diagnostics({"severity": "error", "message": "failed to read hcloud server\ndetail line two"})
        for has_changes in ("true", "false"):
            with self.subTest(has_changes=has_changes):
                result = decide(text=text, has_changes=has_changes)
                self.assertEqual(result.verdict, verdict.UNREADABLE)
                self.assertEqual(result.reason, f"{verdict.REASON_PREVIEW_ERROR}: failed to read hcloud server")
                self.assertNotIn("detail line two", result.reason)

    def test_an_error_diagnostic_beside_a_listed_change_is_still_unreadable(self) -> None:
        text = with_diagnostics({"severity": "error", "message": "boom"}, ops=("same", "update"))
        self.assertEqual(decide(text=text, has_changes="true").verdict, verdict.UNREADABLE)

    def test_a_warning_or_info_diagnostic_is_not_an_error(self) -> None:
        text = with_diagnostics({"severity": "warning", "message": "w"}, {"severity": "info", "message": "i"})
        self.assertEqual(decide(text=text).verdict, verdict.CLEAN)

    def test_the_summary_is_one_clean_printable_line(self) -> None:
        raw = "\x1b[31m  error: bad | `x` <b> [y](z) $HOMEé\x07 \x1b[0m\nsecond"
        line = verdict.summary_line(raw)
        self.assertEqual(line, "error: bad ? ?x? ?b? ?y?(z) ?HOME??")
        self.assertNotIn("second", line)
        for char in "|`<>[]$\\&":
            self.assertNotIn(char, line)

    def test_the_summary_is_cut_and_has_a_fallback(self) -> None:
        self.assertEqual(len(verdict.summary_line("x" * 500)), verdict.SUMMARY_LIMIT)
        for message in (None, 3, "", "\n \n", "\x1b[0m"):
            with self.subTest(message=message):
                self.assertEqual(verdict.summary_line(message), "no message")

    def test_a_reason_with_a_summary_cannot_break_the_job_output(self) -> None:
        text = with_diagnostics({"severity": "error", "message": "a\nverdict=CLEAN"})
        result = decide(text=text)
        self.assertNotIn("\n", result.reason)


class FilesTests(unittest.TestCase):
    def run_check(self, text: str | None, env: dict[str, str], stack: str = "hosts") -> tuple[int, str, str]:
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            path = root / "preview.json"
            if text is not None:
                path.write_text(text, encoding="utf-8")
            output, summary = root / "output", root / "summary"
            output.touch()
            summary.touch()
            with mock.patch.dict(os.environ, env, clear=True):
                code = verdict.check(stack, path, output, summary)
            return code, output.read_text(encoding="utf-8"), summary.read_text(encoding="utf-8")

    def good_env(self) -> dict[str, str]:
        return {
            "PREVIEW_OUTCOME": "success",
            "HAS_CHANGES": "false",
            "STATE_BEFORE": BEFORE,
            "STATE_AFTER": AFTER,
        }

    def test_clean_exits_zero_and_writes_the_outputs_and_one_row(self) -> None:
        code, output, summary = self.run_check(ROOT_ONLY, self.good_env())
        self.assertEqual(code, 0)
        self.assertIn("verdict=CLEAN\n", output)
        self.assertIn("counts=none\n", output)
        self.assertIn("resources=0\n", output)
        self.assertIn("| hosts | CLEAN | none | 0 |", summary)

    def test_drift_exits_one_and_counts_the_changed_resources(self) -> None:
        env = dict(self.good_env(), HAS_CHANGES="true")
        code, output, summary = self.run_check(preview("update", "delete"), env)
        self.assertEqual(code, 1)
        self.assertIn("verdict=DRIFT\n", output)
        self.assertIn("resources=2\n", output)
        self.assertIn("| hosts | DRIFT | delete=1 update=1 | 2 |", summary)

    def test_a_missing_preview_file_is_unreadable_and_exits_one(self) -> None:
        code, output, _ = self.run_check(None, self.good_env())
        self.assertEqual(code, 1)
        self.assertIn("verdict=UNREADABLE\n", output)

    def test_an_empty_environment_is_unreadable(self) -> None:
        code, output, _ = self.run_check(ROOT_ONLY, {})
        self.assertEqual(code, 1)
        self.assertIn("verdict=UNREADABLE\n", output)

    def test_an_error_diagnostic_is_unreadable_in_the_outputs_with_its_summary(self) -> None:
        text = with_diagnostics({"severity": "error", "message": "provider said no\nsecret=hunter2"})
        code, output, summary = self.run_check(text, self.good_env())
        self.assertEqual(code, 1)
        self.assertIn("verdict=UNREADABLE\n", output)
        self.assertIn("provider said no", summary)
        self.assertNotIn("hunter2", output + summary)

    def test_no_resource_name_or_value_reaches_the_summary_or_the_outputs(self) -> None:
        secret = {
            "steps": [
                {
                    "op": "update",
                    "urn": "urn:pulumi:production::p::hcloud:index/server:Server::secret-host-name",
                    "newState": {"inputs": {"token": "hunter2"}},
                }
            ]
        }
        env = dict(self.good_env(), HAS_CHANGES="true")
        _, output, summary = self.run_check(json.dumps(secret), env)
        for text in (output, summary):
            self.assertNotIn("secret-host-name", text)
            self.assertNotIn("hcloud", text)
            self.assertNotIn("hunter2", text)


HOSTS_APPLY = verdict.WATCHED["hosts"].job
DEMO_APPLY = verdict.WATCHED["demo-host"].job
HOSTS_WORKFLOW = verdict.WATCHED["hosts"].workflow
DEMO_WORKFLOW = verdict.WATCHED["demo-host"].workflow


def active(workflow: str, run_id: int, name: str, status: str) -> verdict.ActiveRun:
    return verdict.ActiveRun(workflow, run_id, ((name, status), ("Hosts stack", "completed")))


class GuardDecisionTests(unittest.TestCase):
    def test_no_run_in_flight_proceeds(self) -> None:
        for stack in verdict.STACKS:
            with self.subTest(stack=stack):
                self.assertEqual(verdict.guard_decision(stack, []), verdict.Guard(verdict.PROCEED))

    def test_an_api_error_is_unreadable_never_skipped(self) -> None:
        for stack in verdict.STACKS:
            with self.subTest(stack=stack):
                self.assertEqual(verdict.guard_decision(stack, None), verdict.Guard(verdict.UNREAD))

    def test_each_not_completed_status_of_the_stacks_apply_defers(self) -> None:
        for status in ("queued", "in_progress", "waiting", "pending", "requested"):
            with self.subTest(status=status):
                found = verdict.guard_decision("hosts", [active(HOSTS_WORKFLOW, 7, HOSTS_APPLY, status)])
                self.assertEqual(found, verdict.Guard(verdict.DEFER, HOSTS_WORKFLOW, 7))

    def test_a_completed_apply_does_not_defer(self) -> None:
        found = verdict.guard_decision("hosts", [active(HOSTS_WORKFLOW, 7, HOSTS_APPLY, "completed")])
        self.assertEqual(found.state, verdict.PROCEED)

    def test_the_other_stacks_apply_in_flight_does_not_defer(self) -> None:
        demo_run = active(DEMO_WORKFLOW, 7, DEMO_APPLY, "waiting")
        self.assertEqual(verdict.guard_decision("hosts", [demo_run]).state, verdict.PROCEED)
        self.assertEqual(verdict.guard_decision("demo-host", [demo_run]), verdict.Guard(verdict.DEFER, DEMO_WORKFLOW, 7))

    def test_the_other_stacks_apply_job_name_in_the_same_workflow_does_not_defer(self) -> None:
        # The name is the key, not the workflow alone: only the stack's own apply job counts.
        run_in_flight = verdict.ActiveRun(HOSTS_WORKFLOW, 7, ((DEMO_APPLY, "waiting"), (HOSTS_APPLY, "completed")))
        self.assertEqual(verdict.guard_decision("hosts", [run_in_flight]).state, verdict.PROCEED)

    def test_an_active_run_with_no_listed_apply_job_defers_because_it_may_still_apply(self) -> None:
        bare = verdict.ActiveRun(DEMO_WORKFLOW, 9, (("Demo host stack", "in_progress"),))
        self.assertEqual(verdict.guard_decision("demo-host", [bare]), verdict.Guard(verdict.DEFER, DEMO_WORKFLOW, 9))
        self.assertEqual(verdict.guard_decision("demo-host", [verdict.ActiveRun(DEMO_WORKFLOW, 9, ())]).state, verdict.DEFER)

    def test_a_run_of_another_workflow_does_not_defer(self) -> None:
        other = verdict.ActiveRun("some-other.yml", 9, ())
        for stack in verdict.STACKS:
            with self.subTest(stack=stack):
                self.assertEqual(verdict.guard_decision(stack, [other]).state, verdict.PROCEED)

    def test_the_lowest_run_id_is_named_so_the_answer_does_not_depend_on_order(self) -> None:
        runs = [active(HOSTS_WORKFLOW, 30, HOSTS_APPLY, "waiting"), active(HOSTS_WORKFLOW, 20, HOSTS_APPLY, "queued")]
        self.assertEqual(verdict.guard_decision("hosts", runs).run_id, 20)
        self.assertEqual(verdict.guard_decision("hosts", list(reversed(runs))).run_id, 20)


class FakeApi:
    """GetJson over a fixed table of answers; a path not in the table raises ApiError."""

    def __init__(self, answers: dict[str, object]) -> None:
        self.answers = answers
        self.paths: list[str] = []

    def __call__(self, path: str) -> object:
        self.paths.append(path)
        if path not in self.answers:
            raise verdict.ApiError("no answer")
        answer = self.answers[path]
        if isinstance(answer, Exception):
            raise answer
        return answer


REPO = "branchLeft/ghost-platform"


def runs_path(workflow: str, status: str) -> str:
    return f"repos/{REPO}/actions/workflows/{workflow}/runs?status={status}&per_page=100&event=push"


def jobs_path(run_id: int) -> str:
    return f"repos/{REPO}/actions/runs/{run_id}/jobs?per_page=100"


def quiet_answers() -> dict[str, object]:
    answers: dict[str, object] = {}
    for watch in verdict.WATCHED.values():
        for status in verdict.ACTIVE_STATUSES:
            answers[runs_path(watch.workflow, status)] = {"total_count": 0, "workflow_runs": []}
    return answers


def with_run(answers: dict[str, object], stack: str, status: str, run_id: int, job_status: str) -> dict[str, object]:
    """One active run of the stack's workflow, listing the stack's apply job in `job_status`."""
    watch = verdict.WATCHED[stack]
    answers[runs_path(watch.workflow, status)] = {"total_count": 1, "workflow_runs": [{"id": run_id}]}
    listed = [{"name": "Hosts stack", "status": "completed"}, {"name": watch.job, "status": job_status}]
    answers[jobs_path(run_id)] = {"total_count": len(listed), "jobs": listed}
    return answers


ALL_STACKS = list(verdict.STACKS)


class GuardFetchTests(unittest.TestCase):
    def test_nothing_in_flight_proceeds_for_every_stack(self) -> None:
        answers = verdict.guard_all(REPO, ALL_STACKS, FakeApi(quiet_answers()))
        self.assertEqual({s: a.state for s, a in answers.items()}, {s: verdict.PROCEED for s in ALL_STACKS})

    def test_every_not_completed_run_status_is_read(self) -> None:
        # `pending` and `requested` are the states of a run in the moment after a push.
        self.assertEqual(
            set(verdict.ACTIVE_STATUSES), {"queued", "in_progress", "waiting", "pending", "requested"}
        )
        api = FakeApi(quiet_answers())
        verdict.guard_all(REPO, ["hosts"], api)
        self.assertEqual(
            [p for p in api.paths if "/runs?" in p],
            [runs_path(HOSTS_WORKFLOW, status) for status in verdict.ACTIVE_STATUSES],
        )

    def test_a_run_found_only_as_pending_or_requested_defers_its_stack(self) -> None:
        for status in ("pending", "requested"):
            with self.subTest(status=status):
                answers = with_run(quiet_answers(), "hosts", status, 41, "queued")
                found = verdict.guard_all(REPO, ALL_STACKS, FakeApi(answers))
                self.assertEqual(found["hosts"], verdict.Guard(verdict.DEFER, HOSTS_WORKFLOW, 41))
                self.assertEqual(found["demo-host"].state, verdict.PROCEED)

    def test_a_waiting_apply_found_defers_only_its_stack(self) -> None:
        answers = with_run(quiet_answers(), "demo-host", "waiting", 555, "waiting")
        found = verdict.guard_all(REPO, ALL_STACKS, FakeApi(answers))
        self.assertEqual(found["demo-host"], verdict.Guard(verdict.DEFER, DEMO_WORKFLOW, 555))
        self.assertEqual([s for s, a in found.items() if a.state != verdict.PROCEED], ["demo-host"])

    def test_runs_are_read_for_pushes_only(self) -> None:
        api = FakeApi(quiet_answers())
        verdict.guard_all(REPO, ALL_STACKS, api)
        self.assertTrue(all("&event=push" in p for p in api.paths))
        self.assertEqual(len(api.paths), 2 * len(verdict.ACTIVE_STATUSES))

    def test_a_failed_runs_read_is_unreadable_for_that_stack_only(self) -> None:
        answers = quiet_answers()
        del answers[runs_path(HOSTS_WORKFLOW, "waiting")]
        found = verdict.guard_all(REPO, ALL_STACKS, FakeApi(answers))
        self.assertEqual(found["hosts"].state, verdict.UNREAD)
        self.assertEqual(found["demo-host"].state, verdict.PROCEED)

    def test_a_failed_read_of_the_two_added_statuses_is_unreadable_too(self) -> None:
        for status in ("pending", "requested"):
            with self.subTest(status=status):
                answers = quiet_answers()
                del answers[runs_path(DEMO_WORKFLOW, status)]
                found = verdict.guard_all(REPO, ALL_STACKS, FakeApi(answers))
                self.assertEqual(found["demo-host"].state, verdict.UNREAD)

    def test_a_failed_jobs_read_is_unreadable(self) -> None:
        answers = quiet_answers()
        answers[runs_path(HOSTS_WORKFLOW, "queued")] = {"total_count": 1, "workflow_runs": [{"id": 8}]}
        found = verdict.guard_all(REPO, ["hosts"], FakeApi(answers))
        self.assertEqual(found["hosts"].state, verdict.UNREAD)

    def test_an_error_object_in_place_of_an_answer_is_unreadable(self) -> None:
        answers = quiet_answers()
        answers[runs_path(HOSTS_WORKFLOW, "queued")] = verdict.ApiError("403")
        self.assertEqual(verdict.guard_all(REPO, ["hosts"], FakeApi(answers))["hosts"].state, verdict.UNREAD)

    def test_a_page_that_is_not_whole_is_unreadable(self) -> None:
        bad_pages: list[object] = [
            None,
            [],
            {},
            {"total_count": 2, "workflow_runs": [{"id": 1}]},
            {"total_count": "1", "workflow_runs": [{"id": 1}]},
            {"total_count": True, "workflow_runs": [{"id": 1}]},
            {"total_count": 1, "workflow_runs": [3]},
            {"total_count": 1, "workflow_runs": [{"id": "x"}]},
            {"total_count": 1, "workflow_runs": [{}]},
        ]
        for page in bad_pages:
            with self.subTest(page=page):
                answers = quiet_answers()
                answers[runs_path(HOSTS_WORKFLOW, "queued")] = page
                self.assertEqual(verdict.guard_all(REPO, ["hosts"], FakeApi(answers))["hosts"].state, verdict.UNREAD)

    def test_a_jobs_page_that_is_not_whole_or_has_no_name_is_unreadable(self) -> None:
        for jobs_page in (
            {"total_count": 150, "jobs": [{"name": "a", "status": "completed"}]},
            {"total_count": 1, "jobs": [{"status": "completed"}]},
            {"total_count": 1, "jobs": [{"name": "a"}]},
            {"total_count": 1},
        ):
            with self.subTest(page=jobs_page):
                answers = with_run(quiet_answers(), "hosts", "queued", 8, "queued")
                answers[jobs_path(8)] = jobs_page
                self.assertEqual(verdict.guard_all(REPO, ["hosts"], FakeApi(answers))["hosts"].state, verdict.UNREAD)

    def test_a_run_seen_under_two_statuses_is_read_once(self) -> None:
        answers = with_run(quiet_answers(), "hosts", "queued", 3, "queued")
        answers[runs_path(HOSTS_WORKFLOW, "in_progress")] = {"total_count": 1, "workflow_runs": [{"id": 3}]}
        api = FakeApi(answers)
        verdict.guard_all(REPO, ["hosts"], api)
        self.assertEqual(api.paths.count(jobs_path(3)), 1)

    def test_the_guard_command_writes_one_state_and_one_run_per_stack(self) -> None:
        answers = with_run(quiet_answers(), "demo-host", "waiting", 555, "waiting")
        with tempfile.TemporaryDirectory() as folder:
            output = Path(folder) / "output"
            output.touch()
            with mock.patch.object(verdict, "gh_json", FakeApi(answers)):
                code = verdict.guard(REPO, ["hosts", "demo-host"], output)
            text = output.read_text(encoding="utf-8")
        self.assertEqual(code, 0)
        self.assertEqual(text, f"hosts=proceed\nhosts_run=\ndemo_host=skipped\ndemo_host_run={DEMO_WORKFLOW}:555\n")


class OverviewTests(unittest.TestCase):
    def run_overview(self, env: dict[str, str]) -> tuple[int, str]:
        with tempfile.TemporaryDirectory() as folder:
            summary = Path(folder) / "summary"
            summary.touch()
            with mock.patch.dict(os.environ, env, clear=True):
                code = verdict.overview(["hosts", "demo-host"], summary)
            return code, summary.read_text(encoding="utf-8")

    @staticmethod
    def stack(name: str, **values: str) -> dict[str, str]:
        key = name.upper().replace("-", "_")
        found = {f"{key}_GUARD": "proceed", f"{key}_VERDICT": "CLEAN", f"{key}_COUNTS": "none", f"{key}_RESOURCES": "0"}
        for suffix, value in values.items():
            found[f"{key}_{suffix.upper()}"] = value
        return found

    def test_every_stack_clean_exits_zero(self) -> None:
        code, text = self.run_overview({**self.stack("hosts"), **self.stack("demo-host")})
        self.assertEqual(code, 0)
        self.assertIn("| demo-host | CLEAN | none | 0 |", text)

    def test_one_drift_is_red(self) -> None:
        env = {**self.stack("hosts"), **self.stack("demo-host", verdict="DRIFT", counts="update=1", resources="1")}
        code, text = self.run_overview(env)
        self.assertEqual(code, 1)
        self.assertIn("| demo-host | DRIFT | update=1 | 1 |", text)

    def test_a_job_with_no_verdict_is_unreadable_and_names_how_it_ended(self) -> None:
        env = {**self.stack("hosts"), **self.stack("demo-host", verdict="", counts="", result="skipped")}
        code, text = self.run_overview(env)
        self.assertEqual(code, 1)
        self.assertIn("| demo-host | UNREADABLE | unknown | unknown |", text)
        self.assertIn("(job skipped)", text)

    def test_a_job_output_that_is_not_a_known_form_is_not_printed(self) -> None:
        env = {
            **self.stack("hosts", counts="none | injected", resources="1 | injected", result="weird text"),
            **self.stack("demo-host"),
        }
        code, text = self.run_overview(env)
        self.assertEqual(code, 0)
        self.assertNotIn("injected", text)
        self.assertIn("| hosts | CLEAN | unknown | unknown |", text)

    def test_an_unknown_job_result_is_not_printed(self) -> None:
        env = {**self.stack("hosts", verdict="", result="weird text"), **self.stack("demo-host")}
        _, text = self.run_overview(env)
        self.assertNotIn("weird text", text)
        self.assertIn("(job unknown)", text)

    def test_a_deferred_stack_is_skipped_with_its_run_and_is_not_red(self) -> None:
        env = {**self.stack("hosts"), **self.stack("demo-host", guard="skipped", deferred=f"{DEMO_WORKFLOW}:555", verdict="")}
        code, text = self.run_overview({**env, "GITHUB_REPOSITORY": REPO})
        self.assertEqual(code, 0)
        self.assertIn(
            f"| demo-host | SKIPPED | none | none | deferred to [{DEMO_WORKFLOW} run 555]"
            f"(https://github.com/{REPO}/actions/runs/555)",
            text,
        )

    def test_a_deferred_stack_with_an_odd_run_text_names_no_run(self) -> None:
        env = {**self.stack("hosts"), **self.stack("demo-host", guard="skipped", deferred="x](http://evil) ")}
        code, text = self.run_overview(env)
        self.assertEqual(code, 0)
        self.assertNotIn("evil", text)
        self.assertIn("deferred to a run in flight", text)

    def test_a_deferred_run_of_a_workflow_that_is_not_watched_names_no_run(self) -> None:
        env = {**self.stack("hosts"), **self.stack("demo-host", guard="skipped", deferred="elsewhere.yml:5")}
        _, text = self.run_overview({**env, "GITHUB_REPOSITORY": REPO})
        self.assertNotIn("elsewhere", text)
        self.assertIn("deferred to a run in flight", text)

    def test_a_guard_that_could_not_read_the_api_is_unreadable_and_red(self) -> None:
        env = {**self.stack("hosts"), **self.stack("demo-host", guard="unreadable", verdict="")}
        code, text = self.run_overview(env)
        self.assertEqual(code, 1)
        self.assertIn("| demo-host | UNREADABLE | unknown | unknown | " + verdict.REASON_GUARD_UNREADABLE, text)

    def test_a_guard_that_gave_no_answer_is_unreadable_and_red(self) -> None:
        for guard in ("", "maybe"):
            with self.subTest(guard=guard):
                env = {**self.stack("hosts"), **self.stack("demo-host", guard=guard)}
                code, text = self.run_overview(env)
                self.assertEqual(code, 1)
                self.assertIn(verdict.REASON_GUARD_MISSING, text)

    def test_a_skipped_stack_is_never_a_way_to_hide_a_red_one(self) -> None:
        env = {
            **self.stack("hosts", verdict="DRIFT", counts="delete=1", resources="1"),
            **self.stack("demo-host", guard="skipped", deferred=f"{DEMO_WORKFLOW}:1"),
        }
        code, _ = self.run_overview(env)
        self.assertEqual(code, 1)


if __name__ == "__main__":
    unittest.main()
