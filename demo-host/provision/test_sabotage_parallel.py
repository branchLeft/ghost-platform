"""Quick tests of the parallel sabotage runner, and of each sabotage script's
exit behaviour on tiny fake suites (no real suite is run here)."""

from __future__ import annotations

import contextlib
import io
import pathlib
import tempfile
import threading
import time
import unittest
from unittest import mock

import sabotage_branchleft_demo_isolation_probe as probe_proof
import sabotage_demo_go_live as go_live_proof
import sabotage_parallel
import sabotage_render_demo_site as render_proof
from sabotage_parallel import run_in_parallel, suite_passed, worker_count

FAKE_VALUE = 'VALUE = "ok"\n'


def write_fake_suite(directory: pathlib.Path, program: str, test: str) -> None:
    """A one-line program and a one-test suite that asserts it."""
    directory.mkdir(parents=True, exist_ok=True)
    (directory / f"{program}.py").write_text(FAKE_VALUE, encoding="utf-8")
    (directory / f"{test}.py").write_text(
        f"import unittest\nfrom {program} import VALUE\n\n\n"
        "class Suite(unittest.TestCase):\n"
        '    def test_value(self):\n        self.assertEqual(VALUE, "ok")\n',
        encoding="utf-8",
    )


class WorkerCountTests(unittest.TestCase):
    def test_at_most_four(self):
        with mock.patch.object(sabotage_parallel.os, "cpu_count", return_value=16):
            self.assertEqual(worker_count(), 4)

    def test_at_most_the_cpus(self):
        with mock.patch.object(sabotage_parallel.os, "cpu_count", return_value=2):
            self.assertEqual(worker_count(), 2)

    def test_at_least_one(self):
        with mock.patch.object(sabotage_parallel.os, "cpu_count", return_value=None):
            self.assertEqual(worker_count(), 1)


class RunInParallelTests(unittest.TestCase):
    def test_results_come_back_in_written_order(self):
        def work(n: int) -> int:
            time.sleep(0.02 * (4 - n))  # the first case finishes last
            return n * 10

        pairs = list(run_in_parallel([0, 1, 2, 3], work))
        self.assertEqual(pairs, [(0, 0), (1, 10), (2, 20), (3, 30)])

    def test_never_more_cases_at_once_than_workers(self):
        lock = threading.Lock()
        active = 0
        most = 0

        def work(_case: int) -> None:
            nonlocal active, most
            with lock:
                active += 1
                most = max(most, active)
            time.sleep(0.02)
            with lock:
                active -= 1

        with mock.patch.object(sabotage_parallel.os, "cpu_count", return_value=2):
            list(run_in_parallel(list(range(6)), work))
        self.assertLessEqual(most, 2)

    def test_a_worker_that_raises_raises_in_the_caller(self):
        def work(n: int) -> int:
            if n == 2:
                raise ValueError("worker crashed")
            return n

        with self.assertRaises(ValueError):
            list(run_in_parallel([0, 1, 2, 3], work))


class SuitePassedTests(unittest.TestCase):
    def test_zero_passes(self):
        self.assertTrue(suite_passed(0, "suite"))

    def test_a_failing_exit_is_red(self):
        self.assertFalse(suite_passed(1, "suite"))

    def test_a_signal_is_a_crash_not_red(self):
        with self.assertRaises(RuntimeError):
            suite_passed(-9, "suite")


