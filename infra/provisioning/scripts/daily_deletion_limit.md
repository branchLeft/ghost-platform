# Daily deletion limit

`daily_deletion_limit.py` caps how many pictures the deleting step may remove
in one UTC day: 20 for each site and 50 in all.

## What it does

- `take(folder, object_key)` answers `True` when the picture may be deleted.
  The count is written to disk before the answer is returned, so a crash
  after a `True` still counts that picture as used.
- It answers `False` when the site or the day's total has reached its limit.
  Nothing is written then.
- The same picture asked for again on the same day answers `True` and is
  counted once, so a retry does not use up the day.
- `used()` returns how many pictures are counted for the current UTC day.
- A new UTC day starts from zero.

## Failing closed

Anything doubtful is a refusal (`erase_tenant_media.Refusal`), and a refusal
means nothing is deleted. That covers a count file that cannot be read,
is not in the expected form, is open to other users, is a link, or cannot
be written. It also covers a clock without a time zone, a lock already held
by another run, and a count dated after today.

A missing count file is a refusal too. `create(path, clock)` makes it once
and refuses to overwrite it, so a deleted count means no deletion.

## Privacy

The count file holds only SHA-256 digests, never a folder or picture name.

## Writing the count

A new file is written beside the old one, flushed and synced, then moved
into place with `os.replace`. If writing or syncing the new file fails, the
old count stays and nothing is deleted. If only the final sync of the
directory fails, the new count is already in place: `take` refuses, and the
picture still counts as used.
