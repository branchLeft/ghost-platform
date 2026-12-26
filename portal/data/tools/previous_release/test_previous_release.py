"""Tests for previous_release.py: the breaking-only rule, the verdict, and the pin rules."""

from __future__ import annotations

import json
import subprocess
import tempfile
import unittest
from pathlib import Path
from typing import Any

import previous_release as pr

DIGEST = "sha256:" + "a" * 64
OTHER_DIGEST = "sha256:" + "b" * 64
SHA = "1" * 40
BP = "\n--> statement-breakpoint\n"


def version(name: str, tags: list[str]) -> dict[str, Any]:
    return {"name": name, "metadata": {"container": {"tags": tags}}}


def journal(tags: list[str]) -> bytes:
    entries = [{"idx": i, "version": "7", "when": 1, "tag": tag, "breakpoints": True} for i, tag in enumerate(tags)]
    return json.dumps({"version": "7", "dialect": "postgresql", "entries": entries}).encode()


class ClassifyTests(unittest.TestCase):
    def assertAdditive(self, sql: str) -> None:
        self.assertEqual(pr.breaking_findings("m", sql), [], sql)

    def assertBreaking(self, sql: str) -> None:
        self.assertNotEqual(pr.breaking_findings("m", sql), [], sql)

    def test_additive_create_table_and_index_pass(self) -> None:
        self.assertAdditive('CREATE TABLE "portal"."x" ("id" integer PRIMARY KEY, "note" text)' + BP)
        self.assertAdditive('CREATE UNIQUE INDEX "x_note" ON "portal"."x" ("note")' + BP)

    def test_additive_add_nullable_column_passes(self) -> None:
        self.assertAdditive('ALTER TABLE "portal"."account" ADD COLUMN "signup_key" text' + BP)

    def test_additive_add_not_null_column_with_default_passes(self) -> None:
        self.assertAdditive("ALTER TABLE portal.account ADD COLUMN flag boolean NOT NULL DEFAULT false;")

    def test_additive_check_and_unique_constraints_pass(self) -> None:
        self.assertAdditive(
            'ALTER TABLE "portal"."account" ADD CONSTRAINT "account_signup_key_unique" UNIQUE("signup_key");'
            + BP
            + 'ALTER TABLE "portal"."account" ADD CONSTRAINT "k" CHECK ("portal"."account"."signup_key" ~ \'^[0-9a-f]{64}$\');'
        )

    def test_additive_function_and_grant_pass(self) -> None:
        self.assertAdditive(
            "CREATE FUNCTION portal.f() RETURNS integer LANGUAGE sql AS $$ SELECT 1; $$;\n"
            "GRANT EXECUTE ON FUNCTION portal.f() TO app;"
        )

    def test_a_drop_column_breaks(self) -> None:
        self.assertBreaking('ALTER TABLE "portal"."tenant_register" DROP COLUMN "kind";')

    def test_a_drop_column_in_a_multi_clause_alter_breaks(self) -> None:
        self.assertBreaking("ALTER TABLE portal.t ADD COLUMN a text, DROP COLUMN b;")

    def test_a_rename_column_breaks(self) -> None:
        self.assertBreaking('ALTER TABLE "portal"."t" RENAME COLUMN "old" TO "new";')

    def test_a_rename_table_breaks(self) -> None:
        self.assertBreaking('ALTER TABLE "portal"."t" RENAME TO "u";')

    def test_a_type_change_breaks(self) -> None:
        self.assertBreaking('ALTER TABLE "portal"."t" ALTER COLUMN "c" SET DATA TYPE bigint;')
        self.assertBreaking('ALTER TABLE "portal"."t" ALTER COLUMN "c" TYPE text;')

    def test_a_new_not_null_column_without_default_breaks(self) -> None:
        self.assertBreaking("ALTER TABLE portal.t ADD COLUMN must_have text NOT NULL;")

    def test_set_not_null_on_existing_column_breaks(self) -> None:
        self.assertBreaking('ALTER TABLE "portal"."t" ALTER COLUMN "c" SET NOT NULL;')

    def test_drop_not_null_and_set_default_are_additive(self) -> None:
        self.assertAdditive('ALTER TABLE "portal"."t" ALTER COLUMN "c" DROP NOT NULL;')
        self.assertAdditive('ALTER TABLE "portal"."t" ALTER COLUMN "c" SET DEFAULT \'x\';')

    def test_a_foreign_key_breaks(self) -> None:
        self.assertBreaking(
            'ALTER TABLE "portal"."t" ADD CONSTRAINT "t_fk" FOREIGN KEY ("p") REFERENCES "portal"."u" ("id");'
        )

    def test_drop_table_and_drop_function_break(self) -> None:
        self.assertBreaking('DROP TABLE "portal"."t";')
        self.assertBreaking("DROP FUNCTION portal.f();")

    def test_delete_and_update_break(self) -> None:
        self.assertBreaking("DELETE FROM portal.t WHERE id = 1;")
        self.assertBreaking("UPDATE portal.t SET c = 'x';")

    def test_create_or_replace_breaks(self) -> None:
        self.assertBreaking("CREATE OR REPLACE FUNCTION portal.f() RETURNS integer LANGUAGE sql AS $$ SELECT 2; $$;")

    def test_an_unknown_statement_fails_closed(self) -> None:
        self.assertBreaking("CREATE TRIGGER t BEFORE INSERT ON portal.t EXECUTE FUNCTION portal.f();")

    def test_revoke_from_public_on_a_function_this_change_creates_is_additive(self) -> None:
        sql = "CREATE FUNCTION portal.f() RETURNS integer AS $$ SELECT 1 $$;\nREVOKE ALL ON FUNCTION portal.f() FROM PUBLIC;"
        self.assertEqual(pr.breaking_findings("m", sql, pr.created_functions(pr.split_statements(sql))), [])

    def test_revoke_from_public_on_an_existing_function_breaks(self) -> None:
        self.assertBreaking("REVOKE ALL ON FUNCTION portal.old(text) FROM PUBLIC;")

    def test_a_comment_mentioning_a_drop_does_not_break(self) -> None:
        self.assertAdditive(
            "-- Earlier this was: DROP COLUMN kind; RENAME TO other.\n"
            "CREATE TABLE portal.x (id integer);"
        )

    def test_semicolons_inside_a_dollar_body_do_not_split(self) -> None:
        statements = pr.split_statements("CREATE FUNCTION f() AS $$ SELECT 1; DROP TABLE t; $$;\nSELECT 2;")
        self.assertEqual(len(statements), 2)
        self.assertAdditive("CREATE FUNCTION f() AS $$ SELECT 1; DROP TABLE t; $$;")

    def test_a_semicolon_inside_a_string_does_not_split(self) -> None:
        self.assertEqual(len(pr.split_statements("INSERT INTO t VALUES ('a;b');")), 1)


