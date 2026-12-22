#!/usr/bin/env python3
"""Unit tests for naming.py.

Tenant-name validation is the security boundary every other script in this
directory depends on -- every SQL statement they build interpolates the
result of `sql_identifier`/`database_and_user_name` directly, so a gap here
is a SQL-injection or cross-tenant-access gap everywhere else.
"""

import pathlib
import re
import unittest

import naming

# The TypeScript naming tests, read as text. Each database-name example there
# has the form `expect(databaseAndUserName('<slug>')).toBe('<db name>')`.
NAMING_TEST_TS = pathlib.Path(__file__).resolve().parents[2] / "infra" / "tenant" / "naming.test.ts"
TS_DB_NAME_RE = re.compile(r"expect\(databaseAndUserName\('([a-z0-9-]+)'\)\)\.toBe\('([a-z0-9_]+)'\)")


class ValidateTenantNameTests(unittest.TestCase):
    def test_accepts_valid_names(self):
        for name in ("blog", "blog-archive", "a1", "x-9-y", "a", "a-b-c-d", "a--b"):
            naming.validate_tenant_name(name)  # does not raise

    def test_rejects_uppercase(self):
        for name in ("Blog", "BLOG"):
            with self.assertRaises(naming.InvalidTenantName):
                naming.validate_tenant_name(name)

    def test_rejects_leading_digit_or_hyphen(self):
        for name in ("1blog", "-blog"):
            with self.assertRaises(naming.InvalidTenantName):
                naming.validate_tenant_name(name)

    def test_rejects_trailing_hyphen(self):
        # A trailing hyphen turns into an S3-incompatible media-bucket name
        # via `infra/tenant/media.ts`'s `mediaBucketName`; this module has no
        # such consumer today, but the charset is kept identical to the
        # TypeScript side deliberately (see the module docstring), so it is
        # refused here too.
        for name in ("blog-", "-", "a-"):
            with self.assertRaises(naming.InvalidTenantName):
                naming.validate_tenant_name(name)

    def test_rejects_trailing_hyphen_even_at_the_length_limit(self):
        # Exactly `MAX_TENANT_NAME_LENGTH` characters, so only the trailing
        # hyphen -- not the length check -- can be what rejects this.
        name = "a" * (naming.MAX_TENANT_NAME_LENGTH - 1) + "-"
        self.assertEqual(len(name), naming.MAX_TENANT_NAME_LENGTH)
        with self.assertRaises(naming.InvalidTenantName):
            naming.validate_tenant_name(name)

    def test_rejects_underscore_and_dot(self):
        for name in ("blog_archive", "blog.archive"):
            with self.assertRaises(naming.InvalidTenantName):
                naming.validate_tenant_name(name)

    def test_rejects_empty(self):
        with self.assertRaises(naming.InvalidTenantName):
            naming.validate_tenant_name("")

    def test_rejects_whitespace_in_any_position(self):
        for name in (" ", "   ", " blog", "blog ", "blog archive", "blog\tarchive", "blog\narchive"):
            with self.assertRaises(naming.InvalidTenantName):
                naming.validate_tenant_name(name)

    def test_rejects_sql_metacharacters(self):
        # The class of input that matters most: this repo builds SQL by
        # f-string interpolation of the validated name, so a name carrying a
        # quote or a statement terminator must never reach that point.
        for name in ("blog'; drop table users; --", "blog`", 'blog"', "blog;drop"):
            with self.assertRaises(naming.InvalidTenantName):
                naming.validate_tenant_name(name)

    def test_rejects_shell_metacharacters(self):
        # These scripts also shell out (mysqldump, mysqlbinlog, age) with the
        # derived identifier appearing in object-storage keys and filenames.
        for name in ("blog$(id)", "blog;rm -rf /", "blog|cat", "blog&&true"):
            with self.assertRaises(naming.InvalidTenantName):
                naming.validate_tenant_name(name)

    def test_accepts_up_to_the_mysql_account_name_limit(self):
        name = "a" * naming.MAX_TENANT_NAME_LENGTH
        naming.validate_tenant_name(name)  # does not raise
        self.assertEqual(
            len(naming.TENANT_DB_PREFIX) + len(name), naming.MAX_MYSQL_ACCOUNT_NAME_LENGTH
        )

    def test_rejects_one_over_the_mysql_account_name_limit(self):
        with self.assertRaises(naming.InvalidTenantName):
            naming.validate_tenant_name("a" * (naming.MAX_TENANT_NAME_LENGTH + 1))


class SqlIdentifierTests(unittest.TestCase):
    def test_folds_hyphens_to_underscores(self):
        self.assertEqual(naming.sql_identifier("blog-archive"), "blog_archive")

    def test_leaves_a_hyphen_free_name_unchanged(self):
        self.assertEqual(naming.sql_identifier("blog"), "blog")


class DatabaseAndUserNameTests(unittest.TestCase):
    def test_shares_the_prefix(self):
        self.assertEqual(naming.database_and_user_name("blog"), "ghost_blog")

    def test_stays_within_the_mysql_account_name_limit_at_the_boundary(self):
        sql_id = naming.sql_identifier("a" * naming.MAX_TENANT_NAME_LENGTH)
        name = naming.database_and_user_name(sql_id)
        self.assertEqual(len(name), naming.MAX_MYSQL_ACCOUNT_NAME_LENGTH)


class DatabaseNameAgreesWithTheTypeScriptExamplesTests(unittest.TestCase):
    """infra/tenant/naming.test.ts states that its database names agree with
    this module. Its examples are compared here, so a change to either side
    that the other does not follow fails in this suite."""

    def test_every_example_in_naming_test_ts_is_produced_here(self) -> None:
        text = NAMING_TEST_TS.read_text(encoding="utf-8")
        pairs = TS_DB_NAME_RE.findall(text)
        self.assertTrue(
            pairs,
            f"{NAMING_TEST_TS} has no `databaseAndUserName` examples in the expected form; "
            "naming.py cannot be compared with it",
        )
        for slug, expected in pairs:
            with self.subTest(slug=slug):
                self.assertEqual(
                    naming.database_and_user_name(naming.sql_identifier(slug)),
                    expected,
                    f"{NAMING_TEST_TS} expects {expected!r} for slug {slug!r}, "
                    "and naming.py produces a different name",
                )


if __name__ == "__main__":
    unittest.main()
