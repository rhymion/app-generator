"""The Bicep templates under scripts/azure/ (Issue #1563): what the Bicep compiler cannot know about this app.

The compiler is not a dependency of the repository; docs/knowledge/azure-deployment.md says how to run it after an edit."""
import re
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / 'scripts'))
import azure_config  # noqa: E402


def _text(name: str) -> str:
    return (ROOT / 'scripts' / 'azure' / f'{name}.bicep').read_text(encoding='utf-8')


def _resource(name: str, symbol: str) -> str:
    """The text of one top-level resource or module, up to its closing brace."""
    match = re.search(rf'^(?:resource|module) {symbol} .*?^\}}\]?$', _text(name), re.M | re.S)
    assert match, f'{name}.bicep has no {symbol}'
    return match[0]


@pytest.mark.parametrize('name', ['migrate', 'service', 'task-runner'])
def test_every_used_foundation_value_is_an_output(name):
    # `foundation` is an untyped object, so a misspelt name would fail only during a deployment.
    outputs = set(re.findall(r'^output (\w+)', _text('foundation'), re.M))
    used = set(re.findall(r'\bfoundation\.(\w+)', re.sub(r'//.*|@description.*', '', _text(name))))
    assert used and used <= outputs


def test_the_app_matches_the_dockerfile():
    dockerfile = (ROOT / 'code_generator' / 'templates' / 'Dockerfile.jinja2').read_text(encoding='utf-8')
    path, port = re.search(r"var probe = \{ path: '([^']+)', port: (\d+) \}", _text('service')).groups()
    assert path in dockerfile and f'EXPOSE {port}' in dockerfile
    assert f'targetPort: {port}' in _text('service')


def test_only_the_startup_probe_renders_a_page():
    app = _resource('service', 'app')
    assert ("{ type: 'Startup', httpGet: startupProbe, initialDelaySeconds: 4, periodSeconds: 15, timeoutSeconds: 15, "
            'failureThreshold: 8 }') in app
    for kind in ('Readiness', 'Liveness'):
        assert f"{{ type: '{kind}', httpGet: probe," in app


def test_only_the_jobs_can_read_the_owner_password():
    roles = _text('roles')
    assert 'appPrincipalId' not in _resource('roles', 'readJobVault')
    assert 'jobVault' not in _resource('roles', 'readAppVault')
    assert roles.count('scope: jobVault') == 1
    app = _resource('service', 'app')
    assert 'jobsIdentity' not in app and 'jobVault' not in app
    # Code in a job's container cannot use the identity either.
    for name in ('migrate', 'task-runner'):
        assert "identity: foundation.jobsIdentityId, lifecycle: 'None'" in _text(name)


def test_the_task_runner_gets_the_direct_connection():
    runner = _text('task-runner')
    assert "filter(appSecrets, s => s.variable != 'DATABASE_URL')" in runner
    assert "{ variable: 'DATABASE_URL', uri: directUrlSecretUri }" in runner
    assert "name: 'direct-url'" in _text('service')


def test_attachments_are_private_and_survive_the_teardown():
    storage = _resource('foundation', 'storage')
    for line in ('allowBlobPublicAccess: false', 'allowSharedKeyAccess: false', 'supportsHttpsTrafficOnly: true', "publicAccess: 'None'"):
        assert line in storage
    # azure-teardown.sh deletes what has the tag.
    assert 'tags' not in storage
    for symbol in ('registry', 'vaults', 'redis', 'logs', 'environment', 'identities'):
        assert 'tags: tags' in _resource('foundation', symbol)


def test_the_cache_is_optional_and_needs_tls_and_a_key():
    redis = _resource('foundation', 'redis')
    for line in ('= if (managedRedis) {', "minimumTlsVersion: '1.2'", "clientProtocol: 'Encrypted'", "accessKeysAuthentication: 'Enabled'"):
        assert line in redis
    # ioredis is not in cluster mode, and azure-deploy.sh builds the address with this port.
    assert "clusteringPolicy: 'OSSCluster'" not in redis and 'port: 10000' in redis
    assert ':10000"' in (ROOT / 'scripts' / 'azure-deploy.sh').read_text(encoding='utf-8')
    assert not re.search(r'^output .*[kK]eys', _text('foundation'), re.M)