class MigrationFindingsTests(unittest.TestCase):
    def test_additive_head_is_green(self) -> None:
        previous = {"meta/_journal.json": journal(["0000_a"]), "0000_a.sql": b"CREATE TABLE a (id integer);"}
        head = {
            "meta/_journal.json": journal(["0000_a", "0001_b"]),
            "0000_a.sql": b"CREATE TABLE a (id integer);",
            "0001_b.sql": b'ALTER TABLE a ADD COLUMN note text' + BP.encode() + b"CREATE INDEX i ON a (note);",
        }
        self.assertEqual(pr.migration_findings(previous, head), [])

    def test_breaking_head_is_red_and_names_the_statement(self) -> None:
        previous = {"meta/_journal.json": journal(["0000_a"]), "0000_a.sql": b"CREATE TABLE a (kind text);"}
        head = {
            "meta/_journal.json": journal(["0000_a", "0001_drop"]),
            "0000_a.sql": b"CREATE TABLE a (kind text);",
            "0001_drop.sql": b"ALTER TABLE a DROP COLUMN kind;",
        }
        findings = pr.migration_findings(previous, head)
        self.assertEqual(len(findings), 1)
        self.assertIn("0001_drop", findings[0])
        self.assertIn("DROP COLUMN", findings[0].upper())

    def test_an_old_drop_already_run_by_the_live_release_is_not_flagged(self) -> None:
        old = {"meta/_journal.json": journal(["0000_a"]), "0000_a.sql": b"ALTER TABLE a DROP COLUMN x;"}
        head = {"meta/_journal.json": journal(["0000_a"]), "0000_a.sql": b"ALTER TABLE a DROP COLUMN x;"}
        self.assertEqual(pr.migration_findings(old, head), [])

    def test_an_edited_applied_migration_is_red(self) -> None:
        previous = {"meta/_journal.json": journal(["0000_a"]), "0000_a.sql": b"CREATE TABLE a (id integer);"}
        head = {"meta/_journal.json": journal(["0000_a"]), "0000_a.sql": b"CREATE TABLE a (id bigint);"}
        self.assertEqual(len(pr.migration_findings(previous, head)), 1)

    def test_a_removed_applied_migration_is_red(self) -> None:
        previous = {"meta/_journal.json": journal(["0000_a", "0001_b"])}
        head = {"meta/_journal.json": journal(["0000_a"])}
        self.assertEqual(len(pr.migration_findings(previous, head)), 1)

    def test_missing_journal_is_an_error_not_a_green(self) -> None:
        with self.assertRaises(pr.CheckError):
            pr.journal_tags('{"entries": "no"}')


