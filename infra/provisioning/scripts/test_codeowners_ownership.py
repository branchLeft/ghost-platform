"""Proof that .github/CODEOWNERS owns only what is truly the owner's.

The rule (owner rulings of 2 Dec and 27 Dec 2026): the owner is a required
reviewer only for workflows that are not ordinary, every file under
.github/actions/ and .github/scripts/, CODEOWNERS and ruleset payloads, trust
roots (the digest-only merge gate script, the approval register, licences), scan
and standards exemptions, agent instructions, and human-facing prose. Everything
else, ordinary CI included, lands on an agent review and green CI.

Which workflows are ordinary is judged by the standards gate "workflow owner
scope"; this test does not repeat that judgement. It holds the samples and the
shape of the lines.

Run from infra/provisioning. CODEOWNERS_FILE names another file to check.
"""

from __future__ import annotations

import os
import pathlib
import re
import sys
import unittest
from dataclasses import dataclass
from typing import Optional, Sequence

from test_check_private_tenant_plan import OWNER, SYNC_TAIL

SCRIPTS = pathlib.Path(__file__).resolve().parent
REPO = SCRIPTS.parents[2]
CODEOWNERS_FILE = pathlib.Path(
    os.environ.get("CODEOWNERS_FILE") or REPO / ".github" / "CODEOWNERS"
)


# ---------------------------------------------------------------------------
# CODEOWNERS matcher
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class Rule:
    pattern: str
    regex: "re.Pattern[str]"
    dir_only: bool
    owned: bool
    line: int


def _compile(pattern: str) -> tuple["re.Pattern[str]", bool]:
    dir_only = pattern.endswith("/")
    body = pattern.rstrip("/") if dir_only else pattern
    anchored = body.startswith("/")
    if anchored:
        body = body[1:]
    segments = body.split("/")
    anchored = anchored or len(segments) > 1
    out: list[str] = [] if anchored else ["(?:[^/]+/)*"]
    for index, segment in enumerate(segments):
        last = index == len(segments) - 1
        if segment == "**":
            out.append(".+" if last else "(?:[^/]+/)*")
            continue
        out.append(
            "".join(
                "[^/]*" if c == "*" else "[^/]" if c == "?" else re.escape(c)
                for c in segment
            )
        )
        if not last:
            out.append("/")
    return re.compile("".join(out)), dir_only


def parse_codeowners(text: str) -> list[Rule]:
    rules: list[Rule] = []
    for number, raw in enumerate(text.splitlines(), 1):
        parts = raw.split()
        if not parts or parts[0].startswith("#"):
            continue
        regex, dir_only = _compile(parts[0])
        rules.append(Rule(parts[0], regex, dir_only, len(parts) > 1, number))
    return rules


def _matches(rule: Rule, path: str) -> bool:
    parts = path.split("/")
    if not rule.dir_only and rule.regex.fullmatch(path):
        return True
    # A directory that matches owns everything beneath it.
    return any(
        rule.regex.fullmatch("/".join(parts[:i])) for i in range(1, len(parts))
    )


def owning_rule(rules: Sequence[Rule], path: str) -> Optional[Rule]:
    """The rule that owns the path, or None when the last match names no owner."""
    found: Optional[Rule] = None
    for rule in rules:
        if _matches(rule, path):
            found = rule
    return found if found is not None and found.owned else None


def load_rules(path: pathlib.Path = CODEOWNERS_FILE) -> list[Rule]:
    return parse_codeowners(path.read_text(encoding="utf-8"))


# ---------------------------------------------------------------------------

# ---------------------------------------------------------------------------
# The sample table: (path, is it owned, why)
# ---------------------------------------------------------------------------

