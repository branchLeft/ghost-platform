"""Tests for assert_image_tools.py. Run: python3 -m unittest discover -s scripts -p 'test_assert_image_tools.py'"""

from __future__ import annotations

import os
import shlex
import shutil
import subprocess
import tempfile
import unittest
from collections.abc import Sequence
from pathlib import Path

import assert_image_tools as check

OURS = "ghost-platform:ci"
BASE_REF = "ghost:6.78.0-alpine@sha256:" + "ab" * 32
TS_A = "/var/lib/ghost/versions/6.78.0/node_modules/.pnpm/@typescript+typescript-5.9.3"
TS_B = "/var/lib/ghost/versions/6.78.0/node_modules/.pnpm/typescript@5.4.0"
TS_C = "/var/lib/ghost/versions/6.78.0/node_modules/.pnpm/@typescript+typescript-5.8.2"


def probe_output(
    *,
    present: Sequence[str] = (),
    typescript: Sequence[str] = (),
    pnpm: int | None = 3,
    end: bool = True,
) -> str:
    lines = [
        f"present {p}" if p in present else f"absent {p}" for p in check.ABSENT_PATHS
    ]
    lines += [f"typescript-dir {d}" for d in typescript]
    if pnpm is not None:
        lines.append(f"pnpm-packages {pnpm}")
    if end:
        lines.append("end")
    return "\n".join(lines) + "\n"


def runner_for(ours: str | Exception, base: str | Exception) -> check.Runner:
    """Answers the base and our image differently; argv[5] is the image name."""

    def run(argv: Sequence[str]) -> str:
        output = ours if argv[5] == OURS else base
        if isinstance(output, Exception):
            raise output
        return output

    return run


class WithDockerfile(unittest.TestCase):
    def setUp(self) -> None:
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.tmp = Path(folder.name)
        self.good = self.write_dockerfile(f"FROM x\nARG GHOST_BASE={BASE_REF}\n")

    def write_dockerfile(self, text: str) -> Path:
        path = self.tmp / "Dockerfile"
        path.write_text(text, encoding="utf-8")
        return path

    def exit_code(
        self,
        ours: str | Exception,
        base: str | Exception,
        dockerfile: Path | None = None,
    ) -> int:
        argv = ["--image", OURS, "--base-from-dockerfile", str(dockerfile or self.good)]
        return check.main(argv, runner_for(ours, base))


class Judge(unittest.TestCase):
    def test_our_image_holding_every_base_folder_gives_no_problems(self) -> None:
        base = check.parse_probe(probe_output(typescript=[TS_A, TS_B, TS_C]))
        ours = check.parse_probe(probe_output(typescript=[TS_A, TS_B, TS_C]))
        self.assertEqual(check.judge(ours, base), [])

    def test_a_folder_only_our_image_holds_is_not_a_problem(self) -> None:
        base = check.parse_probe(probe_output(typescript=[TS_A]))
        ours = check.parse_probe(probe_output(typescript=[TS_A, TS_B]))
        self.assertEqual(check.judge(ours, base), [])

    def test_each_removed_path_still_present_is_named(self) -> None:
        base = check.parse_probe(probe_output())
        for path in check.ABSENT_PATHS:
            with self.subTest(path=path):
                ours = check.parse_probe(probe_output(present=[path]))
                self.assertEqual(
                    check.judge(ours, base), [f"still in the image: {path}"]
                )

    def test_a_base_folder_missing_from_ours_is_named(self) -> None:
        base = check.parse_probe(probe_output(typescript=[TS_A, TS_B, TS_C]))
        ours = check.parse_probe(probe_output(typescript=[TS_A, TS_C]))
        self.assertEqual(
            check.judge(ours, base),
            [f"TypeScript folder of the base image is missing: {TS_B}"],
        )

    def test_base_holding_none_with_a_proven_read_gives_no_problems(self) -> None:
        base = check.parse_probe(probe_output(typescript=[], pnpm=2))
        ours = check.parse_probe(probe_output(typescript=[], pnpm=2))
        self.assertEqual(check.judge(ours, base), [])


