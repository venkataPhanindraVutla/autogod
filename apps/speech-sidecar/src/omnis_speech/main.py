"""Entry point: `omnis-speech`. Reads command lines on stdin, writes event lines on stdout."""

from __future__ import annotations

import sys

from .protocol import encode
from .real_engines import build_engines
from .server import Server


def main() -> int:
    out = sys.stdout

    def write(message: dict) -> None:
        out.write(encode(message) + "\n")
        out.flush()

    server = Server(build_engines(), write)
    try:
        for line in sys.stdin:
            line = line.strip()
            if line:
                server.handle_line(line)
        server.drain()
    finally:
        server.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
