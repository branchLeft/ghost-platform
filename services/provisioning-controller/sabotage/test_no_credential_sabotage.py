"""The sabotage driver's targets still exist in the code and the test it runs."""

from __future__ import annotations

import unittest

from no_credential_sabotage import (
    AUTH_FILE,
    MUTANTS,
    NAMED_TEST,
    PACKAGE_ROOT,
    TEST_FILE,
)


class SabotageTargets(unittest.TestCase):
    def test_each_refusal_line_occurs_exactly_once_in_auth(self) -> None:
        text = AUTH_FILE.read_text(encoding="utf-8")
        for mutant in MUTANTS:
            with self.subTest(mutant=mutant.name):
                self.assertEqual(text.count(mutant.old), 1)

    def test_each_mutant_changes_the_refusal(self) -> None:
        for mutant in MUTANTS:
            with self.subTest(mutant=mutant.name):
                self.assertNotEqual(mutant.old, mutant.new)
                self.assertIn("return undefined;", mutant.new)

    def test_the_named_test_exists_once_in_the_service_test_file(self) -> None:
        text = (PACKAGE_ROOT / TEST_FILE).read_text(encoding="utf-8")
        self.assertEqual(text.count(f"it('{NAMED_TEST}'"), 1)


if __name__ == "__main__":
    unittest.main()
