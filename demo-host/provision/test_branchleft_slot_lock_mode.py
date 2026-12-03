#!/usr/bin/env python3
"""The slot wrapper's per-slot lock file is 0600, whatever the umask and whatever mode it had.

The broker runs as another user inside the same mount namespace, so a world-readable lock file
would let it open the file and take flock on it, blocking start, stop and reset for the slot.
This test runs `_acquire_slot_lock` against a temporary lock directory, under a 022 umask (the
usual default, which made the old `open(..., "w")` create 0644), first for a new file and then
for one left at 0644, and asserts the mode is 0600 both times.

Sabotage: restore `handle = open(_lock_path(slot), "w")` and this test fails on the mode check.
"""

from __future__ import annotations

import os
import stat
import tempfile
import unittest
from unittest import mock

import branchleft_slot as bs


class SlotLockModeTests(unittest.TestCase):
    def test_slot_lock_file_is_0600_under_a_022_umask(self):
        old_umask = os.umask(0o022)
        try:
            with tempfile.TemporaryDirectory() as tmp:
                with mock.patch.object(bs, "LOCK_DIR", tmp):
                    lock_path = bs._lock_path("0")

                    handle = bs._acquire_slot_lock("0")
                    handle.close()
                    self.assertEqual(0o600, stat.S_IMODE(os.stat(lock_path).st_mode))

                    # A file left at 0644 by an earlier run is corrected, not kept.
                    os.chmod(lock_path, 0o644)
                    handle = bs._acquire_slot_lock("0")
                    handle.close()
                    self.assertEqual(0o600, stat.S_IMODE(os.stat(lock_path).st_mode))
        finally:
            os.umask(old_umask)


if __name__ == "__main__":
    unittest.main()
