"""Identify an already running local demo without contacting a proxy."""

import json
import sys
from urllib.error import URLError
from urllib.request import ProxyHandler, build_opener


def is_demo(url: str = "http://127.0.0.1:8765/api/identity") -> bool:
    try:
        opener = build_opener(ProxyHandler({}))
        with opener.open(url, timeout=2) as response:
            data = json.load(response)
        return isinstance(data, dict) and data.get("service") == "openl-mri-research-demo"
    except (URLError, OSError, ValueError, UnicodeError):
        return False


if __name__ == "__main__":
    sys.exit(0 if is_demo() else 1)
