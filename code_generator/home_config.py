"""Top page configuration: the top-level `x-home` schema key (Issue #1517).

`x-home.sections` lists what the signed-in top page shows, in order. Each section
has a `type`; a record section can narrow its entities (`entities:`) and set the
default page size (`limit`), and the two time-boxed sections a default period in
days (`days`). Without `x-home` every section is shown with the defaults below.

This module only reads and checks the declaration and decides which entities a
section can show. `generate.py` writes the result into `lib/home/catalog.ts` and
the per-entity home list modules. See docs/knowledge/home-page.md.
"""

from __future__ import annotations

from validate import SchemaValidationError

PROFILE = 'profile'
APPROVAL_INBOX = 'approval_inbox'
ASSIGNED = 'assigned'
MY_SUBMISSIONS = 'my_submissions'
MY_DECISIONS = 'my_decisions'
RECENT = 'recent'

# The order a schema without `x-home` shows the sections in.
SECTION_TYPES: tuple[str, ...] = (PROFILE, APPROVAL_INBOX, ASSIGNED, MY_SUBMISSIONS, MY_DECISIONS, RECENT)
APPROVAL_SECTION_TYPES: frozenset[str] = frozenset({APPROVAL_INBOX, MY_SUBMISSIONS, MY_DECISIONS})
RECORD_SECTION_TYPES: tuple[str, ...] = tuple(t for t in SECTION_TYPES if t != PROFILE)
# Sections that only look back a number of days.
DAYS_SECTION_TYPES: frozenset[str] = frozenset({RECENT, MY_DECISIONS})

DEFAULT_LIMIT = 10
DEFAULT_DAYS = 14
LIMIT_RANGE = (1, 50)
DAYS_RANGE = (1, 365)

_PROFILE_KEYS = frozenset({'type'})
_RECORD_KEYS = frozenset({'type', 'limit', 'entities'})
_DAYS_KEYS = _RECORD_KEYS | {'days'}


def _allowed_keys(section_type: str) -> frozenset[str]:
    if section_type == PROFILE:
        return _PROFILE_KEYS
    if section_type in DAYS_SECTION_TYPES:
        return _DAYS_KEYS
    return _RECORD_KEYS


def _int_in_range(value, low: int, high: int) -> bool:
    return isinstance(value, int) and not isinstance(value, bool) and low <= value <= high


def resolve_home_sections(schema: dict) -> list[dict]:
    """The declared (or default) sections with defaults filled in.

    Each item is `{type, limit, days, entities}`: `limit` / `days` are None where
    the section takes none, `entities` is None when the section is not narrowed.
    Raises SchemaValidationError listing every problem of the declaration.
    """
    if 'x-home' not in schema:
        return [_with_defaults({'type': t}) for t in SECTION_TYPES]

    block = schema['x-home']
    if not isinstance(block, dict):
        raise SchemaValidationError('x-home: must be a mapping with a `sections` list')
    errors: list[str] = []
    unknown = sorted(set(block) - {'sections'})
    if unknown:
        errors.append(f'x-home: unknown key(s) {unknown}; only `sections` is allowed')
    sections = block.get('sections')
    if not isinstance(sections, list):
        errors.append('x-home.sections: must be a list (an empty list shows no section)')
        raise SchemaValidationError('\n'.join(errors))

    seen: set[str] = set()
    resolved: list[dict] = []
    for i, raw in enumerate(sections):
        where = f'x-home.sections[{i}]'
        if not isinstance(raw, dict):
            errors.append(f'{where}: must be a mapping with a `type`')
            continue
        section_type = raw.get('type')
        if section_type not in SECTION_TYPES:
            errors.append(f'{where}: unknown type {section_type!r}; one of {list(SECTION_TYPES)}')
            continue
        if section_type in seen:
            errors.append(f'{where}: type {section_type!r} is declared more than once')
            continue
        seen.add(section_type)
        extra = sorted(set(raw) - _allowed_keys(section_type))
        if extra:
            errors.append(f'{where} ({section_type}): unknown key(s) {extra}')
        if 'limit' in raw and not _int_in_range(raw['limit'], *LIMIT_RANGE):
            errors.append(f'{where} ({section_type}): limit must be an integer from {LIMIT_RANGE[0]} to {LIMIT_RANGE[1]}')
        if 'days' in raw and not _int_in_range(raw['days'], *DAYS_RANGE):
            errors.append(f'{where} ({section_type}): days must be an integer from {DAYS_RANGE[0]} to {DAYS_RANGE[1]}')
        if 'entities' in raw:
            names = raw['entities']
            if not isinstance(names, list) or not names or not all(isinstance(n, str) for n in names):
                errors.append(f'{where} ({section_type}): entities must be a non-empty list of entity names')
            elif len(set(names)) != len(names):
                errors.append(f'{where} ({section_type}): entities lists an entity more than once')
        resolved.append(_with_defaults(raw))
    if errors:
        raise SchemaValidationError('\n'.join(errors))
    return resolved