class ReadReleaseTests(unittest.TestCase):
    def test_reads_the_previous_release_drizzle_from_git(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            repo = Path(tmp)
            drizzle = repo / "portal" / "data" / "drizzle"
            (drizzle / "meta").mkdir(parents=True)
            (drizzle / "meta" / "_journal.json").write_bytes(journal(["0000_a"]))
            (drizzle / "0000_a.sql").write_text("CREATE TABLE a (id integer);")
            run = lambda *args: subprocess.run(["git", "-C", str(repo), *args], check=True, capture_output=True)
            run("init", "-q")
            run("add", ".")
            run("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "x")
            sha = subprocess.run(
                ["git", "-C", str(repo), "rev-parse", "HEAD"], check=True, capture_output=True, text=True
            ).stdout.strip()
            files = pr.read_release_drizzle(repo, sha)
            self.assertEqual(files["0000_a.sql"], b"CREATE TABLE a (id integer);")
            self.assertIn("meta/_journal.json", files)


class ResolvePreviousShaTests(unittest.TestCase):
    def test_names_the_one_commit_tag_on_the_pinned_digest(self) -> None:
        versions = [version(OTHER_DIGEST, ["2" * 40]), version(DIGEST, [SHA])]
        self.assertEqual(pr.resolve_previous_sha(DIGEST, versions), SHA)

    def test_refuses_a_digest_with_no_commit_tag(self) -> None:
        with self.assertRaises(pr.CheckError):
            pr.resolve_previous_sha(DIGEST, [version(DIGEST, [])])

    def test_refuses_a_digest_with_two_commit_tags(self) -> None:
        with self.assertRaises(pr.CheckError):
            pr.resolve_previous_sha(DIGEST, [version(DIGEST, [SHA, "2" * 40])])

    def test_refuses_a_digest_the_registry_does_not_list(self) -> None:
        with self.assertRaises(pr.CheckError):
            pr.resolve_previous_sha(DIGEST, [version(OTHER_DIGEST, [SHA])])


class LivePinTests(unittest.TestCase):
    def test_reads_the_one_control_plane_app_image_line(self) -> None:
        text = "x: 1\ncontrol_plane_app_image: ghcr.io/branchleft/portal-apps@" + DIGEST + "\n"
        self.assertEqual(pr.live_pin_from_owner_vars(text), "ghcr.io/branchleft/portal-apps@" + DIGEST)

    def test_refuses_two_pin_lines(self) -> None:
        line = "control_plane_app_image: ghcr.io/x@" + DIGEST + "\n"
        with self.assertRaises(pr.CheckError):
            pr.live_pin_from_owner_vars(line + line)


if __name__ == "__main__":
    unittest.main()
