#!/usr/bin/env python3
"""Compares the installed packages of an Expo app with the versions its `expo` package expects (Issue #1614).

Usage: python3 scripts/check_mobile_installed_versions.py <app directory after npm install>

`npx expo install --check` reads only the packages package.json lists. A native package that npm installs because
another package names it as a peer takes the newest version and is not reported. This check reads every installed
package from package-lock.json and compares it with node_modules/expo/bundledNativeModules.json.
Exit 0: all match. Exit 1: a mismatch, or nothing to compare.
"""
import json
import re
import sys
from pathlib import Path


def matches(version: str, expected: str) -> bool:
    """Whether `version` is in `expected`: an exact version, `~x.y.z` or `^x.y.z`, the forms Expo uses."""
    if version == expected:
        return True
    wanted = re.fullmatch(r'([~^])(\d+)\.(\d+)\.(\d+)', expected)
    actual = re.fullmatch(r'(\d+)\.(\d+)\.(\d+)', version)
    if not wanted or not actual:
        return False  # an unknown form is reported, not passed over
    low = tuple(int(part) for part in wanted.groups()[1:])
    have = tuple(int(part) for part in actual.groups())
    if wanted[1] == '~':
        fixed = 2
    else:  # ^ keeps everything up to the first number that is not zero
        fixed = next((i + 1 for i, part in enumerate(low) if part), 3)
    return have >= low and have[:fixed] == low[:fixed]


def main(app: Path) -> int:
    expected = json.loads((app / 'node_modules/expo/bundledNativeModules.json').read_text())
    installed = json.loads((app / 'package-lock.json').read_text())['packages']
    compared = 0
    wrong = []
    for path, entry in installed.items():
        name = path.rpartition('node_modules/')[2]
        if not path or name not in expected:
            continue
        compared += 1
        if not matches(entry['version'], expected[name]):
            wrong.append(f"  {path}: installed {entry['version']}, Expo expects {expected[name]}")
    if not compared:
        print('No installed package is named in bundledNativeModules.json: nothing was compared.', file=sys.stderr)
        return 1
    if wrong:
        print('Installed packages that differ from what Expo expects:', *wrong, sep='\n', file=sys.stderr)
        return 1
    print(f'{compared} installed packages match bundledNativeModules.json.')
    return 0


if __name__ == '__main__':
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    sys.exit(main(Path(sys.argv[1])))
