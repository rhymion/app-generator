"""`x-cache`: the opt-in per-entity read cache for the generated list query (Issue #1500).

Declared on an entity (a view-level key, like `x-filter-values`):

    x-cache:
      ttl_seconds: 60              # required, 1..3600
      max_entries: 500             # optional, 1..100000, default 500
      allow_sensitive_fields: true # required when the entity has x-pii or write-only fields

The generated `get<Entity>Page()` (getters_internal.ts.jinja2) then reads its `findMany` + `count`
through `readThroughEntityCache()` (lib/_entity_read_cache.ts), and generate.py writes
`lib/entity_read_cache_relations.ts`, the relation map that function uses to tag each entry with
every model its query reads. No entity declaring the key means no generated change at all. See
docs/knowledge/entity-read-cache.md.
"""

from __future__ import annotations

from helpers.schema_helpers import get_write_only_field_names

CACHE_KEY = 'x-cache'
DEFAULT_MAX_ENTRIES = 500
MAX_TTL_SECONDS = 3600
MAX_ENTRIES_LIMIT = 100_000
_ALLOWED_KEYS = frozenset({'ttl_seconds', 'max_entries', 'allow_sensitive_fields'})


def _is_int(value) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def sensitive_field_names(raw_props: dict) -> list[str]:
    """Fields whose values a cached row would keep in process memory and that need the author's
    explicit decision: x-pii fields (any value but `none`) and write-only (credential) fields."""
    pii = [
        name for name, prop in (raw_props or {}).items()
        if isinstance(prop, dict) and prop.get('x-pii') not in (None, 'none')
    ]
    return sorted(set(pii) | set(get_write_only_field_names(raw_props or {})))


def read_cache_errors(entity: str, declared, raw_props: dict) -> list[str]:
    """Errors for one entity's `x-cache` value (`declared`); [] when it is valid."""
    where = f"Entity '{entity}': x-cache"
    if not isinstance(declared, dict):
        return [f"{where} must be a mapping with ttl_seconds (and optionally max_entries, allow_sensitive_fields)."]
    errors: list[str] = []
    unknown = sorted(set(declared) - _ALLOWED_KEYS)
    if unknown:
        errors.append(f"{where} has unknown key(s) {unknown}; supported: {sorted(_ALLOWED_KEYS)}.")
    ttl = declared.get('ttl_seconds')
    if not _is_int(ttl) or not 1 <= ttl <= MAX_TTL_SECONDS:
        errors.append(f"{where}.ttl_seconds must be an integer from 1 to {MAX_TTL_SECONDS}, got {ttl!r}.")
    if 'max_entries' in declared:
        size = declared['max_entries']
        if not _is_int(size) or not 1 <= size <= MAX_ENTRIES_LIMIT:
            errors.append(f"{where}.max_entries must be an integer from 1 to {MAX_ENTRIES_LIMIT}, got {size!r}.")
    allow = declared.get('allow_sensitive_fields', False)
    if not isinstance(allow, bool):
        errors.append(f"{where}.allow_sensitive_fields must be true or false, got {allow!r}.")
        return errors
    sensitive = sensitive_field_names(raw_props)
    if sensitive and not allow:
        errors.append(
            f"{where}: the entity has x-pii or write-only fields {sensitive}, which cached rows keep in "
            "process memory for the TTL. Set allow_sensitive_fields: true to accept that, or do not cache it."
        )
    if allow and not sensitive:
        errors.append(f"{where}.allow_sensitive_fields is set, but the entity has no x-pii or write-only fields; remove it.")
    return errors


def read_cache_context(declared) -> dict | None:
    """The template context for a valid `x-cache` value, or None when the entity does not declare it."""
    if declared is None:
        return None
    return {
        'ttl_ms': int(declared['ttl_seconds']) * 1000,
        'max_entries': int(declared.get('max_entries', DEFAULT_MAX_ENTRIES)),
    }


def relation_map(prisma_models: dict) -> dict[str, dict[str, str]]:
    """Model -> relation field -> target model, for every relation field (both sides) in schema.prisma."""
    out: dict[str, dict[str, str]] = {}
    for name in sorted(prisma_models):
        fields = {
            field.name: field.prisma_type
            for field in prisma_models[name].fields.values()
            if field.prisma_type in prisma_models
        }
        out[name] = dict(sorted(fields.items()))
    return out
