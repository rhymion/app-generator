"""
The Expo app's packages are one exact set (Issue #1603).

`expo` floated next to an exact `react-native`; a fresh install took an Expo patch that needed a newer
React Native and the iOS app closed at launch. mobile/ has no tracked lock file, so the template pins.
"""
import json
import re
from pathlib import Path

import yaml

from generate import _make_env, _render

REPO_ROOT = Path(__file__).resolve().parents[2]
WORKFLOW = REPO_ROOT / '.github' / 'workflows' / 'mobile-dependencies.yml'
SCRIPT = REPO_ROOT / 'scripts' / 'check_mobile_dependencies.sh'
TEMPLATE = REPO_ROOT / 'code_generator' / 'templates' / 'mobile' / 'package.json.jinja2'


def _flags() -> set[str]:
    return set(re.findall(r'\bhas_\w+', re.sub(r'\{#.*?#\}', '', TEMPLATE.read_text(), flags=re.S)))


def test_every_runtime_package_is_pinned_exactly():
    package = json.loads(_render(
        _make_env(), 'mobile/package.json.jinja2', {'app_slug': 'x', **dict.fromkeys(_flags(), True)}))
    ranges = {k: v for k, v in package['dependencies'].items() if not re.fullmatch(r'\d+\.\d+\.\d+', v)}
    assert ranges == {}
    assert {'expo', 'react-native', 'expo-updates', 'expo-dev-client', 'expo-splash-screen'} <= set(package['dependencies'])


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
