"""The changeset settings of every package a release workflow versions let its version go up.

`changeset version` looks for a formatter from the repository root and runs it through pnpm.
The release jobs install neither, so the step fails and no release pull request opens.
It also skips a private package without an error, unless the settings ask for its version.
Run, from infra/provisioning: python3 -m unittest discover -s scripts -p test_changeset_release_format.py
"""

from __future__ import annotations

import json
import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
WORKFLOWS = ROOT / ".github" / "workflows"
VERSION_COMMAND = re.compile(r"^\s*(?:- )?run: npx --yes @changesets/cli@\S+ version\s*$")
WORKING_DIRECTORY = re.compile(r"^\s*working-directory: (\S+)\s*$")
STEP_START = re.compile(r"^\s*- (?:name|uses|run|id):")


def versioned_directories(workflow: str) -> list[str]:
    """The working directory of each step of ``workflow`` that runs `changeset version`."""
    found: list[str] = []
    steps: list[list[str]] = [[]]
    for line in workflow.splitlines():
        if STEP_START.match(line):
            steps.append([])
        steps[-1].append(line)
    for step in steps:
        if any(VERSION_COMMAND.match(line) for line in step):
            directories = [m[1] for line in step if (m := WORKING_DIRECTORY.match(line))]
            found.append(directories[0] if directories else ".")
    return found


def versioned_packages() -> dict[str, str]:
    """Each directory a workflow runs `changeset version` in, with that workflow's file name."""
    return {
        directory: path.name
        for path in sorted(WORKFLOWS.glob("*.yml"))
        for directory in versioned_directories(path.read_text(encoding="utf-8"))
    }


class ReleaseFormatTest(unittest.TestCase):
    def test_every_versioned_private_package_has_its_version_raised(self) -> None:
        private = []
        for directory, workflow in versioned_packages().items():
            package = json.loads((ROOT / directory / "package.json").read_text(encoding="utf-8"))
            if package.get("private") is not True:
                continue
            private.append(directory)
            with self.subTest(package=directory, workflow=workflow):
                config = json.loads(
                    (ROOT / directory / ".changeset" / "config.json").read_text(encoding="utf-8")
                )
                self.assertEqual(
                    config.get("privatePackages"),
                    {"version": True, "tag": False},
                    f"{directory} is private, so {workflow} passes and never raises its version "
                    "unless .changeset/config.json asks for it; the workflow cuts the tag itself",
                )
        self.assertIn("services/broker", private, "the broker was not read as private")

    def test_every_versioned_package_turns_the_formatter_off(self) -> None:
        directories = versioned_packages()
        self.assertGreaterEqual(len(directories), 3, "the release workflows were not found")
        for directory, workflow in directories.items():
            with self.subTest(package=directory, workflow=workflow):
                config = json.loads(
                    (ROOT / directory / ".changeset" / "config.json").read_text(encoding="utf-8")
                )
                self.assertIs(
                    config.get("format"),
                    False,
                    f'{directory}/.changeset/config.json must set "format": false: {workflow} '
                    "installs no formatter for `changeset version` to run",
                )

    def test_a_version_step_is_read_with_its_own_directory(self) -> None:
        workflow = (
            "    steps:\n"
            "      - name: Other\n"
            "        working-directory: elsewhere\n"
            "        run: npx --yes @changesets/cli@3.2.0 status\n"
            "      - name: Consume\n"
            "        working-directory: some/package\n"
            "        run: npx --yes @changesets/cli@3.2.0 version\n"
        )
        self.assertEqual(versioned_directories(workflow), ["some/package"])


if __name__ == "__main__":
    unittest.main()
