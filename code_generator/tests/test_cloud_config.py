"""The top-level `x-cloud` block: accepted providers, and errors instead of silently generating for Vercel."""
import pytest

from cloud_config import CONTAINER_PROVIDERS, cloud_config_errors, container_provider
from validate import SchemaValidationError, validate_generator_config


@pytest.mark.parametrize('provider, service', sorted(CONTAINER_PROVIDERS.items()))
def test_supported_providers(provider, service):
    schema = {'x-cloud': {'enabled': True, 'provider': provider, 'service': service, 'region': 'r'}}
    assert cloud_config_errors(schema) == []
    assert container_provider(schema) == provider


@pytest.mark.parametrize('schema', [{}, {'x-cloud': None}, {'x-cloud': {'enabled': False, 'provider': 'gcp'}}, {'x-cloud': {}}])
def test_vercel_is_the_default(schema):
    assert cloud_config_errors(schema) == []
    assert container_provider(schema) is None


@pytest.mark.parametrize('block, message', [
    ('gcp', 'must be a mapping'),
    ({'enabled': True}, 'x-cloud.provider must be one of'),
    ({'enabled': True, 'provider': 'amazon'}, 'x-cloud.provider must be one of'),
    ({'enabled': True, 'provider': ['aws']}, 'x-cloud.provider must be one of'),
    ({'enabled': 'yes', 'provider': 'aws'}, 'x-cloud.enabled must be a boolean'),
    ({'enabled': True, 'provider': 'aws', 'service': 'cloud_run'}, "must be 'ecs_express'"),
    ({'enabled': True, 'provider': 'aws', 'regoin': 'r'}, 'unknown key'),
])
@pytest.mark.parametrize('rest', [{}, {'x-generator': {'mobile': {'enabled': False}}}])
def test_a_wrong_block_stops_the_generation(block, message, rest):
    with pytest.raises(SchemaValidationError, match=message):
        validate_generator_config({'x-cloud': block, **rest})
