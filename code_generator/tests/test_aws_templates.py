"""The CloudFormation templates under scripts/aws/ (Issue #1563): what cfn-lint cannot know about this app.

cfn-lint is not a dependency of the repository; docs/knowledge/aws-deployment.md says how to run it after an edit."""
import re
import sys
from pathlib import Path

import pytest
import yaml

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / 'scripts'))
import aws_config  # noqa: E402

TEMPLATES = ('foundation', 'migrate', 'service')
NAMES = ['AUTH_SECRET', 'DATABASE_URL', 'REDIS_URL']


class _Loader(yaml.SafeLoader):
    """Reads `!Sub x` and the like as {'Sub': x}."""


def _tag(loader, suffix, node):
    if isinstance(node, yaml.ScalarNode):
        return {suffix: loader.construct_scalar(node)}
    return {suffix: loader.construct_sequence(node, deep=True)}


_Loader.add_multi_constructor('!', _tag)


def _text(name: str) -> str:
    return (ROOT / 'scripts' / 'aws' / f'{name}.yaml').read_text(encoding='utf-8')


def _load(name: str) -> dict:
    return yaml.load(aws_config.render(_text(name), NAMES), Loader=_Loader)['Resources']


def _secret_names(container: dict) -> list[str]:
    return [entry['Name'] for entry in container['Secrets']]


def test_every_imported_value_is_exported():
    exported = set(re.findall(r"Export: \{Name: !Sub '\$\{AWS::StackName\}-(\w+)'\}", _text('foundation')))
    for name in ('migrate', 'service'):
        text = aws_config.render(_text(name), NAMES)
        assert '@secrets' not in text
        imported = set(re.findall(r"Fn::ImportValue: !Sub '\$\{FoundationStack\}-(\w+)'", text))
        assert imported and imported <= exported


def test_containers_get_each_variable_once_and_the_task_runner_the_direct_connection():
    resources = _load('service')
    service = resources['Service']['Properties']['PrimaryContainer']
    runner = resources['TaskRunner']['Properties']['ContainerDefinitions'][0]
    assert _secret_names(service) == NAMES
    assert sorted(_secret_names(runner)) == NAMES
    assert 'DIRECT_URL' in str(runner['Secrets'][0]) and 'JobSecretArn' in str(runner['Secrets'][0])
    assert 'JobSecretArn' not in str(service)


def test_service_matches_the_dockerfile():
    dockerfile = (ROOT / 'code_generator' / 'templates' / 'Dockerfile.jinja2').read_text(encoding='utf-8')
    service = _load('service')['Service']['Properties']
    assert f"EXPOSE {service['PrimaryContainer']['ContainerPort']}" in dockerfile


def test_health_check_renders_a_page_that_needs_no_session():
    path = _load('service')['Service']['Properties']['HealthCheckPath']
    _, locale, page = path.split('/')
    assert f"'{locale}'" in re.search(r'locales: \[(.*?)\]', (ROOT / 'i18n' / 'routing.ts').read_text(encoding='utf-8'))[1]
    assert f"'/{page}'" in re.search(r'PUBLIC_PATHS = \[(.*?)\]', (ROOT / 'proxy.ts').read_text(encoding='utf-8'))[1]
    assert (ROOT / 'app' / '[locale]' / page / 'page.tsx').exists()
    # Every target starts a container with the same page.
    assert f"var startupProbe = {{ path: '{path}'" in (ROOT / 'scripts' / 'azure' / 'service.bicep').read_text(encoding='utf-8')
    assert f'--startup-probe="httpGet.path={path},' in (ROOT / 'scripts' / 'gcp-deploy.sh').read_text(encoding='utf-8')


def test_the_service_role_cannot_read_the_owner_password():
    foundation = _load('foundation')
    assert 'JobSecret' not in str(foundation['ServiceExecutionRole'])
    assert 'JobSecret' in str(foundation['JobExecutionRole'])


def test_the_cache_is_optional_encrypted_and_closed_to_the_internet():
    foundation = _load('foundation')
    names = [name for name in foundation if name.startswith('Redis')]
    assert sorted(names) == ['Redis', 'RedisSecret', 'RedisSecurityGroup', 'RedisSubnets']
    for name in names:
        assert foundation[name]['Condition'] == 'HasManagedRedis'
        # The teardown deletes the stack, and with it the cache.
        assert 'DeletionPolicy' not in foundation[name]
    cache = foundation['Redis']['Properties']
    assert cache['TransitEncryptionEnabled'] is True and cache['AtRestEncryptionEnabled'] is True
    assert cache['AuthToken'] == {'Sub': '{{resolve:secretsmanager:${RedisSecret}}}'}
    assert foundation['RedisSecurityGroup']['Properties']['SecurityGroupIngress'] == [
        {'IpProtocol': 'tcp', 'FromPort': 6379, 'ToPort': 6379, 'CidrIp': {'Ref': 'VpcCidr'}}]
    # The password becomes a part of a URL.
    assert foundation['RedisSecret']['Properties']['GenerateSecretString']['ExcludePunctuation'] is True


def test_attachment_bucket_is_private_and_survives_the_stack():
    bucket = _load('foundation')['AttachmentBucket']
    assert set(bucket['Properties']['PublicAccessBlockConfiguration'].values()) == {True}
    assert len(bucket['Properties']['PublicAccessBlockConfiguration']) == 4
    assert bucket['DeletionPolicy'] == 'RetainExceptOnCreate'


@pytest.mark.parametrize('name', TEMPLATES)
def test_templates_use_no_yaml_anchor(name):
    assert not re.search(r':\s[&*]\w', _text(name))


@pytest.mark.parametrize('bad', ['lower', 'A-B', "X'", ''])
def test_render_refuses_a_name_that_could_change_the_template(bad):
    with pytest.raises(SystemExit):
        aws_config.render(_text('service'), [bad])


def test_overrides_refuse_a_malformed_environment():
    with pytest.raises(SystemExit):
        aws_config.overrides('migrate', 'NOEQUALS', ['npm'])
