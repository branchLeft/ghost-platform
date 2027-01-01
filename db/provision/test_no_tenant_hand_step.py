"""Tenant database creation is no-touch: no runbook tells a person to run it.

The provisioning controller creates a tenant's database account on db-t1
through its forced command. The runbooks must not tell a person to run
provision_tenant_db.py against a tenant on db1 instead.
"""

import re
import unittest
from pathlib import Path
from typing import List

REPO = Path(__file__).resolve().parents[2]
ONBOARDING = REPO / "RUNBOOK-tenant-onboarding.md"
DB_RUNBOOK = REPO / "db" / "RUNBOOK-db.md"

# A runnable invocation of the script, in a fenced block or inline code.
HAND_COMMAND = re.compile(r"provision_tenant_db\.py\s+(--admin-user\s+\S+\s+)?<")


def _section(text: str, heading_start: str) -> str:
    """Return the text from heading_start up to the next heading of the same or higher level."""
    lines: List[str] = text.splitlines()
    level = len(heading_start) - len(heading_start.lstrip("#"))
    start = None
    for i, line in enumerate(lines):
        if line.startswith(heading_start):
            start = i
            break
    if start is None:
        raise AssertionError(f"heading not found: {heading_start}")
    end = len(lines)
    for j in range(start + 1, len(lines)):
        m = re.match(r"^(#+) ", lines[j])
        if m and len(m.group(1)) <= level:
            end = j
            break
    return "\n".join(lines[start:end])


class NoTenantHandStepTest(unittest.TestCase):
    def test_onboarding_step_5_has_no_command(self) -> None:
        section = _section(
            ONBOARDING.read_text(encoding="utf-8"),
            "### 5. Create the tenant's database",
        )
        self.assertIsNone(
            HAND_COMMAND.search(section),
            "onboarding step 5 still tells a person to run provision_tenant_db.py",
        )
        self.assertNotIn("ssh -t", section)

    def test_db_runbook_section_6_has_no_command(self) -> None:
        section = _section(
            DB_RUNBOOK.read_text(encoding="utf-8"),
            "## 6. Tenant database accounts",
        )
        self.assertIsNone(
            HAND_COMMAND.search(section),
            "db runbook section 6 still tells a person to run provision_tenant_db.py",
        )
        self.assertNotIn("read -rs MYSQL_PWD", section)


if __name__ == "__main__":
    unittest.main()