def test_audit_log_copies_are_optional_and_have_an_account_of_their_own():
    storage = _resource('foundation', 'auditStorage')
    for line in ('= if (auditLog) {', 'allowBlobPublicAccess: false', 'allowSharedKeyAccess: false', 'supportsHttpsTrafficOnly: true',
                 "publicAccess: 'None'", 'isVersioningEnabled: true', 'immutableStorageWithVersioning: { enabled: true }'):
        assert line in storage
    # azure-teardown.sh deletes what has the tag.
    assert 'tags' not in storage
    assert 'param auditLog bool = false' in _text('foundation')
    # With versioning, a deleted attachment would live on.
    assert 'isVersioningEnabled' not in _resource('foundation', 'storage')
    # The role module gets a complete name even when there is no such account.
    assert "auditStorageName: 'staudit${unique}'" in _resource('foundation', 'roles') and "name: 'staudit${unique}'" in storage
    # A name that three files must agree on.
    assert "name: 'audit-log'" in storage and "/default/audit-log'" in _text('roles')
    assert "{ name: 'AUDIT_LOG_AZURE_CONTAINER', value: 'audit-log' }" in _text('service')


def test_the_app_can_only_read_and_create_audit_log_copies():
    role = _resource('roles', 'auditCopyWriter')
    blobs = 'Microsoft.Storage/storageAccounts/blobServices/containers/blobs/'
    assert re.findall(rf"'({blobs}[^']+)'", role) == [
        f'{blobs}read', f'{blobs}add/action', f'{blobs}immutableStorage/runAsSuperUser/action']
    # No other kind of permission, such as a wildcard or a management action.
    assert re.findall(r'(\w*[aA]ctions):', role) == ['dataActions'] and '*' not in role
    # Role names are unique in a tenant.
    assert "roleName: 'Audit-log copy writer (${auditStorageName})'" in role
    assignment = _resource('roles', 'writeAuditCopies')
    assert 'roleDefinitionId: auditCopyWriter.id' in assignment and 'storageBlobDataContributor' not in assignment
    for symbol in ('auditCopyWriter', 'writeAuditCopies'):
        assert '= if (auditLog) {' in _resource('roles', symbol)
    assert _text('roles').count('scope: auditCopies') == 1
    assert 'roleDefinitionId: storageBlobDataContributor' in _resource('roles', 'useAttachments')


def test_the_variables_of_the_audit_log_adapter_are_set():
    adapter = (ROOT / 'lib' / 'audit-log-integrity' / 'storage-azure.ts').read_text(encoding='utf-8')
    assert set(re.findall(r"name: '(AUDIT_LOG_AZURE_\w+)'", _text('service'))) == set(re.findall(r'env\.(AUDIT_LOG_AZURE_\w+)', adapter))


@pytest.mark.parametrize('name', ['migrate', 'service'])
def test_secret_values_are_a_secure_parameter_and_no_output(name):
    text = _text(name)
    assert '@secure()\nparam secretValues object' in text
    assert not re.search(r'^output .*secret', text, re.M | re.I)


def test_parameters_separate_names_from_values(monkeypatch):
    monkeypatch.setenv('B_KEY', 'v')
    result = azure_config.parameters({'x': {'type': 'String', 'value': 'y'}}, ['a=b=c', 'n:=3'], ['B_KEY'])['parameters']
    assert result == {'foundation': {'value': {'x': 'y'}}, 'a': {'value': 'b=c'}, 'n': {'value': 3},
                      'secretNames': {'value': ['B_KEY']}, 'secretValues': {'value': {'B_KEY': 'v'}}}


@pytest.mark.parametrize('call', [
    lambda: azure_config.parameters(None, ['noequals'], None),
    lambda: azure_config.parameters(None, [], ['lower']),
    lambda: azure_config.execution([{'name': 'm', 'resources': {'cpu': 1, 'memory': '2Gi'}}], 'NOEQUALS', ['npm']),
])
def test_malformed_input_is_refused(call):
    with pytest.raises(SystemExit):
        call()