class Parse(unittest.TestCase):
    def test_empty_output_is_unusable_not_a_pass(self) -> None:
        with self.assertRaises(check.UsageError):
            check.parse_probe("")

    def test_a_missing_path_line_is_unusable(self) -> None:
        lines = probe_output().splitlines()[1:]
        with self.assertRaises(check.UsageError):
            check.parse_probe("\n".join(lines))

    def test_a_missing_count_is_unusable(self) -> None:
        with self.assertRaises(check.UsageError):
            check.parse_probe(probe_output(pnpm=None))

    def test_output_without_end_is_unusable(self) -> None:
        with self.assertRaises(check.UsageError):
            check.parse_probe(probe_output(end=False))

    def test_pnpm_count_of_zero_is_unusable(self) -> None:
        with self.assertRaises(check.UsageError):
            check.parse_probe(probe_output(pnpm=0))

    def test_a_repeated_path_line_is_unusable(self) -> None:
        output = probe_output() + f"absent {check.ABSENT_PATHS[0]}\n"
        with self.assertRaises(check.UsageError):
            check.parse_probe(output)

    def test_a_repeated_typescript_line_is_unusable(self) -> None:
        output = probe_output(typescript=[TS_A, TS_A])
        with self.assertRaises(check.UsageError):
            check.parse_probe(output)

    def test_a_stray_line_is_unusable(self) -> None:
        output = probe_output().replace("end\n", "warning: something\nend\n")
        with self.assertRaises(check.UsageError):
            check.parse_probe(output)

    def test_a_line_after_end_is_unusable(self) -> None:
        with self.assertRaises(check.UsageError):
            check.parse_probe(probe_output() + "typescript-dir /var/x\n")

    def test_a_non_numeric_count_is_unusable(self) -> None:
        output = probe_output().replace("pnpm-packages 3", "pnpm-packages many")
        with self.assertRaises(check.UsageError):
            check.parse_probe(output)


class ReadBase(WithDockerfile):
    def test_the_default_dockerfile_gives_the_real_base_reference(self) -> None:
        ref = check.read_base_image(check.DEFAULT_DOCKERFILE)
        self.assertRegex(ref, r"^ghost:\S+@sha256:[0-9a-f]{64}$")

    def test_a_missing_dockerfile_is_unusable(self) -> None:
        with self.assertRaises(check.UsageError):
            check.read_base_image(self.tmp / "absent" / "Dockerfile")

    def test_no_arg_line_is_unusable(self) -> None:
        with self.assertRaises(check.UsageError):
            check.read_base_image(self.write_dockerfile("FROM x\n"))

    def test_two_arg_lines_are_unusable(self) -> None:
        text = f"ARG GHOST_BASE={BASE_REF}\nARG GHOST_BASE={BASE_REF}\n"
        with self.assertRaises(check.UsageError):
            check.read_base_image(self.write_dockerfile(text))

    def test_a_tag_without_digest_is_unusable(self) -> None:
        with self.assertRaises(check.UsageError):
            check.read_base_image(
                self.write_dockerfile("ARG GHOST_BASE=ghost:6.78.0-alpine\n")
            )


class Probe(unittest.TestCase):
    def test_one_docker_run_with_the_shell_probe(self) -> None:
        seen: list[Sequence[str]] = []

        def fake(argv: Sequence[str]) -> str:
            seen.append(argv)
            return probe_output()

        check.probe("img:ci", fake)
        self.assertEqual(len(seen), 1)
        argv = list(seen[0])
        self.assertEqual(
            argv[:6], ["docker", "run", "--rm", "--entrypoint", "sh", "img:ci"]
        )
        self.assertEqual(argv[6], "-c")
        self.assertIn("/var/lib/ghost/.pnpm-store", argv[7])