SAMPLES: tuple[tuple[str, bool, str], ...] = (
    # 1. Workflows: ordinary ones are released. Actions: owned by folder.
    (".github/CODEOWNERS", True, "this file"),
    (".github/workflows/digest-line-scope.yml", True, "triggers on pull_request_target"),
    (".github/workflows/standards.yml", True, "runs the standards gates"),
    (".github/workflows/docs-lint.yml", True, "held by the SYNC-1 tail"),
    (".github/workflows/infra-hosts-ci.yml", True, "secrets and environment"),
    (".github/workflows/infra-demo-host-ci.yml", True, "secrets and environment"),
    (".github/workflows/mollie-test-charge.yml", True, "test key and environment"),
    (".github/workflows/live-journey.yml", True, "environment"),
    (".github/workflows/promote-candidate.yml", True, "write grants"),
    (".github/workflows/registry-push.yml", True, "write grants"),
    (".github/workflows/odask-image.yml", True, "write grants"),
    (".github/workflows/publish-ring-controller.yml", True, "no top-level permissions block"),
    (".github/workflows/codeql.yml", True, "security-events write"),
    (".github/workflows/image-mirror.yml", True, "writes packages"),
    (".github/workflows/portal-apps-journey.yml", True, "triggers on workflow_run"),
    (".github/workflows/pulumi-drift-check.yml", True, "plan credentials"),
    (".github/workflows/build.yml", False, "ordinary CI: docker build"),
    (".github/workflows/infra-tenant-ci.yml", False, "ordinary CI: Tenant type check"),
    (".github/workflows/repo-tooling-ci.yml", False, "ordinary CI: Format and lint"),
    (".github/workflows/infra-provisioning-scripts-ci.yml", False, "ordinary: runs this test, holds nothing"),
    (".github/workflows/image-scan-exemption-lapse.yml", False, "ordinary: read only, no secret"),
    (".github/workflows/broker-ci.yml", False, "ordinary CI"),
    (".github/workflows/gate-set-ci.yml", False, "ordinary CI"),
    (".github/workflows/portal-apps-ci.yml", False, "ordinary CI"),
    (".github/workflows/image-mirror-ci.yml", False, "ordinary CI"),
    (".github/workflows/release-record-ci.yml", False, "ordinary CI"),
    (".github/workflows/a-new-workflow.yml", False, "no line until the gate asks for one"),
    (".github/actions/setup-pnpm-node/action.yml", True, "runs inside jobs that hold secrets"),
    (".github/actions/a-new-action/action.yml", True, "a new action is owned"),
    (".github/actions/a-new-action/run.sh", True, "a file an action runs"),
    (".github/image-mirror/images.json", True, "list the credentialed mirror reads"),
    (".github/workflows/README-generate-lockfile.md", False, "engineering doc"),
    (".github/dependabot.yml", False, "update settings: no owner"),
    (".github/ISSUE_TEMPLATE/bug.md", False, "template: no owner"),
    # 2. CODEOWNERS and ruleset payloads.
    # 3. Trust roots.
    ("scripts/digest-line-scope.js", True, "the script behind the digest-only merge gate"),
    ("scripts/pulumi_drift_verdict.py", True, "decides each stack's drift verdict in credentialed jobs"),
    ("scripts/release_commit.py", False, "release bookkeeping script"),
    ("services/broker/src/controlPlaneDemoOwnerCopy.ts", True, "sends the viewing passphrase to the owner"),
    ("services/broker/src/controlPlaneDemoOwnerCopy.md", False, "engineering doc"),
    ("scripts/pulumi_drift_verdict.md", False, "engineering doc"),
    ("registers/private-tenant-plan.json", True, "owner's approval register"),
    ("LICENSE", True, "legal text"),
    ("render-core/LICENSE", True, "legal text"),
    ("services/ring-controller/LICENSE", True, "legal text"),
    ("infra/tenant/LICENSE", True, "legal text"),
    # 4. Scan and standards exemptions.
    (".standardsignore", True, "escape hatch"),
    (".standards.mode", True, "escape hatch"),
    (".docs-lint.mode", True, "escape hatch"),
    (".standards-db-tooling", True, "escape hatch"),
    (".image-scan-exemptions.json", True, "scan exemption"),
    # 5. Agent instructions.
    ("CLAUDE.md", True, "agent rules"),
    ("services/broker/CLAUDE.md", True, "agent rules"),
    ("AUTHORISATIONS.md", True, "never-list"),
    (".claude/settings.json", True, "hooks and settings"),
    (".claude/hooks/guard.py", True, "hooks"),
    # 6. Human-facing prose.
    ("README.md", True, "top-level document"),
    ("portal/apps/src/tenant/explainerPages.ts", True, "product copy"),
    ("portal/apps/src/frontdoor/accountPage.ts", True, "front door page: account copy"),
    ("portal/apps/src/frontdoor/demoRequestPage.ts", True, "front door page: prospect's copy"),
    ("portal/apps/src/frontdoor/extensionPage.ts", True, "front door page: prospect's copy"),
    ("portal/apps/src/frontdoor/provisionPage.ts", True, "front door page: prospect's copy"),
    ("portal/apps/src/frontdoor/endRoute.ts", True, "front door page: end-demo copy"),
    ("portal/apps/src/frontdoor/signupRoute.ts", True, "front door page: signup copy"),
    ("portal/apps/src/tenant/promotionPages.ts", True, "tenant page: promotion copy"),
    ("portal/apps/src/tenant/supportPages.ts", True, "tenant page: support copy"),
    ("portal/apps/src/tenant/thirdPartyOff.ts", True, "tenant page: third-party-off copy"),
    ("portal/apps/src/tenant/trialGuide.ts", True, "tenant page: trial guide copy"),
    ("services/demo-gate/src/page.ts", True, "visitor page: passphrase and arrival copy"),
    ("portal/apps/src/frontdoor/app.ts", False, "front door HTTP surface: no copy"),
    ("services/demo-gate/src/app.ts", False, "demo gate HTTP surface: no copy"),
    ("render-core/src/mail.ts", False, "mail route logic: no reader-visible text"),
    ("render-core/src/settings.ts", False, "settings reconciler: logic, not copy"),
    ("adapters/scanning-storage/src/refusal-error.js", False, "refusal builder logic"),
    ("adapters/scanning-storage/src/refusal-error.md", False, "engineering doc"),
    ("themes/footer-credit/bulletin.patch", False, "mechanical patch: re-derived per theme bump"),
    # Released: everything else lands on an agent review and green CI.
    ("infra/provisioning/scripts/test_codeowners_ownership.py", False, "test of this file"),
    ("infra/provisioning/scripts/test_check_private_tenant_plan.py", False, "test of a register"),
    ("registers/private-tenant-plan.md", False, "engineering doc"),
    ("registers/tenant-names.json", False, "gate input"),
    ("CONTRIBUTING.md", False, "contributor guide"),
    ("tools/floors.tsv", False, "coverage floors"),
    ("services/broker/vitest.config.ts", False, "coverage config"),
    ("eslint.config.js", False, "lint config"),
    (".pre-commit-config.yaml", False, "hook config"),
    (".prettierignore", False, "format config"),
    (".gitignore", False, "ignore list"),
    ("gate-set/gates.mjs", False, "gate script"),
    ("gate-set/test_node_env_gate.py", False, "gate test"),
    ("promote/verify-promotion.mjs", False, "promotion verifier"),
    ("csp/gate/csp-regression-gate.mjs", False, "content-policy gate"),
    ("csp/proof/inject-attack.mjs", False, "attack harness"),
    ("widgets/pins.json", False, "integrity pin"),
    ("vendor/kalotyp/kalotyp.sha256", False, "integrity pin"),
    ("themes/manifest.json", False, "theme list"),
    ("themes/verify.mjs", False, "theme scan"),
    ("adapters/scanning-storage/test/fixtures/bad.png", False, "fixture"),
    ("test/repo/digest-line-scope.test.js", False, "test of a gate"),
    ("scripts/assert-image-refs-on-mirror.py", False, "image gate"),
    ("scripts/verify-image-attestation.sh", False, "attestation verifier"),
    ("scripts/demo-edge-pins.mjs", False, "gate script"),
    ("scripts/mirror-images.py", False, "mirror script"),
    ("scripts/probe_private_packages.py", False, "probe script"),
    ("scripts/mail-gate/mail-gate.mjs", False, "gate script"),
    ("scripts/smoke-test.sh", False, "smoke test"),
    ("scripts/json.py", False, "tooling"),
    ("scripts/test_workflow_permissions.py", False, "test"),
    ("infra/scripts/choose-apply-environment.py", False, "deploy gate script"),
    ("infra/scripts/assert-no-hetzner-deletes.py", False, "deploy gate script"),
    ("infra/tenant/scripts/assert-no-tenant-deletes.py", False, "deletes guard"),
    ("infra/provisioning/scripts/assert-image-ref.py", False, "provisioning gate script"),
    ("infra/provisioning/scripts/check_private_tenant_plan.py", False, "gate script"),
    ("services/release-classifier/src/gate.mjs", False, "gate code"),
    ("services/ring-controller/src/gates.ts", False, "upgrade gate code"),
    ("services/ring-controller/src/README.md", False, "engineering doc"),
    ("services/ring-controller/README.md", False, "engineering doc"),
    ("Dockerfile", False, "image build"),
    ("portal/Dockerfile", False, "image build"),
    ("package.json", False, "dependencies"),
    ("services/broker/pnpm-lock.yaml", False, "lockfile"),
    (".npmrc", False, "package manager config"),
    ("services/broker/src/auth.ts", False, "auth code"),
    ("services/broker/test/unit/auth.test.ts", False, "test"),
    ("services/storage-gateway/src/credentials/masterSecret.ts", False, "secrets handling code"),
    ("db/provision/provision_tenant_db.py", False, "db grants code"),
    ("infra/hosts/index.ts", False, "Pulumi program"),
    ("infra/hosts/Pulumi.production.yaml", False, "stack config, applied through the environment gate"),
    ("infra/demo-host/Pulumi.production.yaml", False, "stack config"),
    ("vendor/kalotyp/LICENSE", False, "vendored licence, not owned before"),
    ("infra/provisioning/host-key-register.txt", False, "host-key register"),
    ("infra/provisioning/escrow/tenant-passphrase-escrow.pub.pem", False, "escrow key"),
    ("db/README.md", False, "engineering doc"),
    ("db/RUNBOOK-db.md", False, "runbook"),
    ("RUNBOOK-tenant-onboarding.md", False, "runbook"),
)


