"""The top-level `x-cloud` block: which cloud the generated app is deployed to (docs/knowledge/cloud-providers.md).

Vercel is the default and needs no block. Every provider listed here runs the app as a container, so all of them
get the Dockerfile and the standalone Next.js output, and none reads vercel.json.
"""
from __future__ import annotations

# provider -> the service its deployment uses (the only value `service` may have).
CONTAINER_PROVIDERS = {
    'gcp': 'cloud_run',
    'aws': 'ecs_express',
    'azure': 'container_apps',
}

_KEYS = frozenset({'enabled', 'provider', 'service', 'region'})


def container_provider(schema: dict) -> str | None:
    """The provider of an enabled `x-cloud` block, or None when the app is deployed to Vercel."""
    block = schema.get('x-cloud')
    if not isinstance(block, dict) or block.get('enabled') is not True:
        return None
    provider = block.get('provider')
    return provider if provider in CONTAINER_PROVIDERS else None


def cloud_config_errors(schema: dict) -> list[str]:
    """Errors of the `x-cloud` block. A typo must not silently produce the output for Vercel."""
    block = schema.get('x-cloud')
    if block is None:
        return []
    if not isinstance(block, dict):
        return ['x-cloud must be a mapping (e.g. `enabled: true`, `provider: gcp`).']
    errors: list[str] = []
    unknown = sorted(str(k) for k in block if k not in _KEYS)
    if unknown:
        errors.append(f'x-cloud has unknown key(s) {unknown}; supported: {sorted(_KEYS)}.')
    enabled = block.get('enabled', False)
    if not isinstance(enabled, bool):
        errors.append(f'x-cloud.enabled must be a boolean (true/false), got {enabled!r}.')
    if enabled is not True:
        return errors
    provider = block.get('provider')
    if not isinstance(provider, str) or provider not in CONTAINER_PROVIDERS:
        errors.append(f'x-cloud.provider must be one of {sorted(CONTAINER_PROVIDERS)} when x-cloud is enabled, '
                      f'got {provider!r}. For Vercel, remove the x-cloud block.')
        return errors
    service = block.get('service')
    if service is not None and service != CONTAINER_PROVIDERS[provider]:
        errors.append(f'x-cloud.service for provider {provider} must be {CONTAINER_PROVIDERS[provider]!r} '
                      f'(or left out), got {service!r}.')
    return errors