class ProbeScript(unittest.TestCase):
    """Runs the real probe script with /bin/sh on a temporary folder tree."""

    def run_script(self, root: str) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            ["/bin/sh", "-c", check.probe_script(root)],
            capture_output=True,
            text=True,
            check=False,
        )

    def test_finds_the_typescript_folders_and_counts_the_pnpm_folders(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            pnpm = Path(tmp) / "ghost-6.78" / "node_modules" / ".pnpm"
            for name in (
                "@typescript+typescript-5.9.3",
                "typescript@5.4.0",
                "ghost@6.78.0",
                "left-pad@1.3.0",
            ):
                (pnpm / name).mkdir(parents=True)
            (pnpm / "@typescript+typescript-5.9.3" / "node_modules" / "inner").mkdir(
                parents=True
            )
            (pnpm / "typescript@file").write_text("not a folder", encoding="utf-8")
            result = self.run_script(tmp)
            self.assertEqual(result.returncode, 0, result.stderr)
            state = check.parse_probe(result.stdout)
            self.assertEqual(
                state.typescript_dirs,
                frozenset(
                    {
                        str(pnpm / "@typescript+typescript-5.9.3"),
                        str(pnpm / "typescript@5.4.0"),
                    }
                ),
            )
            self.assertEqual(state.pnpm_packages, 4)

    def test_a_missing_root_exits_non_zero_with_no_end_line(self) -> None:
        result = self.run_script("/nonexistent/ghost-versions-root")
        self.assertNotEqual(result.returncode, 0)
        self.assertNotIn("end", result.stdout.splitlines())


TYPESCRIPT_SEARCH_CASE = "*typescript*"
PNPM_SEARCH_CASE = '*"/node_modules/.pnpm/* -prune"*'


class ProbeFindFailures(unittest.TestCase):
    """Runs the probe with /bin/sh and a stub `find` first on PATH, for this subprocess only.

    The stub fails on one search, printing one line and exiting 1; every other
    search runs the real find. The probe must then stop before `end`.
    """

    def run_with_failing_find(self, fail_when: str) -> subprocess.CompletedProcess[str]:
        real_find = shutil.which("find")
        self.assertIsNotNone(real_find)
        with tempfile.TemporaryDirectory(prefix="ghost-probe-") as tmp:
            root = Path(tmp) / "versions"
            (root / "ghost-6.78" / "node_modules" / ".pnpm" / "ghost@6.78.0").mkdir(
                parents=True
            )
            stub_dir = Path(tmp) / "bin"
            stub_dir.mkdir()
            stub = stub_dir / "find"
            stub.write_text(
                "#!/bin/sh\n"
                f'case "$*" in\n  {fail_when}) echo partial; exit 1 ;;\nesac\n'
                f'exec {shlex.quote(str(real_find))} "$@"\n',
                encoding="utf-8",
            )
            stub.chmod(0o755)
            env = {**os.environ, "PATH": f"{stub_dir}{os.pathsep}{os.environ['PATH']}"}
            return subprocess.run(
                ["/bin/sh", "-c", check.probe_script(str(root))],
                capture_output=True,
                text=True,
                check=False,
                env=env,
            )

    def test_a_failing_typescript_search_stops_the_probe_before_end(self) -> None:
        result = self.run_with_failing_find(TYPESCRIPT_SEARCH_CASE)
        self.assertNotEqual(result.returncode, 0)
        self.assertNotIn("end", result.stdout.splitlines())

    def test_a_failing_pnpm_search_stops_the_probe_before_end(self) -> None:
        result = self.run_with_failing_find(PNPM_SEARCH_CASE)
        self.assertNotEqual(result.returncode, 0)
        self.assertNotIn("end", result.stdout.splitlines())


class Exit(WithDockerfile):
    def test_clean_exits_0(self) -> None:
        clean = probe_output(typescript=[TS_A])
        self.assertEqual(self.exit_code(clean, clean), 0)

    def test_a_problem_exits_1(self) -> None:
        self.assertEqual(
            self.exit_code(
                probe_output(present=["/usr/local/bin/npm"]), probe_output()
            ),
            1,
        )

    def test_a_base_folder_missing_from_ours_exits_1(self) -> None:
        self.assertEqual(
            self.exit_code(
                probe_output(typescript=[TS_A]), probe_output(typescript=[TS_A, TS_B])
            ),
            1,
        )

    def test_empty_output_exits_2(self) -> None:
        self.assertEqual(self.exit_code(probe_output(), ""), 2)

    def test_empty_ours_output_exits_2(self) -> None:
        self.assertEqual(self.exit_code("", probe_output()), 2)

    def test_base_output_without_end_exits_2(self) -> None:
        self.assertEqual(self.exit_code(probe_output(), probe_output(end=False)), 2)

    def test_base_pnpm_count_of_zero_exits_2(self) -> None:
        self.assertEqual(self.exit_code(probe_output(), probe_output(pnpm=0)), 2)

    def test_ours_pnpm_count_of_zero_exits_2(self) -> None:
        self.assertEqual(self.exit_code(probe_output(pnpm=0), probe_output()), 2)

    def test_a_line_after_end_exits_2(self) -> None:
        self.assertEqual(self.exit_code(probe_output() + "extra\n", probe_output()), 2)

    def test_a_failed_base_docker_run_exits_2(self) -> None:
        self.assertEqual(
            self.exit_code(probe_output(), check.UsageError("docker run failed")), 2
        )

    def test_a_failed_our_docker_run_exits_2(self) -> None:
        self.assertEqual(
            self.exit_code(check.UsageError("docker run failed"), probe_output()), 2
        )

    def test_a_missing_dockerfile_exits_2(self) -> None:
        self.assertEqual(
            self.exit_code(probe_output(), probe_output(), self.tmp / "absent"), 2
        )

    def test_a_dockerfile_with_no_arg_line_exits_2(self) -> None:
        path = self.write_dockerfile("FROM x\n")
        self.assertEqual(self.exit_code(probe_output(), probe_output(), path), 2)

    def test_a_dockerfile_with_two_arg_lines_exits_2(self) -> None:
        path = self.write_dockerfile(
            f"ARG GHOST_BASE={BASE_REF}\nARG GHOST_BASE={BASE_REF}\n"
        )
        self.assertEqual(self.exit_code(probe_output(), probe_output(), path), 2)

    def test_a_dockerfile_tag_without_digest_exits_2(self) -> None:
        path = self.write_dockerfile("ARG GHOST_BASE=ghost:6.78.0-alpine\n")
        self.assertEqual(self.exit_code(probe_output(), probe_output(), path), 2)


if __name__ == "__main__":
    unittest.main()