# ---------------------------------------------------------------------------
# Tests
# ---------------------------------------------------------------------------


class CodeownersCase(unittest.TestCase):
    rules: list[Rule]

    @classmethod
    def setUpClass(cls) -> None:
        cls.rules = load_rules()


class OwnsTheSamples(CodeownersCase):
    def test_every_sample_is_owned_or_released_as_expected(self) -> None:
        wrong: list[str] = []
        for path, owned, why in SAMPLES:
            got = owning_rule(self.rules, path) is not None
            if got != owned:
                wrong.append(
                    f"{path}: want {'owned' if owned else 'unowned'}, got "
                    f"{'owned' if got else 'unowned'} ({why})"
                )
        self.assertEqual(wrong, [], "\n" + "\n".join(wrong))

    def test_the_table_has_a_sample_for_each_kept_and_each_released_class(self) -> None:
        self.assertGreaterEqual(sum(1 for _, o, _ in SAMPLES if o), 40)
        self.assertGreaterEqual(sum(1 for _, o, _ in SAMPLES if not o), 35)
        self.assertEqual(len({p for p, _, _ in SAMPLES}), len(SAMPLES), "a path is listed twice")

    def test_every_owned_line_names_the_one_owner_and_there_is_no_catch_all(self) -> None:
        for raw in CODEOWNERS_FILE.read_text(encoding="utf-8").splitlines():
            parts = raw.split()
            if not parts or parts[0].startswith("#"):
                continue
            with self.subTest(line=raw):
                self.assertNotIn(parts[0], ("*", "/*", "**", "/**"), "a catch-all line")
                self.assertIn(len(parts), (1, 2), "a line names one owner or none")
                if len(parts) == 2:
                    self.assertEqual(parts[1], OWNER)

    def test_the_standards_template_paths_are_owned(self) -> None:
        for pattern in SYNC_TAIL:
            sample = pattern.replace("*", "x").lstrip("/")
            if sample.endswith("/"):
                sample += "file"
            with self.subTest(pattern=pattern):
                self.assertIsNotNone(owning_rule(self.rules, sample))


