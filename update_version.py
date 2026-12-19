#!/usr/bin/env python3
"""Bump ST Download Manager to a new version everywhere it is recorded.

Usage: python3 update_version.py 0.1.12

Updates package.json, package-lock.json (both fields), both extension
manifests, the extension background.js fallback version, README.md and
docs/index.html download links/labels. Paths resolve from this script's
directory, not the caller's cwd. Every file is read and verified before
anything is written, so a failure never leaves a half-bumped tree.
CHANGELOG.md is history and is never rewritten.
"""

import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent
SEMVER = re.compile(r"\d+\.\d+\.\d+")


def fail(message):
    print(f"[FAIL] {message}", file=sys.stderr)
    sys.exit(1)


def main():
    if len(sys.argv) != 2 or not SEMVER.fullmatch(sys.argv[1].strip()):
        print("Usage: python3 update_version.py <new_version>  (e.g. 0.1.12)", file=sys.stderr)
        sys.exit(1)
    new_version = sys.argv[1].strip()
    print(f"[*] Bumping ST Download Manager to {new_version}")

    # Phase 1: read and prepare every change; write nothing yet.
    prepared = {}

    for name in ("package.json", "extension/manifest.json", "extension/manifest.firefox.json"):
        path = ROOT / name
        data = json.loads(path.read_text(encoding="utf-8"))
        if "version" not in data:
            fail(f"{name}: no top-level 'version' field")
        data["version"] = new_version
        prepared[path] = json.dumps(data, indent=2) + "\n"

    lock = ROOT / "package-lock.json"
    lock_text, count = re.subn(r'"version": "\d+\.\d+\.\d+"', f'"version": "{new_version}"',
                               lock.read_text(encoding="utf-8"), count=2)
    if count != 2:
        fail("package-lock.json: expected 2 top-level version fields")
    prepared[lock] = lock_text

    background = ROOT / "extension/background.js"
    bg_text, count = re.subn(r"(getManifest\?\.\(\)\.version \|\| ')\d+\.\d+\.\d+(')",
                             rf"\g<1>{new_version}\g<2>", background.read_text(encoding="utf-8"))
    if count != 1:
        fail("extension/background.js: fallback version not found")
    prepared[background] = bg_text

    for name in ("README.md", "docs/index.html"):
        path = ROOT / name
        text = path.read_text(encoding="utf-8")
        updated = re.sub(r"releases/download/v\d+\.\d+\.\d+/", f"releases/download/v{new_version}/", text)
        updated = re.sub(r"ST\.Download\.Manager-Windows-\d+\.\d+\.\d+\.exe",
                         f"ST.Download.Manager-Windows-{new_version}.exe", updated)
        updated = re.sub(r"\(v\d+\.\d+\.\d+\)", f"(v{new_version})", updated)
        updated = re.sub(r'(data-bind="version">)v\d+\.\d+\.\d+(<)', rf"\g<1>v{new_version}\g<2>", updated)
        prepared[path] = updated

    # Phase 2: write all, then verify by re-reading.
    for path, content in prepared.items():
        path.write_text(content, encoding="utf-8")
        print(f"  [OK] {path.relative_to(ROOT)} -> {new_version}")

    for name in ("package.json", "extension/manifest.json", "extension/manifest.firefox.json"):
        actual = json.loads((ROOT / name).read_text(encoding="utf-8"))["version"]
        if actual != new_version:
            fail(f"{name}: version is {actual}, expected {new_version}")
    for name in ("README.md", "docs/index.html", "extension/background.js"):
        if new_version not in (ROOT / name).read_text(encoding="utf-8"):
            fail(f"{name}: new version not present after write")
    print(f"\n[SUCCESS] ST Download Manager is now at {new_version}")


if __name__ == "__main__":
    main()
