"""Unit tests for the pure helpers. Run on a developer machine: `python3 -m unittest test_pure`.

These do not touch the network, Docker or a database. The trial itself is
run only in GitHub's CI.
"""

from __future__ import annotations

import unittest

from pure import (
    MARKER,
    Column,
    blank_payload,
    build_role_config,
    classify_column,
    is_error_line,
    log_message,
    parse_hits,
    redact,
    result_line,
    search_sql,
    sql_text,
)

DEFAULTS = """\
Log:
  Level: info

# A comment above the block.
InternalAuthZ:
  # Explanatory comment.
  RolePermissionMappings:
    - Role: "SYSTEM_OWNER"
      Permissions:
        - "system.instance.read"
    - Role: "ORG_USER_MANAGER"
      Permissions:
        - "org.read"
        - "user.read"

SystemAuthZ:
  RolePermissionMappings:
    - Role: "SYSTEM_OWNER"
      Permissions:
        - "system.instance.read"
"""


class BuildRoleConfigTest(unittest.TestCase):
    def test_keeps_every_default_role_and_adds_one(self) -> None:
        config = build_role_config(
            DEFAULTS, "ORG_ACCOUNT_REMOVER", ["user.read", "user.delete"]
        )
        self.assertEqual(config.roles_before, 2)
        self.assertEqual(config.roles_after, 3)
        self.assertIn('    - Role: "SYSTEM_OWNER"', config.text)
        self.assertIn('    - Role: "ORG_USER_MANAGER"', config.text)
        self.assertIn('    - Role: "ORG_ACCOUNT_REMOVER"', config.text)

    def test_output_holds_only_the_internal_section(self) -> None:
        config = build_role_config(DEFAULTS, "ORG_ACCOUNT_REMOVER", ["user.read"])
        self.assertTrue(
            config.text.startswith("InternalAuthZ:\n  RolePermissionMappings:\n")
        )
        self.assertNotIn("SystemAuthZ", config.text)
        self.assertNotIn("Log:", config.text)

    def test_new_role_lists_exactly_its_permissions(self) -> None:
        config = build_role_config(
            DEFAULTS, "ORG_ACCOUNT_REMOVER", ["user.read", "user.delete"]
        )
        tail = config.text.split('- Role: "ORG_ACCOUNT_REMOVER"')[1]
        self.assertEqual(
            tail,
            '\n      Permissions:\n        - "user.read"\n        - "user.delete"\n',
        )

    def test_refuses_a_role_that_already_exists(self) -> None:
        with self.assertRaises(ValueError):
            build_role_config(DEFAULTS, "ORG_USER_MANAGER", ["user.read"])

    def test_refuses_a_comment_inside_the_list(self) -> None:
        broken = DEFAULTS.replace(
            '    - Role: "ORG_USER_MANAGER"',
            '    # inside\n    - Role: "ORG_USER_MANAGER"',
        )
        with self.assertRaises(ValueError):
            build_role_config(broken, "ORG_ACCOUNT_REMOVER", ["user.read"])

    def test_refuses_a_file_without_the_section(self) -> None:
        with self.assertRaises(ValueError):
            build_role_config(
                "Log:\n  Level: info\n", "ORG_ACCOUNT_REMOVER", ["user.read"]
            )


class BlankPayloadTest(unittest.TestCase):
    def test_blanks_personal_strings_and_keeps_shape(self) -> None:
        payload: dict[str, object] = {
            "userName": "jane-1",
            "firstName": "Jane",
            "lastName": "Doe",
            "email": "jane@proof.test",
            "emailVerified": True,
            "count": 3,
            "other": {"keep": "value", "email": "nested@proof.test"},
            "list": [{"firstName": "A"}, "kept"],
        }
        blanked = blank_payload(payload)
        self.assertEqual(
            blanked,
            {
                "userName": MARKER,
                "firstName": MARKER,
                "lastName": MARKER,
                "email": MARKER,
                "emailVerified": True,
                "count": 3,
                "other": {"keep": "value", "email": MARKER},
                "list": [{"firstName": MARKER}, "kept"],
            },
        )

    def test_blanks_every_string_under_a_credential_object(self) -> None:
        payload: dict[str, object] = {
            "secret": {"cryptoType": 0, "crypted": "abc", "algorithm": "x"}
        }
        self.assertEqual(
            blank_payload(payload),
            {"secret": {"cryptoType": 0, "crypted": MARKER, "algorithm": MARKER}},
        )

    def test_leaves_the_input_untouched(self) -> None:
        payload: dict[str, object] = {"email": "a@proof.test"}
        blank_payload(payload)
        self.assertEqual(payload, {"email": "a@proof.test"})


