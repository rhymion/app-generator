"""
Every branding variable lib/site-config.ts reads (NEXT_PUBLIC_APP_*) reaches the build on Vercel and on GCP
(Issue #1561). A variable missing from one of the files below is silently empty on that platform.
See docs/knowledge/noindex-default-and-branding-env-vars.md.

Run:
    cd code_generator && python3 -m pytest tests/test_branding_env_vars.py -v
"""
import re
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[2]
_NAME = r'NEXT_PUBLIC_APP_[A-Z_]+'
DOCKERFILE = 'code_generator/templates/Dockerfile.jinja2'


def _read(path: str) -> str:
    return (REPO / path).read_text(encoding='utf-8')


VARIABLES = set(re.findall(rf'process\.env\.({_NAME})', _read('lib/site-config.ts')))


def test_site_config_reads_the_known_variables():
    assert {'NEXT_PUBLIC_APP_TITLE', 'NEXT_PUBLIC_APP_HEADER_TITLE', 'NEXT_PUBLIC_APP_COPYRIGHT',
            'NEXT_PUBLIC_APP_ICON', 'NEXT_PUBLIC_APP_HEADER_ICON'} <= VARIABLES


@pytest.mark.parametrize('path, pattern', [
    (DOCKERFILE, rf'^ARG ({_NAME})=""$'),
    (DOCKERFILE, rf'^(?:ENV|   ) ({_NAME})="\$\{{\1\}}"'),
    ('scripts/vercel-env.sh', rf'^  inject_var ({_NAME}) "\$\1" "\$target"$'),
    ('.env.example', rf'^({_NAME})=""$'),
    ('.env.vercel.production.local.example', rf'^({_NAME})=$'),
    ('.env.gcp.production.local.example', rf'^({_NAME})=$'),
    ('.env.aws.production.local.example', rf'^({_NAME})=$'),
    ('.env.azure.production.local.example', rf'^({_NAME})=$'),
])
def test_file_carries_every_variable(path, pattern):
    assert set(re.findall(pattern, _read(path), re.M)) == VARIABLES


@pytest.mark.parametrize('script', ['scripts/gcp-deploy.sh', 'scripts/container-deploy-common.sh'])
def test_deploy_passes_every_variable(script):
    loop = re.search(r'for _?var in ((?:NEXT_PUBLIC_|\s|\\|[A-Z_])+); do\n\s+(?:_BRANDING_BUILD_ARGS|args)\+=\(--build-arg', _read(script))
    assert loop, 'the loop that fills the build arguments was not found'
    assert set(re.findall(_NAME, loop.group(1))) == VARIABLES


def test_dockerfile_sets_the_variables_in_the_builder_stage_before_the_build():
    dockerfile = _read(DOCKERFILE)
    stage = dockerfile[dockerfile.index('FROM task-runner AS builder'):]
    assert stage.index('ARG NEXT_PUBLIC_APP_') < stage.index('ENV NEXT_PUBLIC_APP_') < stage.index('RUN npm run build')
    # Earlier stages do not read them, so a changed value rebuilds only the builder stage.
    assert 'NEXT_PUBLIC_APP_' not in dockerfile[:dockerfile.index('FROM task-runner AS builder')]
