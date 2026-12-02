"""Entry point: `python3 -m warmup_controller --help`. See shell.py."""

from __future__ import annotations

import sys

from .shell import main

if __name__ == "__main__":
    sys.exit(main())
