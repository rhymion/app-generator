"""
The Expo app's packages are one exact set (Issue #1603).

`expo` floated next to an exact `react-native`; a fresh install took an Expo patch that needed a newer
React Native and the iOS app closed at launch. mobile/ has no tracked lock file, so the template pins.
"""
import json
import re
import subprocess
import sys
from pathlib import Path

import yaml

import pytest

from generate import _make_env, _render

REPO_ROOT = Path(__file__).resolve().parents[2]
WORKFLOW = REPO_ROOT / '.github' / 'workflows' / 'mobile-dependencies.yml'
SCRIPT = REPO_ROOT / 'scripts' / 'check_mobile_dependencies.sh'
INSTALLED_CHECK = REPO_ROOT / 'scripts' / 'check_mobile_installed_versions.py'
TEMPLATE = REPO_ROOT / 'code_generator' / 'templates' / 'mobile' / 'package.json.jinja2'


def _flags() -> set[str]:
    return set(re.findall(r'\bhas_\w+', re.sub(r'\{#.*?#\}', '', TEMPLATE.read_text(), flags=re.S)))


def test_every_runtime_package_is_pinned_exactly():
    package = json.loads(_render(
        _make_env(), 'mobile/package.json.jinja2', {'app_slug': 'x', **dict.fromkeys(_flags(), True)}))
    ranges = {k: v for k, v in package['dependencies'].items() if not re.fullmatch(r'\d+\.\d+\.\d+', v)}
    assert ranges == {}
    assert {'expo', 'react-native', 'expo-updates', 'expo-dev-client', 'expo-splash-screen'} <= set(package['dependencies'])
    # Peers of expo-router: without a line here npm installs the newest ones (Issue #1614).
    assert {'react-native-gesture-handler', 'react-native-reanimated', 'react-native-worklets'} <= set(package['dependencies'])


def test_the_check_installs_every_optional_package():
    assert _flags() == set(re.findall(r"'(has_\w+)'", SCRIPT.read_text()))


def test_the_check_runs_on_a_schedule():
    workflow = yaml.safe_load(WORKFLOW.read_text())
    triggers = workflow[True]  # YAML 1.1 reads the key `on` as a boolean
    assert triggers['schedule'] and 'workflow_dispatch' in triggers
    assert triggers['pull_request']['paths'][0] == TEMPLATE.relative_to(REPO_ROOT).as_posix()
    runs = [step.get('run', '') for step in workflow['jobs']['check']['steps']]
    assert 'bash scripts/check_mobile_dependencies.sh' in runs
    assert 'npx expo install --check' in SCRIPT.read_text()
    assert 'scripts/check_mobile_installed_versions.py" "$WORK"' in SCRIPT.read_text()
    assert INSTALLED_CHECK.relative_to(REPO_ROOT).as_posix() in triggers['pull_request']['paths']


def _check_installed(app: Path, expected: dict, installed: dict) -> subprocess.CompletedProcess:
    (app / 'node_modules/expo').mkdir(parents=True)
    (app / 'node_modules/expo/bundledNativeModules.json').write_text(json.dumps(expected))
    packages = {'': {'name': 'app'}, **{path: {'version': v, 'peer': True} for path, v in installed.items()}}
    (app / 'package-lock.json').write_text(json.dumps({'packages': packages}))
    return subprocess.run([sys.executable, str(INSTALLED_CHECK), str(app)], capture_output=True, text=True)


@pytest.mark.parametrize('expected, version, ok', [
    ('0.13.3', '0.13.3', True),
    ('0.13.3', '0.15.0', False),
    ('~3.3.0', '3.3.4', True),
    ('~3.3.0', '3.5.2', False),
    ('~3.3.2', '3.3.1', False),
    ('^15.0.2', '15.1.1', True),
    ('^15.0.2', '16.0.0', False),
    ('^0.2.3', '0.3.0', False),
    ('>=1.0.0', '1.0.0', False),  # a form the check does not know is reported
])
def test_a_package_installed_only_as_a_peer_is_compared(tmp_path, expected, version, ok):
    result = _check_installed(tmp_path, {'native': expected}, {'node_modules/native': version, 'node_modules/other': '1.0.0'})
    assert (result.returncode == 0) is ok, result.stderr
    assert ok or f'node_modules/native: installed {version}, Expo expects {expected}' in result.stderr


def test_a_nested_scoped_copy_is_compared(tmp_path):
    result = _check_installed(tmp_path, {'@x/native': '1.0.0'}, {
        'node_modules/@x/native': '1.0.0', 'node_modules/a/node_modules/@x/native': '2.0.0'})
    assert result.returncode == 1
    assert 'node_modules/a/node_modules/@x/native: installed 2.0.0' in result.stderr


def test_comparing_nothing_fails(tmp_path):
    assert _check_installed(tmp_path, {'native': '1.0.0'}, {'node_modules/other': '1.0.0'}).returncode == 1