class ScriptExitTests(unittest.TestCase):
    """Each script's main(): a missing mutation text, a mutation that leaves the
    suite green, and a worker that raises. The first two end with 1; the third
    must escape main() rather than count as red. The happy case ends with 0."""

    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = pathlib.Path(tmp.name)

    def run_main(self, module, sabotages, **patches) -> tuple[int, str]:
        buffer = io.StringIO()
        with mock.patch.multiple(module, SABOTAGES=sabotages, **patches), contextlib.redirect_stdout(buffer):
            code = module.main()
        return code, buffer.getvalue()

    def render_patches(self) -> dict[str, object]:
        provision = self.root / "provision"
        write_fake_suite(provision, "render_demo_site", "test_render_demo_site")
        # The render script refuses a suite without its two Docker-named classes, so the
        # fake suite has them too (they pass: they stand in for the Docker-backed classes).
        (provision / "test_render_demo_site.py").write_text(
            "import unittest\nfrom render_demo_site import VALUE\n\n\n"
            "class Suite(unittest.TestCase):\n"
            '    def test_value(self):\n        self.assertEqual(VALUE, "ok")\n\n\n'
            "class FederationCaddyTests(unittest.TestCase):\n"
            "    def test_stand_in(self):\n        self.assertTrue(True)\n\n\n"
            "class AdminRefusalCaddyTests(unittest.TestCase):\n"
            "    def test_stand_in(self):\n        self.assertTrue(True)\n",
            encoding="utf-8",
        )

        golden = self.root / "golden.json"
        golden.write_text("{}", encoding="utf-8")
        return {"HERE": provision, "GOLDEN": golden}

    def go_live_patches(self) -> dict[str, object]:
        provision = self.root / "provision"
        write_fake_suite(provision, "demo_go_live", "test_demo_go_live")
        repo = self.root / "repo"
        for relative in go_live_proof.BROKER_FILES:
            (repo / relative).parent.mkdir(parents=True, exist_ok=True)
            (repo / relative).write_text("broker\n", encoding="utf-8")
        return {"HERE": provision, "REPO": repo}

    def probe_patches(self) -> dict[str, object]:
        provision = self.root / "provision"
        write_fake_suite(provision, "branchleft_demo_isolation_probe", "test_branchleft_demo_isolation_probe")
        return {"HERE": provision}

    # render_demo_site: (name, old, new)
    def test_render_happy_path_ends_zero(self):
        code, out = self.run_main(render_proof, [("red", 'VALUE = "ok"', 'VALUE = "bad"')], **self.render_patches())
        self.assertEqual(code, 0, out)
        self.assertIn("RED: red", out)
        self.assertIn("GREEN: unsabotaged suite", out)

    def test_render_missing_text_ends_nonzero(self):
        code, out = self.run_main(render_proof, [("missing", "NOT IN THE FILE", "x")], **self.render_patches())
        self.assertNotEqual(code, 0)
        self.assertIn("BROKEN SABOTAGE", out)

    def test_render_green_mutation_ends_nonzero(self):
        code, out = self.run_main(
            render_proof, [("cosmetic", 'VALUE = "ok"', 'VALUE = "ok"  # same value')], **self.render_patches())
        self.assertNotEqual(code, 0)
        self.assertIn("NOT RED: cosmetic", out)

    def test_render_worker_that_raises_escapes_main(self):
        with mock.patch.object(render_proof, "run_suite", side_effect=RuntimeError("worker crashed")):
            with self.assertRaises(RuntimeError):
                self.run_main(render_proof, [("any", 'VALUE = "ok"', 'VALUE = "bad"')], **self.render_patches())

    def test_render_case_only_a_docker_named_class_catches_falls_back_to_the_whole_suite(self):
        # The Docker-free class stays green; only the class named as Docker-backed goes red.
        # The case must still end RED, through the whole-suite run.
        provision = self.root / "provision"
        provision.mkdir()
        (provision / "render_demo_site.py").write_text(FAKE_VALUE, encoding="utf-8")
        (provision / "test_render_demo_site.py").write_text(
            "import unittest\nfrom render_demo_site import VALUE\n\n\n"
            "class GateTests(unittest.TestCase):\n"
            "    def test_gate(self):\n        self.assertTrue(True)\n\n\n"
            "class FederationCaddyTests(unittest.TestCase):\n"
            '    def test_value(self):\n        self.assertEqual(VALUE, "ok")\n\n\n'
            "class AdminRefusalCaddyTests(unittest.TestCase):\n"
            "    def test_stand_in(self):\n        self.assertTrue(True)\n",
            encoding="utf-8",
        )
        golden = self.root / "golden.json"
        golden.write_text("{}", encoding="utf-8")
        code, out = self.run_main(
            render_proof, [("docker only", 'VALUE = "ok"', 'VALUE = "bad"')], HERE=provision, GOLDEN=golden)
        self.assertEqual(code, 0, out)
        self.assertIn("RED: docker only", out)

    # demo_go_live: (name, old, new)
    def test_go_live_happy_path_ends_zero(self):
        code, out = self.run_main(go_live_proof, [("red", 'VALUE = "ok"', 'VALUE = "bad"')], **self.go_live_patches())
        self.assertEqual(code, 0, out)
        self.assertIn("GREEN: unsabotaged suite", out)

    def test_go_live_missing_text_ends_nonzero(self):
        code, out = self.run_main(go_live_proof, [("missing", "NOT IN THE FILE", "x")], **self.go_live_patches())
        self.assertNotEqual(code, 0)
        self.assertIn("BROKEN SABOTAGE", out)

    def test_go_live_green_mutation_ends_nonzero(self):
        code, out = self.run_main(
            go_live_proof, [("cosmetic", 'VALUE = "ok"', 'VALUE = "ok"  # same value')], **self.go_live_patches())
        self.assertNotEqual(code, 0)
        self.assertIn("NOT RED: cosmetic", out)

    def test_go_live_worker_that_raises_escapes_main(self):
        with mock.patch.object(go_live_proof, "run_suite", side_effect=RuntimeError("worker crashed")):
            with self.assertRaises(RuntimeError):
                self.run_main(go_live_proof, [("any", 'VALUE = "ok"', 'VALUE = "bad"')], **self.go_live_patches())

    # isolation probe: (name, [(old, new), ...])
    def test_probe_happy_path_ends_zero(self):
        code, out = self.run_main(
            probe_proof, [("red", [('VALUE = "ok"', 'VALUE = "bad"')])], **self.probe_patches())
        self.assertEqual(code, 0, out)
        self.assertIn("all 1 guarantees caught", out)

    def test_probe_missing_text_ends_nonzero(self):
        code, out = self.run_main(
            probe_proof, [("missing", [("NOT IN THE FILE", "x")])], **self.probe_patches())
        self.assertNotEqual(code, 0)
        self.assertIn("does not apply exactly once", out)

    def test_probe_green_mutation_ends_nonzero(self):
        code, out = self.run_main(
            probe_proof, [("cosmetic", [('VALUE = "ok"', 'VALUE = "ok"  # same value')])], **self.probe_patches())
        self.assertNotEqual(code, 0)
        self.assertIn("left the suite green", out)

    def test_probe_worker_that_raises_escapes_main(self):
        with mock.patch.object(probe_proof, "run_suite", side_effect=RuntimeError("worker crashed")):
            with self.assertRaises(RuntimeError):
                self.run_main(
                    probe_proof, [("any", [('VALUE = "ok"', 'VALUE = "bad"')])], **self.probe_patches())

    # Controls: a broken untouched copy must stop the proof before any case reads RED.
    def test_go_live_refuses_a_broken_untouched_copy(self):
        provision = self.root / "provision"
        write_fake_suite(provision, "demo_go_live", "test_demo_go_live")
        (provision / "test_demo_go_live.py").write_text(
            "import unittest\n\n\nclass Suite(unittest.TestCase):\n"
            "    def test_fails(self):\n        self.fail('broken copy')\n", encoding="utf-8")
        repo = self.root / "repo"
        for relative in go_live_proof.BROKER_FILES:
            (repo / relative).parent.mkdir(parents=True, exist_ok=True)
            (repo / relative).write_text("broker\n", encoding="utf-8")
        code, out = self.run_main(
            go_live_proof, [("red", 'VALUE = "ok"', 'VALUE = "bad"')], HERE=provision, REPO=repo)
        self.assertEqual(code, 1, out)
        self.assertIn("CONTROL", out)
        self.assertNotIn("RED:", out)

    def test_probe_refuses_a_broken_untouched_copy(self):
        provision = self.root / "provision"
        write_fake_suite(provision, "branchleft_demo_isolation_probe", "test_branchleft_demo_isolation_probe")
        (provision / "test_branchleft_demo_isolation_probe.py").write_text(
            "import unittest\n\n\nclass Suite(unittest.TestCase):\n"
            "    def test_fails(self):\n        self.fail('broken copy')\n", encoding="utf-8")
        code, out = self.run_main(
            probe_proof, [("red", [('VALUE = "ok"', 'VALUE = "bad"')])], HERE=provision)
        self.assertEqual(code, 1, out)
        self.assertIn("not green", out)
        self.assertNotIn("-> red", out)

    def render_fake_with_classes(self, classes_source: str) -> pathlib.Path:
        provision = self.root / "provision"
        provision.mkdir(exist_ok=True)
        (provision / "render_demo_site.py").write_text(FAKE_VALUE, encoding="utf-8")
        (provision / "test_render_demo_site.py").write_text(
            "import unittest\nfrom render_demo_site import VALUE\n\n\n" + classes_source, encoding="utf-8")
        golden = self.root / "golden.json"
        golden.write_text("{}", encoding="utf-8")
        return provision

    def test_render_refuses_a_broken_untouched_copy(self):
        provision = self.render_fake_with_classes(
            "class GateTests(unittest.TestCase):\n    def test_fails(self):\n        self.fail('broken copy')\n\n\n"
            "class FederationCaddyTests(unittest.TestCase):\n    def test_stand_in(self):\n        self.assertTrue(True)\n\n\n"
            "class AdminRefusalCaddyTests(unittest.TestCase):\n    def test_stand_in(self):\n        self.assertTrue(True)\n")
        code, out = self.run_main(
            render_proof, [("red", 'VALUE = "ok"', 'VALUE = "bad"')], HERE=provision,
            GOLDEN=self.root / "golden.json")
        self.assertEqual(code, 1, out)
        self.assertIn("CONTROL", out)
        self.assertNotIn("RED:", out)

    def test_render_refuses_an_empty_docker_free_list(self):
        provision = self.render_fake_with_classes(
            "class FederationCaddyTests(unittest.TestCase):\n    def test_value(self):\n        self.assertEqual(VALUE, 'ok')\n\n\n"
            "class AdminRefusalCaddyTests(unittest.TestCase):\n    def test_value(self):\n        self.assertEqual(VALUE, 'ok')\n")
        code, out = self.run_main(
            render_proof, [("red", 'VALUE = "ok"', 'VALUE = "bad"')], HERE=provision,
            GOLDEN=self.root / "golden.json")
        self.assertEqual(code, 1, out)
        self.assertIn("no Docker-free test class", out)

    def test_render_refuses_a_docker_name_not_in_the_file(self):
        provision = self.render_fake_with_classes(
            "class GateTests(unittest.TestCase):\n    def test_value(self):\n        self.assertEqual(VALUE, 'ok')\n")
        code, out = self.run_main(
            render_proof, [("red", 'VALUE = "ok"', 'VALUE = "bad"')], HERE=provision,
            GOLDEN=self.root / "golden.json")
        self.assertEqual(code, 1, out)
        self.assertIn("not in the test file", out)


if __name__ == "__main__":
    unittest.main()