def _with_defaults(raw: dict) -> dict:
    section_type = raw['type']
    if section_type == PROFILE:
        return {'type': PROFILE, 'limit': None, 'days': None, 'entities': None}
    entities = raw.get('entities')
    return {
        'type': section_type,
        'limit': raw.get('limit', DEFAULT_LIMIT),
        'days': raw.get('days', DEFAULT_DAYS) if section_type in DAYS_SECTION_TYPES else None,
        'entities': list(entities) if isinstance(entities, list) else None,
    }


def has_approvable_bridge(props: dict) -> bool:
    """Whether a raw entity's properties carry the `approvable` one-to-one bridge."""
    return any(
        isinstance(p, dict)
        and (p.get('x-relationship') or {}).get('type') == 'one-to-one_bridge'
        and (p.get('x-relationship') or {}).get('target') == 'approvable'
        for p in props.values()
    )


def eligible_section_types(ctx: dict, *, has_list_page: bool, approvable: bool) -> set[str]:
    """The record sections an entity can appear in.

    A home list shows the entity's list-page columns and links to its view page,
    so the entity needs both pages (`has_list_page`: list page generated with a
    table, `can_view`). Then:

    - assigned: an `assignee_id` column or an `assignees` relation to user (Issue #1521);
    - recent: every generated model has creator_id / updater_id, but an
      `x-self-only` entity (the user's own settings) is left out;
    - the approval sections: the `approvable` bridge.
    """
    if not (has_list_page and ctx.get('can_view')):
        return set()
    types: set[str] = set()
    if ctx.get('has_assignee_id') or ctx.get('has_assignees'):
        types.add(ASSIGNED)
    if not ctx.get('is_self_only'):
        types.add(RECENT)
    if approvable:
        types.update(APPROVAL_SECTION_TYPES)
    return types


def build_home_catalog(sections: list[dict], eligibility: dict[str, set[str]]) -> list[dict]:
    """Attach each record section's entities (in schema order) to the sections.

    `eligibility` maps each entity (view key) to its eligible section types, in
    schema order. A section that names an entity which cannot appear in it fails
    generation, so a typo or a lost column is not silently dropped.
    """
    errors: list[str] = []
    out: list[dict] = []
    for section in sections:
        section_type = section['type']
        if section_type == PROFILE:
            out.append({**section, 'entities': []})
            continue
        possible = [name for name, types in eligibility.items() if section_type in types]
        named = section['entities']
        if named is None:
            chosen = possible
        else:
            bad = [n for n in named if n not in possible]
            if bad:
                errors.append(
                    f'x-home ({section_type}): {bad} cannot appear in this section. '
                    f'An entity needs a list page with a table and a view page; {_why(section_type)}. '
                    f'Possible here: {possible}'
                )
            chosen = [n for n in named if n in possible]
        out.append({**section, 'entities': chosen})
    if errors:
        raise SchemaValidationError('\n'.join(errors))
    return out


def _why(section_type: str) -> str:
    if section_type == ASSIGNED:
        return 'it also needs an assignee_id column or an assignees relation to user'
    if section_type == RECENT:
        return 'an x-self-only entity is never shown'
    return 'it also needs the approvable bridge (x-relationship type one-to-one_bridge, target approvable)'