_OWNED_FOLDERS = (".github/actions", ".github/scripts")


class CiLinesHaveTheRuledShape(CodeownersCase):
    """Actions and CI scripts are owned by folder, workflows file by file."""

    def test_every_file_in_the_owned_folders_is_owned(self) -> None:
        files = [
            path.relative_to(REPO).as_posix()
            for folder in _OWNED_FOLDERS
            for path in sorted((REPO / folder).rglob("*"))
            if not path.is_dir()
        ]
        self.assertGreater(len(files), 0, "no action files found to check")
        unowned = [rel for rel in files if owning_rule(self.rules, rel) is None]
        self.assertEqual(unowned, [], "\nThese need their folder line:\n" + "\n".join(unowned))

    def test_no_line_picks_out_a_file_inside_the_owned_folders(self) -> None:
        inside = [
            rule.pattern
            for rule in self.rules
            for folder in _OWNED_FOLDERS
            if rule.pattern.lstrip("/").startswith(f"{folder}/")
            and rule.pattern != f"/{folder}/"
        ]
        self.assertEqual(inside, [], "the folder line is the only line for these")

    def test_workflows_are_owned_one_existing_file_per_line(self) -> None:
        wrong = [
            rule.pattern
            for rule in self.rules
            if rule.owned
            and rule.pattern.startswith("/.github/workflows")
            and ("*" in rule.pattern or not (REPO / rule.pattern.lstrip("/")).is_file())
        ]
        self.assertEqual(wrong, [], "a wide line would own ordinary CI; a stale one owns nothing")

    def test_no_script_shadows_the_standard_library(self) -> None:
        """The mirror runs `python3 scripts/<name>.py`, which puts scripts/ first on
        the import path: a new scripts/json.py would be imported by the credentialed
        job in place of the standard module. No such file may exist."""
        shadows = sorted(
            path.name
            for path in (REPO / "scripts").glob("*.py")
            if path.stem in sys.stdlib_module_names
        )
        self.assertEqual(shadows, [])


if __name__ == "__main__":
    unittest.main()
