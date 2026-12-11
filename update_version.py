#!/usr/bin/env python3
"""Bump ST Download Manager to a new version (single source of truth).

Usage: python3 update_version.py 0.1.7

Updates package.json, package-lock.json, extension/manifest.json and
extension/manifest.firefox.json. The desktop app reads its version from
package.json at runtime (app.getVersion()), so no source file carries a
hardcoded version. Every step is verified: if a file is missing or its
version does not change as expected, the script exits non-zero instead
of printing success.
"""

import json
import re
import sys
from pathlib import Path


def fail(message):
    print(f"[FAIL] {message}", file=sys.stderr)
    sys.exit(1)


def bump_json(path, new_version):
    data = json.loads(Path(path).read_text(encoding="utf-8"))
    old = data.get("version")
    if old is None:
        fail(f"{path}: no top-level 'version' field")
    if old == new_version:
        print(f"  [=] {path} already at {new_version}")
        return
    data["version"] = new_version
    Path(path).write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")
    print(f"  [OK] {path}: {old} -> {new_version}")


def main():
    if len(sys.argv) != 2 or not re.fullmatch(r"\d+\.\d+\.\d+", sys.argv[1].strip()):
        print("Usage: python3 update_version.py <new_version>  (e.g. 0.1.7)", file=sys.stderr)
        sys.exit(1)
    new_version = sys.argv[1].strip()
    print(f"[*] Bumping ST Download Manager to {new_version}")

    bump_json("package.json", new_version)
    # package-lock.json carries the version twice (root package + packages[""]).
    lock = Path("package-lock.json")
    lock_text = lock.read_text(encoding="utf-8")
    updated, count = re.subn(r'"version": "\d+\.\d+\.\d+"', f'"version": "{new_version}"', lock_text, count=2)
    if count != 2:
        fail("package-lock.json: expected 2 top-level version fields")
    lock.write_text(updated, encoding="utf-8")
    print(f"  [OK] package-lock.json -> {new_version}")

    bump_json("extension/manifest.json", new_version)
    bump_json("extension/manifest.firefox.json", new_version)

    # Verify: re-read every file and confirm the new version stuck.
    for path in ("package.json", "extension/manifest.json", "extension/manifest.firefox.json"):
        actual = json.loads(Path(path).read_text(encoding="utf-8"))["version"]
        if actual != new_version:
            fail(f"{path}: version is {actual}, expected {new_version}")
    print(f"\n[SUCCESS] ST Download Manager is now at {new_version}")


if __name__ == "__main__":
    main()