class SearchTest(unittest.TestCase):
    def test_sql_has_one_part_per_text_like_column_only(self) -> None:
        columns = [
            Column("public", "people", "note", "text"),
            Column("public", "people", "count", "integer"),
            Column("public", "docs", "body", "text"),
            Column("public", "docs", "raw", "bytea"),
        ]
        sql = search_sql(columns, sql_text("x@proof.test"))
        assert sql is not None
        self.assertEqual(sql.count("UNION ALL"), 2)
        self.assertNotIn('"count"', sql)
        self.assertIn("position(convert_to(", sql)
        self.assertIn('strpos("body"::text', sql)

    def test_no_text_columns_means_no_query(self) -> None:
        self.assertIsNone(
            search_sql([Column("public", "t", "n", "integer")], sql_text("x"))
        )

    def test_needle_travels_as_hex(self) -> None:
        # "a'b" in hex is 61 27 62: the quote never reaches the SQL text.
        self.assertEqual(
            sql_text("a'b"), "convert_from(decode('612762', 'hex'), 'UTF8')"
        )

    def test_parses_hit_lines(self) -> None:
        hits = parse_hits("public.people|note|2\nauth.users|email|1\n")
        self.assertEqual(
            [(h.table, h.column, h.rows) for h in hits],
            [("public.people", "note", 2), ("auth.users", "email", 1)],
        )

    def test_parses_empty_output(self) -> None:
        self.assertEqual(parse_hits(""), [])


class ClassifyColumnTest(unittest.TestCase):
    def test_text_like_scalars(self) -> None:
        for name in ("text", "varchar", "bpchar", "name", "json", "jsonb"):
            self.assertEqual(classify_column(name, "b", "S", "", "", ""), "text", name)

    def test_bytea(self) -> None:
        self.assertEqual(classify_column("bytea", "b", "U", "", "", ""), "bytea")

    def test_hstore_and_enum(self) -> None:
        self.assertEqual(classify_column("hstore", "b", "U", "", "", ""), "text")
        self.assertEqual(classify_column("mood", "e", "E", "", "", ""), "text")

    def test_domain_over_text_and_over_enum(self) -> None:
        self.assertEqual(classify_column("slug", "d", "S", "text", "b", ""), "text")
        self.assertEqual(classify_column("ranked", "d", "E", "mood", "e", ""), "text")

    def test_array_of_text_only(self) -> None:
        self.assertEqual(classify_column("_text", "b", "A", "", "", "text"), "text")
        self.assertIsNone(classify_column("_int4", "b", "A", "", "", "int4"))

    def test_other_types_are_left_out(self) -> None:
        self.assertIsNone(classify_column("int8", "b", "N", "", "", ""))
        self.assertIsNone(classify_column("timestamptz", "b", "D", "", "", ""))
        self.assertIsNone(classify_column("uuid", "b", "U", "", "", ""))


class ResultLineTest(unittest.TestCase):
    def test_line_form(self) -> None:
        self.assertEqual(
            result_line("A2", "removed: HTTP 200"), "RESULT A2: removed: HTTP 200"
        )

    def test_redacts_secret_text(self) -> None:
        self.assertEqual(
            redact("token abc123 and abc123", ["abc123"]),
            "token <redacted> and <redacted>",
        )

    def test_empty_secret_is_ignored(self) -> None:
        self.assertEqual(redact("plain", [""]), "plain")


class LogLines(unittest.TestCase):
    NEW = 'zitadel-1  | time=2026-12-24T12:28:49.171Z level=ERROR msg="push failed" request.id=ab err.message="no such row"'
    OLD = 'zitadel-1  | time="2026-12-24T12:28:49Z" level=error msg="push failed" caller="/a/b.go:1" error="no such row"'

    def test_an_error_is_seen_in_both_forms(self) -> None:
        self.assertTrue(is_error_line(self.NEW))
        self.assertTrue(is_error_line(self.OLD))
        self.assertTrue(is_error_line('{"level":"error","msg":"x"}'))

    def test_a_line_that_only_talks_of_an_error_is_not_one(self) -> None:
        self.assertFalse(is_error_line('level=INFO msg="error count 0"'))
        self.assertFalse(is_error_line('level=WARN msg="x" err.kind=Internal'))

    def test_the_message_has_no_time_or_request_id(self) -> None:
        self.assertEqual(log_message(self.NEW), "push failed: no such row")
        self.assertEqual(log_message(self.OLD), "push failed: no such row")
        self.assertEqual(log_message("nothing to see"), "nothing to see")


if __name__ == "__main__":
    unittest.main()
