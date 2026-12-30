"""Tests for branchleft_safety_metrics.py: one recorded-report series per site and item.

Run from portal/host: python3 -m unittest test_safety_metrics
"""

from __future__ import annotations

import pathlib
import tempfile
import unittest

import branchleft_safety_metrics as m


def row(tenant: str, item: int, outcome: str, recorded: str, made: str = '2026-12-22T09:00:00+00:00') -> m.Row:
    return m.Row(
        tenant=tenant,
        item=item,
        outcome=outcome,
        report_made_at=m.parse_time(made),
        recorded_at=m.parse_time(recorded),
    )


class NewestRowPerSiteAndItem(unittest.TestCase):
    def test_keeps_the_newest_recorded_row_for_each_site_and_item(self) -> None:
        rows = [
            row('site-a', 1, 'reported', '2026-12-22T10:00:00+00:00'),
            row('site-a', 1, 'test', '2026-12-23T10:00:00+00:00'),
            row('site-a', 2, 'reported', '2026-12-22T11:00:00+00:00'),
        ]
        newest = m.newest_per_site_and_item(rows)
        self.assertEqual(len(newest), 2)
        by_key = {(r.tenant, r.item): r for r in newest}
        self.assertEqual(by_key[('site-a', 1)].outcome, 'test')

    def test_keeps_both_when_recorded_at_is_equal_order_independent(self) -> None:
        a = row('site-a', 1, 'reported', '2026-12-22T10:00:00+00:00')
        b = row('site-a', 1, 'test', '2026-12-22T10:00:00+00:00')
        self.assertEqual(m.newest_per_site_and_item([a, b]), m.newest_per_site_and_item([b, a]))


class RenderSeries(unittest.TestCase):
    def test_writes_one_line_per_site_and_item_with_recorded_epoch_seconds(self) -> None:
        text = m.render([row('site-a', 3, 'reported', '2026-12-22T10:00:00+00:00')])
        self.assertIn('# TYPE safety_report_recorded_timestamp_seconds gauge', text)
        self.assertIn(
            'safety_report_recorded_timestamp_seconds{tenant="site-a",item="3"} 1797933600',
            text,
        )

    def test_label_values_are_escaped(self) -> None:
        text = m.render([row('a"b\\c\nd', 1, 'reported', '2026-12-22T10:00:00+00:00')])
        self.assertIn('tenant="a\\"b\\\\c\\nd"', text)

    def test_outcome_is_not_a_label(self) -> None:
        text = m.render([row('site-a', 1, 'test', '2026-12-22T10:00:00+00:00')])
        self.assertNotIn('outcome', text)


class ParseRows(unittest.TestCase):
    def test_refuses_a_time_without_a_zone(self) -> None:
        with self.assertRaises(ValueError):
            m.parse_time('2026-12-22T10:00:00')

    def test_refuses_an_unknown_outcome(self) -> None:
        with self.assertRaises(ValueError):
            m.row_from_json({'tenant': 't', 'item': 1, 'outcome': 'hash', 'report_made_at': '2026-12-22T09:00:00+00:00', 'recorded_at': '2026-12-22T10:00:00+00:00'})


class WriteTextfile(unittest.TestCase):
    def test_writes_the_file_atomically_into_the_directory(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            target = pathlib.Path(tmp) / 'safety_report.prom'
            m.write_textfile(target, 'x 1\n')
            self.assertEqual(target.read_text(), 'x 1\n')
            self.assertEqual(sorted(p.name for p in pathlib.Path(tmp).iterdir()), ['safety_report.prom'])


if __name__ == '__main__':
    unittest.main()
