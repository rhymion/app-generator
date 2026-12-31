"""Schema navigation utilities — port of helpers/schema-helpers.ts"""

import re

from keys import x_approval as approval_key

_DATE_FORMATS = frozenset({'date', 'date-time', 'time'})
_SYSTEM_FIELDS = frozenset({'id', 'created_at', 'updated_at', 'creator_id', 'updater_id'})


def _get_actual_type(defn: dict) -> str | None:
    t = defn.get('type')
    if isinstance(t, list):
        return next((x for x in t if x != 'null'), None)
    return t


def resolve_set_fields(entity_props: dict, raw: dict) -> dict:
    """Resolve an x-approval set_fields {field: value} map to the values the
    write actually persists — legacy int-enum labels resolve to their
    ordinal; every other field passes through unchanged. Shared by the
    approval/rejection dispatch context builder and the value-lockdown
    derivation below, so both agree on the exact value a set_fields entry
    writes.
    """
    resolved = {}
    for field, value in raw.items():
        prop_def = entity_props.get(field, {})
        actual = _get_actual_type(prop_def)
        enum_vals = prop_def.get('enum')
        if actual in ('integer', 'number') and isinstance(enum_vals, list) and isinstance(value, str):
            lower_labels = [str(v).lower() for v in enum_vals]
            if value.lower() not in lower_labels:
                raise ValueError(
                    f"set_fields: label '{value}' not found in enum {enum_vals} "
                    f"for field '{field}'"
                )
            resolved[field] = lower_labels.index(value.lower())
        else:
            resolved[field] = value
    return resolved


def resolve_approval_submit_on(raw_def: dict) -> tuple[str | None, object]:
    """Resolve x-approval.submit_on to a single (field, value) pair.

    cmd_818 (edge-trigger integration): the field that gates
    approval_request creation, declared the same shape as
    on_approved/on_rejected.set_fields (a {field: value} map) rather than a
    bare scalar, so a legacy int-enum label resolves through the same
    resolve_set_fields() path the dispatch side already uses. Exactly one
    entry is expected -- the edge trigger only has meaning for a single
    field's transition. Returns (None, None) when submit_on is absent.

    Lives here (not generators.py, where it originated) since PR2b
    (Issue #696 state-transition Stage 1) needs to call it from
    build_context.py, which generators.py itself imports from -- keeping
    it in generators.py would create a circular import. schema_helpers.py
    has no dependency on either module, matching resolve_set_fields (which
    this function already calls) already living here for the same reason.
    generators.py/validate.py/generate.py keep working unchanged: they
    already import this name from generators.py, which now re-exports it
    via its own `from helpers.schema_helpers import (..., resolve_approval_
    submit_on, ...)` rather than defining it.
    """
    x_approval = approval_key.get_or_empty(raw_def)
    raw = x_approval.get('submit_on') or {}
    if not raw:
        return None, None
    if len(raw) > 1:
        raise ValueError(
            f"x-approval.submit_on: expected exactly one field, got {list(raw)}"
        )
    entity_props = raw_def.get('properties', {})
    resolved = resolve_set_fields(entity_props, raw)
    field = next(iter(resolved))
    return field, resolved[field]


def derive_approval_legal_transition_edges(model_def: dict, field: str) -> set[tuple[str, str]] | None:
    """State-transition/x-approval AND-composition support (Issue #696
    Stage 1 PR2b; state-transition-generator-design.md 丙's composition
    law and Case A/B/C). For `field`, when it is ALSO the field x-approval's
    own `submit_on` governs on this same entity, returns the small fixed
    set of (fromState, toState) pairs x-approval itself considers legal:
    submission (the field's own JSON-Schema `default` -> submit_on's
    value), approval (submit_on's value -> on_approved's value), rejection
    (submit_on's value -> on_rejected's value), and — only when the
    rejection is non-terminal — resubmission (on_rejected's value ->
    submit_on's value again; 846b: "the ordinary edit path... must stay
    open in that state").

    Deliberately narrower than Case D's (validate.py) own legal-VALUES set
    (a flat union of the values above): design doc 丙's Case A requires
    rejecting a diagram edge whose two endpoints are EACH individually a
    legal x-approval value but whose PAIR is not one x-approval itself
    would ever produce (e.g. a diagram's direct draft->approved edge when
    x-approval only ever moves draft->submitted->approved) — a values-only
    membership check cannot distinguish that from a genuinely legal edge,
    so this function reasons about pairs, reusing resolve_approval_
    submit_on()/resolve_set_fields() (the same building blocks Case D
    already uses) rather than re-deriving x-approval's own set_fields
    resolution a third time.

    Returns None when this entity has no x-approval submit_on at all, or
    when its submit_on governs a DIFFERENT field than `field` — the design's
    field-scoped independence requirement (an x-approval entity may govern
    a field a diagram never touches, and vice versa); callers must treat
    None as "no AND-composition applies here", not as "reject everything".
    """
    x_approval = approval_key.get_or_empty(model_def)
    submit_field, submit_value = resolve_approval_submit_on(model_def)
    if submit_field != field:
        return None

    entity_props = model_def.get('properties', {})
    edges: set[tuple[str, str]] = set()

    default_value = (entity_props.get(field) or {}).get('default')
    if default_value is not None:
        edges.add((str(default_value), str(submit_value)))

    on_approved_resolved = resolve_set_fields(
        entity_props, (x_approval.get('on_approved') or {}).get('set_fields') or {},
    )
    if field in on_approved_resolved:
        edges.add((str(submit_value), str(on_approved_resolved[field])))

    on_rejected_block = x_approval.get('on_rejected') or {}
    on_rejected_resolved = resolve_set_fields(
        entity_props, on_rejected_block.get('set_fields') or {},
    )
    if field in on_rejected_resolved:
        rejected_value = str(on_rejected_resolved[field])
        edges.add((str(submit_value), rejected_value))
        if not on_rejected_block.get('terminal'):
            edges.add((rejected_value, str(submit_value)))

    return edges


def derive_write_locked_values(model_def: dict) -> dict[str, list]:
    """Per entity, the (field, value) pairs that only the system may
    write — union of:
      - x-approval.on_approved/on_rejected.set_fields values (unchanged
        behavior from the former derive_approval_locked_values)
      - x-write-locked-values explicit declarations (entity-level x-* key,
        {field_name: [value, ...]}) — works independently of x-approval.

    x-state-machines governed fields (Issue #696) are deliberately NOT a
    source here (a correction to this function's own earlier design): every
    entry point that can write a row -- UI Server Action, REST route, CSV
    import (cmd_996, Issue #93) -- funnels through add{{Parent}}/
    update{{Parent}} (service.ts), the same convergence point x-approval's
    own guard already relies on, so a governed field's legality is checked
    there (validateOnUpdate calling lib/state_transitions.ts's
    assertTransitionAllowed()) rather than by locking every non-initial
    diagram state out of the ordinary write path. There is no longer a
    direct-`tx`, service-layer-bypassing writer for these fields to guard
    against -- the value-lockdown mechanism this function implements exists
    for exactly that bypass scenario (Source 1/2 below), which state
    machines no longer have.

    Field-scoped, not entity-wide: locking a field's whole range would also
    block values an ordinary create needs (e.g. the initial pending
    value) — only the specific values named are locked. Not bundled across
    entities either — a value that is locked on one entity may be an
    ordinary user-writable value on another.

    Returns {} when no source declares anything. Callers must treat
    an empty result as "unprotected", not as "nothing to protect here".
    """
    locked: dict[str, list] = {}
    entity_props = model_def.get('properties', {})

    # Source 1: x-approval set_fields (unchanged behavior)
    x_approval = approval_key.get(model_def)
    if x_approval:
        for stage in ('on_approved', 'on_rejected'):
            raw = (x_approval.get(stage) or {}).get('set_fields') or {}
            resolved = resolve_set_fields(entity_props, raw)
            for field, value in resolved.items():
                values = locked.setdefault(field, [])
                if value not in values:
                    values.append(value)

    # Source 2: x-write-locked-values (new, x-approval-independent)
    _merge_x_write_locked(locked, model_def)

    return locked


def is_canonical_model_view(model: str, view_entry: dict, schema: dict) -> bool:
    """Whether `view_entry` IS the model's own canonical screen, as opposed
    to a genuinely separate proxy view of the same underlying model.

    Structural, not name-based (a raw/view-split canonical entity's view
    name equals the model name today, e.g. `role` backed by `__role`, but
    an older/hand-built intermediate schema may instead pair a bare raw
    key like `item` with a `_detail`-suffixed view like `item_detail` --
    matching `def_key == model` alone misclassifies that shape). Mirrors
    `generate_types.py`'s `_resolve_raw_key` hop-counting: the canonical
    view's own `allOf[0].$ref` -- if it has an allOf at all -- points
    DIRECTLY at whichever key actually holds the raw entity (`__{model}`
    when split, `model` itself otherwise); a proxy view's `allOf[0].$ref`
    instead points at the canonical view (one hop further away), e.g. a
    triage desk's `allOf: [{$ref: '#/definitions/service_request'}]`
    referencing the canonical `service_request` view rather than
    `__service_request` directly -- the same two-hop shape documented for
    `setting -> user -> __user`.
    """
    defs = schema.get('definitions', {})
    raw_key_used = f'__{model}' if f'__{model}' in defs else model
    allof = view_entry.get('allOf') or []
    if not allof:
        return True  # no split at all -- view_entry IS the raw entity
    first = allof[0] if isinstance(allof[0], dict) else {}
    first_ref = (first.get('$ref') or '').split('/')[-1]
    return first_ref == raw_key_used


def derive_write_locked_values_for_view(
    model: str, model_def: dict, view_entry: dict, schema: dict,
) -> dict[str, list]:
    """View-scoped variant of `derive_write_locked_values`.

    The entity's own canonical screen (see `is_canonical_model_view`) gets
    the full union (all sources) exactly as `derive_write_locked_values
    (model_def)` always has -- `model_def` already resolves to wherever
    that canonical screen's own x-write-locked-values declaration actually
    lives (a Category C key moves onto the raw twin when the entity is
    split).

    A genuinely separate proxy view of the same Prisma model (e.g. a
    triage desk proxying the raw request model) does NOT inherit the
    canonical screen's Source 2 (x-write-locked-values) declaration by
    default -- transitions into those values are unlocked unless the
    proxy view declares its own x-write-locked-values, which locks the
    value for that view only. Source 1 (x-approval.on_approved/
    on_rejected) is intentionally left unchanged for every view for now --
    always read off model_def regardless of which view is being built.
    Unhooking Source 1 the same way needs a deeper change to
    derive_write_locked_values()'s raw-fixed read of x-approval and is
    tracked separately; not implemented here.
    """
    if is_canonical_model_view(model, view_entry, schema):
        return derive_write_locked_values(model_def)
    return derive_write_locked_values({
        **model_def,
        'x-write-locked-values': view_entry.get('x-write-locked-values'),
    })


def _merge_x_write_locked(locked: dict[str, list], model_def: dict) -> None:
    """Merge model_def['x-write-locked-values'] into `locked` in place.

    Shared by derive_write_locked_values (Source 2 above) and
    derive_post_decision_freeze_values (Source 2 below) so both
    derivations agree on the exact same x-write-locked-values merge logic
    (cmd_1022) -- field existence / enum-membership validity is
    validate.py's responsibility (section 11), both callers trust the
    declaration as-is.
    """
    x_write_locked = model_def.get('x-write-locked-values')
    if x_write_locked and isinstance(x_write_locked, dict):
        for field, values in x_write_locked.items():
            if not isinstance(values, list):
                continue  # validate.py rejects the malformed declaration
            existing = locked.setdefault(field, [])
            for v in values:
                if v not in existing:
                    existing.append(v)


def derive_post_decision_freeze_values(raw_def: dict) -> dict[str, list]:
    """Per x-approval entity, the (field, value) pairs a *row* freezes into
    once it reaches a genuinely decided state -- post-submission
    (submit_on), approved (on_approved), or a *terminal* rejection
    (on_rejected when terminal: true) -- plus any x-write-locked-values
    declaration.

    Deliberately excludes non-terminal on_rejected and on_withdrawn (846b
    amendment): the original design treats a non-terminally-rejected or
    withdrawn row as if the submission had never happened -- outside the
    scope of a post-submission freeze entirely. A terminal rejection has
    no such resubmission path back to submit_on (the fail-closed
    unreachable-resubmission gate documented alongside 846b), so it stays
    a decided, frozen record -- unlike the non-terminal case, this is NOT
    a case 846b intended to leave open.

    Distinct from derive_write_locked_values() above: that function
    answers "what may the *payload* never write" (create/update
    validation) and must keep its existing, wider meaning (it feeds
    build_context.py's write_locked_values, unrelated to row-level
    edit/delete lockdown). This function answers a narrower question --
    "is the *row itself*, right now, in a decided state that forbids
    editing/deleting/invalidating it at all" -- consumed only by
    approval_lockdown_context() (generators.py) (cmd_1022).
    """
    locked: dict[str, list] = {}
    x_approval = approval_key.get(raw_def)
    if x_approval:
        entity_props = raw_def.get('properties', {})

        # submit_on (always included). Inlined rather than calling
        # generators.py's resolve_approval_submit_on() -- that would create
        # a circular import, since generators.py already imports from this
        # module (schema_helpers.py). The "exactly one field" shape is
        # trusted here, same as resolve_approval_submit_on() itself; a
        # malformed multi-field submit_on is a schema authoring error out
        # of scope for this function to detect.
        submit_on_raw = x_approval.get('submit_on') or {}
        if submit_on_raw:
            resolved_submit = resolve_set_fields(entity_props, submit_on_raw)
            submit_field, submit_value = next(iter(resolved_submit.items()))
            values = locked.setdefault(submit_field, [])
            if submit_value not in values:
                values.append(submit_value)

        # on_approved (unconditional -- unchanged from 846b's original
        # scope).
        on_approved_sf = (x_approval.get('on_approved') or {}).get('set_fields') or {}
        for field, value in resolve_set_fields(entity_props, on_approved_sf).items():
            values = locked.setdefault(field, [])
            if value not in values:
                values.append(value)

        # on_rejected -- ONLY when terminal (cmd_1022's extension to 846b).
        on_rejected_block = x_approval.get('on_rejected') or {}
        if on_rejected_block.get('terminal'):
            on_rejected_sf = on_rejected_block.get('set_fields') or {}
            for field, value in resolve_set_fields(entity_props, on_rejected_sf).items():
                values = locked.setdefault(field, [])
                if value not in values:
                    values.append(value)

        # on_withdrawn: NEVER included (846b) -- no code path touches it.

    # Source 2: x-write-locked-values (same merge as derive_write_locked_values above)
    _merge_x_write_locked(locked, raw_def)

    return locked


# Backward-compat alias — kept during the migration window so any import
# of the old name keeps working.
derive_approval_locked_values = derive_write_locked_values


def is_string_prop(prop: dict) -> bool:
    t = prop.get('type')
    if isinstance(t, str):
        return t == 'string'
    if isinstance(t, list):
        return 'string' in t and all(v in ('string', 'null') for v in t)
    return False


def is_write_only_prop(prop: dict) -> bool:
    """True for a string-typed field the writer has restricted to
    upsert-only rendering via `x-custom-component` (target includes
    'upsert' but not 'view') — e.g. password, api_key. The value is
    credential material, not display data: it must never cross into a
    read path (view page, API detail/list/export/search response body).

    Scoped to string fields with no declared 'view' target on purpose.
    A boolean status field like mfa_enabled can *also* be upsert-only at
    the field level while still needing its live value passed to an
    entity-level x-custom-components status widget (e.g. MfaToggle) — that
    field isn't secret material, just routed through a custom control, so
    it must stay out of this predicate (`is_string_prop` gates it out).
    A field that declares target: [upsert, view] has an author-provided
    safe view widget and also falls outside this predicate.
    """
    if not is_string_prop(prop):
        return False
    xc = prop.get('x-custom-component', {})
    if not isinstance(xc, dict):
        return False
    target = xc.get('target') or []
    return 'upsert' in target and 'view' not in target


def get_write_only_field_names(properties: dict) -> list[str]:
    """Names of write-only fields (see is_write_only_prop) on this entity,
    in declaration order."""
    return [
        name for name, prop in properties.items()
        if isinstance(prop, dict) and is_write_only_prop(prop)
    ]


def is_text_column_prop(field_name: str, prop: dict) -> bool:
    """True for a human-readable string column: not an id, FK, enum, CUID,
    date/uri-formatted, Decimal-backed or write-only column.

    The shared base rule of `derive_text_fields` (cross-entity search) and
    `x-trigram-filter` (list panel search), which add their own opt-outs.
    """
    if not isinstance(prop, dict):
        return False
    if not is_string_prop(prop):
        return False
    # id and explicit primary key
    if field_name == 'id' or prop.get('x-primary'):
        return False
    # FK fields: x-relationship annotation or *_id naming convention
    if prop.get('x-relationship') or field_name.endswith('_id'):
        return False
    # enum values (integer or string)
    if isinstance(prop.get('enum'), list):
        return False
    # CUID/ID pattern strings
    pattern = prop.get('pattern', '')
    if pattern and re.search(r'\^c\[a-z0-9\]', pattern):
        return False
    # Non-text formats
    if prop.get('format') in ('date', 'date-time', 'time', 'uri'):
        return False
    # Decimal-backed fields: exposed as JSON type "string" (precision-
    # preserving), but Prisma's Decimal column does not support the
    # `contains` filter this list feeds into (search_helpers.ts.jinja2 /
    # autocomplete_filter.ts.jinja2) -- a string-shape check alone can't
    # tell a Decimal column from an ordinary text column.
    if prop.get('_prisma_decimal_type'):
        return False
    # Write-only fields (e.g. password, api_key)
    xc = prop.get('x-custom-component', {})
    if isinstance(xc, dict) and 'upsert' in (xc.get('target') or []):
        return False
    return True


def derive_text_fields(properties: dict) -> list[str]:
    """Auto-derive searchable text fields from entity properties.

    Excludes noise (id, FK, enum, CUID pattern, date/uri format, write-only)
    and per-field opt-outs (x-search: false). Shared by the pg_trgm/pg_bigm
    full-text search context (generate.py) and the per-entity
    searchXxxOptions autocomplete filter (build_context.py) so both derive
    the same set of human-readable text columns from a single rule.
    """
    return [
        field_name
        for field_name, prop in properties.items()
        if is_text_column_prop(field_name, prop) and prop.get('x-search') is not False
    ]


def resolve_trigram_search_fields(properties: dict, search_fields: list[str]) -> list[str]:
    """Columns the list panel search box matches (and indexes), in order.

    `search_fields` are the entity's cross-entity search trigram columns (empty
    for an entity that is not a search target). A column annotated
    `x-trigram-filter: true` is added; `x-trigram-filter: false` removes it.
    """
    result = list(search_fields)
    for field_name, prop in properties.items():
        if not isinstance(prop, dict):
            continue
        flag = prop.get('x-trigram-filter')
        if flag is True and field_name not in result:
            result.append(field_name)
        elif flag is False and field_name in result:
            result.remove(field_name)
    return result


def trigram_filter_true_fields(properties: dict) -> list[str]:
    """Columns annotated `x-trigram-filter: true`, in declaration order."""
    return [
        field_name
        for field_name, prop in properties.items()
        if isinstance(prop, dict) and prop.get('x-trigram-filter') is True
    ]


def _label_field_paths(label_field) -> list[str]:
    if isinstance(label_field, str):
        return [label_field] if label_field else []
    if isinstance(label_field, list):
        return [str(p) for p in label_field if p]
    return []


def derive_searchable_relation_fields(properties: dict, schema: dict) -> list[dict]:
    """FK relation fields whose `x-relationship.labelField` resolves to a
    searchable string field on the target entity, opted into cross-relation
    substring search for the generated searchXxxOptions getter (a one-hop
    Prisma nested `where`, e.g. inventory matching by its product's name).

    Reads `labelField` — the SAME source `build_label_expression()` uses for
    the CSV-import full-match (cmd_548) and for the label rendered on
    screen — rather than a separate `searchField` attribute. There used to
    be a `searchField`, declared independently on the FK; it was retired
    (cmd_552) because nothing stopped it from drifting away from
    `labelField`, at which point the field shown to the user and the field
    actually searched would silently differ. Deriving from `labelField`
    makes that divergence structurally impossible. Any schema still
    declaring `searchField` is now a validation error — see validate.py.

    A composite `labelField` ([f1, f2]) is evaluated element by element —
    each qualifying element contributes its own `{relation, field}` entry.
    A dotted element (`test_case_version.title`) resolves one more hop
    through one of the target's own FKs and yields `{relation, via, field}`,
    rendered as a two-level nested `where`. Two kinds of element are excluded:
      - dotted paths with more than one extra hop, or whose first segment is
        not an FK of the target (`approver_role.name` on a target without
        that FK): getters.ts.jinja2 renders at most two nested levels — see
        docs/knowledge/label-field-search-semantics.md.
      - non-string-searchable fields: same filter as `derive_text_fields`
        (string type, no `enum`, not a date/uri `format`, not a CUID-pattern
        id) — `contains` is a string-only Prisma operator, and an enum's
        screen label is translated while its stored value is not, so a
        substring match against the raw value would never hit (cmd_493).
    """
    result = []
    for field_name, prop in properties.items():
        if not isinstance(prop, dict):
            continue
        rel = prop.get('x-relationship') or {}
        target = rel.get('target')
        label_field = rel.get('labelField')
        if not target or not label_field:
            continue
        relation_name = field_name.removesuffix('_id') if field_name.endswith('_id') else field_name
        target_props = get_entity_properties(target, schema)
        for path in _label_field_paths(label_field):
            via = None
            lookup_props = target_props
            lookup_name = path
            if '.' in path:
                # Exactly one more hop through one of the target's own FKs
                # (`<fk>.<column>`); longer paths stay excluded.
                via, _, lookup_name = path.partition('.')
                if '.' in lookup_name:
                    continue
                via_prop = target_props.get(f'{via}_id')
                via_target = ((via_prop or {}).get('x-relationship') or {}).get('target') if isinstance(via_prop, dict) else None
                if not via_target:
                    continue
                lookup_props = get_entity_properties(via_target, schema)
            final_prop = lookup_props.get(lookup_name)
            if not isinstance(final_prop, dict):
                continue
            if not is_string_prop(final_prop):
                continue
            if isinstance(final_prop.get('enum'), list):
                continue
            if final_prop.get('format') in ('date', 'date-time', 'time', 'uri'):
                continue
            pattern = final_prop.get('pattern', '')
            if pattern and re.search(r'\^c\[a-z0-9\]', pattern):
                continue
            entry = {'relation': relation_name, 'field': lookup_name}
            if via:
                entry['via'] = via
            result.append(entry)
    return result


def derive_cross_entity_searchable_fields(entity_name: str, schema: dict) -> list[dict]:
    """Additional `{relation, field}` entries for entity_name's own
    searchXxxOptions(), sourced from OTHER entities' composite `labelField`
    declarations that reference entity_name through one of entity_name's OWN
    relations (cmd_627: e.g. goods_receipt_line.inventory_id declares
    `labelField: [item.sku, location.code, ...]` — the `location.code`
    segment is a dotted path relative to goods_receipt_line, but only ONE
    hop relative to inventory itself, since `location` is one of inventory's
    own FK relations).

    `derive_searchable_relation_fields()` only looks at entity_name's OWN
    `fields` block, so it never sees this: nothing on inventory itself
    declares `location.code` anywhere — the declaration lives entirely on
    the *referencing* entity (goods_receipt_line). Without this pass, the
    Cypress test-fixture generator (`build_string_only_label_expression`,
    used by generators_test.py to compute what a test TYPES into the
    autocomplete) and the runtime search generator
    (`derive_searchable_relation_fields`, used by build_context.py to
    compute what searchXxxOptions() actually QUERIES) can silently
    disagree — the exact drift `labelField`-sourcing (cmd_552) was meant to
    make structurally impossible, just one hop further out than that fix
    reached. See docs/knowledge/label-field-search-semantics.md, which
    documented this exact case as "no schema case needs it today" — proj_g's
    goods_receipt_line/approval_flow now do.

    Purely additive: only ever widens the OR-list of a search's per-token
    match — existing searchable fields and their behavior are unchanged.
    """
    own_props = get_entity_properties(entity_name, schema)
    own_relations: dict[str, str] = {}
    for prop_name, prop in own_props.items():
        if not isinstance(prop, dict) or not prop_name.endswith('_id'):
            continue
        rel = prop.get('x-relationship') or {}
        target = rel.get('target')
        if not target:
            continue
        own_relations[prop_name.removesuffix('_id')] = target

    result = []
    seen = set()
    for other_entity, other_def in schema.get('definitions', {}).items():
        # NOTE: self-reference (other_entity == entity_name) is intentionally
        # NOT skipped — a self-ref m2m (e.g. approval_flow.preceded_by
        # targeting approval_flow itself) is exactly the case this exists
        # for, and it's never covered by derive_searchable_relation_fields
        # (which only looks at entity_name's OWN fields with a non-dotted
        # labelField).
        if not isinstance(other_def, dict):
            continue
        for prop_name, prop in (other_def.get('properties') or {}).items():
            if not isinstance(prop, dict):
                continue
            rel = prop.get('x-relationship') or {}
            if rel.get('target') != entity_name:
                continue
            for path in _label_field_paths(rel.get('labelField')):
                if '.' not in path:
                    continue
                relation_name, _, final_field = path.partition('.')
                if relation_name not in own_relations or (relation_name, final_field) in seen:
                    continue
                nested_target = own_relations[relation_name]
                final_prop = get_entity_properties(nested_target, schema).get(final_field)
                if not isinstance(final_prop, dict) or not is_string_prop(final_prop):
                    continue
                if isinstance(final_prop.get('enum'), list):
                    continue
                if final_prop.get('format') in ('date', 'date-time', 'time', 'uri'):
                    continue
                pattern = final_prop.get('pattern', '')
                if pattern and re.search(r'\^c\[a-z0-9\]', pattern):
                    continue
                seen.add((relation_name, final_field))
                result.append({'relation': relation_name, 'field': final_field})
    return result


def is_integer_prop(prop: dict) -> bool:
    t = prop.get('type')
    if isinstance(t, str):
        return t == 'integer'
    if isinstance(t, list):
        return 'integer' in t and all(v in ('integer', 'null') for v in t)
    return False


def derive_searchable_integer_fields(entity_name: str, schema: dict) -> list[str]:
    """Own integer fields that appear as a plain (non-dotted) segment of some
    FK's `x-relationship.labelField` targeting `entity_name`.

    The screen label of such a relation ends in the integer's digits
    (e.g. `[test_case.title, step.name, step_no]` renders `Title Step 1`),
    but `contains` is a string-only Prisma operator, so the integer segment
    never joins the text/relation search fields and the last typed token
    matches nothing. The generated `searchXxxOptions` matches an all-digit
    token against these fields by equality instead, in addition to the
    string fields (see getters.ts.jinja2) — purely additive per token.

    Only integer columns qualify: enum, boolean, decimal, date and FK
    columns keep their existing behavior. Order follows first reference in
    schema declaration order, de-duplicated.
    """
    own_props = get_entity_properties(entity_name, schema)
    result: list[str] = []
    for other_def in schema.get('definitions', {}).values():
        if not isinstance(other_def, dict):
            continue
        for prop in (other_def.get('properties') or {}).values():
            if not isinstance(prop, dict):
                continue
            rel = prop.get('x-relationship') or {}
            if rel.get('target') != entity_name:
                continue
            for path in _label_field_paths(rel.get('labelField')):
                if '.' in path or path in result:
                    continue
                final_prop = own_props.get(path)
                if not isinstance(final_prop, dict) or not is_integer_prop(final_prop):
                    continue
                if isinstance(final_prop.get('enum'), list) or final_prop.get('x-relationship'):
                    continue
                result.append(path)
    return result


def _get_entity_base_props(entity: str, schema: dict) -> dict:
    """Returns the base (raw-entity) properties for an entity, resolving allOf if needed.

    A view entity (`role`) has no properties of its own — its allOf[0] $ref
    points at the raw entity (`__role`) that actually carries them. Most
    chains are one hop, but a proxy view like `setting` (allOf $ref -> the
    `user` VIEW, not `__user`) is two hops, so this walks the $ref chain
    until it lands on a definition with direct properties rather than
    resolving only one level.
    """
    defn = schema['definitions'].get(entity, {})
    seen = set()
    while 'properties' not in defn:
        ref = next((item.get('$ref') for item in defn.get('allOf', []) if item.get('$ref')), None)
        if not ref or ref in seen:
            return {}
        seen.add(ref)
        defn = schema['definitions'].get(ref.split('/')[-1], {})
    return defn['properties']


def _label_field_is_date(label_field, target: str, schema: dict) -> bool:
    """Returns True if the label_field's first path resolves to a date/time field.

    `label_field` may be a single field name, a dotted path through outbound
    m2o / one-to-one relations, or a list of either. For the legacy callers
    that gate downstream behaviour on a single boolean (e.g. test helpers
    reading `dep.label_field_is_date`), True is returned when the FIRST path
    in the labelField ends on a date/time field.
    """
    # Local import to avoid a circular dependency between this module and
    # label_field — the label_field helper imports nothing from here.
    from helpers.label_field import first_label_format
    return first_label_format(label_field, target, schema) in _DATE_FORMATS


def get_detail_properties(parent: str, schema: dict, detail_key: str | None = None) -> dict | None:
    key = detail_key or parent
    defn = schema['definitions'].get(key)
    if not defn:
        return None
    if 'properties' in defn:
        return defn['properties']
    for item in defn.get('allOf', []):
        if 'properties' in item:
            return item['properties']
    return None


def child_has_own_write_capability(x_generate: dict | None) -> bool:
    """True if `x_generate` (a child entity's own x-generate block) grants
    the child at least one of new/edit/delete -- i.e. the child can create,
    edit, or delete its own rows through its own generated page(s)/route(s).

    This is the line for whether a PARENT's edit form may still offer to
    add/edit/delete this child inline (issue #520, cmd_1098 correction):
    whether the child can write itself, not merely whether it has any
    x-generate block at all (a list/view-only child, e.g. one whose
    x-generate explicitly sets new/edit/delete all False, has no write path
    of its own and must stay addable/editable from the parent). Defaults
    match generate_types.py's `generate_config` (a missing new/edit/delete
    key defaults to True, same as every other x-generate flag).

    Returns False when `x_generate` is falsy (no block at all, or an empty
    block) -- a child with no x-generate has no page of its own to write
    through, so it is trivially not independently write-capable.
    """
    if not x_generate:
        return False
    return any(x_generate.get(k, True) is not False for k in ('new', 'edit', 'delete'))


def get_approval_lines_props(parent_def: dict, model: str, schema: dict) -> list[str]:
    """Embedded-line properties whose approvable_id must be pre-created before
    the parent create/update (nested-create can't back-fill a NOT NULL FK).

    Two independent schema signals feed this, and both need identical
    treatment (see docs/receiving-approval-backfill-design.md §5.2 — D2):
    - explicit `x-approval-lines: [prop, ...]` (e.g. receiving_receipt.lines)
    - `x-reservation` with `transaction.strategy: ledger_transaction` whose
      *lines entity itself declares `x-approval`* (e.g. purchase_order.items
      -> purchase_per_item) — its lines carry their own approvable per-line
      just like x-approval-lines children, so they're folded into the same
      list rather than duplicating the pre-create/post-create machinery.

      The x-approval gate matters: ledger_transaction is also used (in tests,
      and potentially future schemas) for reservation lines that carry no
      approval at all — those must NOT get approvable_id injected into a
      nested-create/update body that has no such column.
    """
    props = list(parent_def.get('x-approval-lines') or [])
    xres = parent_def.get('x-reservation') or {}
    if (xres.get('transaction') or {}).get('strategy') == 'ledger_transaction':
        lines_prop = xres.get('lines')
        if lines_prop and lines_prop not in props:
            detail_props = get_detail_properties(model, schema) or {}
            ref = ((detail_props.get(lines_prop) or {}).get('items') or {}).get('$ref', '')
            lines_entity = ref.rsplit('/', 1)[-1]
            if lines_entity and approval_key.has(schema.get('definitions', {}).get(lines_entity) or {}):
                props.append(lines_prop)
    return props


def get_self_only_flags(entity_def: dict) -> tuple[bool, bool]:
    """Resolve an entity's `x-self-only` declaration to (is_self_only, admin_bypass).

    Accepts both the shorthand (`x-self-only: true`) and the explicit dict
    form (`x-self-only: {admin_bypass: true}`). The shorthand's admin_bypass
    always defaults to False: the loose/permissive direction must never be
    the implicit default, so a schema reader can tell who can see a
    self-only entity's rows without checking elsewhere.
    """
    x_self_only = entity_def.get('x-self-only')
    if x_self_only is True:
        return True, False
    if isinstance(x_self_only, dict):
        return True, bool(x_self_only.get('admin_bypass', False))
    return False, False


def resolve_self_only_flags(view_def: dict, model_def: dict) -> tuple[bool, bool]:
    """(is_self_only, admin_bypass) of one view, from its own `x-self-only` and its model's.

    `view_def` is the entity's own definition, `model_def` the raw definition of the model it
    shows (the same declaration twice for an entity that is its model's own screen). A proxy view
    may add the restriction to a model without it (`setting` over `user`), but never loosen the
    model's: a self-only model is self-only in every view, and the Administrator bypass applies
    only when neither declaration withholds it.
    """
    view_on, view_bypass = get_self_only_flags(view_def or {})
    model_on, model_bypass = get_self_only_flags(model_def or {})
    if view_on and model_on:
        return True, view_bypass and model_bypass
    if model_on:
        return True, model_bypass
    return view_on, view_bypass


# Models whose rows are not scoped by an organization_id column: `organization` is the scope
# itself, and a user belongs to organizations through a membership relation.
ORG_UNSCOPED_MODELS = ('organization', 'user')

# View-level key: the reason why an entity over a table with an organization_id column is
# deliberately generated without organization isolation (see org_scope_error).
ORG_SCOPE_EXEMPT_KEY = 'x-org-scope-exempt'


def org_scope_flags(model: str, model_def: dict, schema: dict) -> tuple[bool, bool]:
    """(should_filter_by_org, org_relationship_optional) of every view of `model`.

    `model_def` must be the model's unfiltered definition. Which fields a view shows
    (`x-generate.fields`) must not decide which rows it can reach (GHSA-79r9-g59g-76f2).
    A one-to-one relation to organization counts like a many-to-one one (issue #681).
    """
    org_rel = next((r for r in get_parent_relationships(model_def, schema) if r['target'] == 'organization'), None)
    if org_rel is None or model in ORG_UNSCOPED_MODELS:
        return False, False
    return True, not org_rel['required']


def table_needs_org_scope(model: str, prisma_models: dict) -> bool:
    """Whether the rows of `model` belong to an organization, read from the Prisma table alone.

    Deliberately shares nothing with org_scope_flags(): it is the independent answer the
    generated scoping and the security matrix are checked against.
    """
    table = (prisma_models or {}).get(model)
    return table is not None and 'organization_id' in table.fields and model not in ORG_UNSCOPED_MODELS


def org_scope_error(entity: str, model: str, view_def: dict, scoped: bool, prisma_models: dict) -> str | None:
    """Why the generated organization scoping of `entity` contradicts its table, or None.

    `scoped` is the should_filter_by_org the code is generated with. A table with an
    organization_id column must be scoped in every view of it unless that view states a reason
    in `x-org-scope-exempt`; an exemption that exempts nothing is an error too, so it cannot stay
    behind and hide a later mistake.
    """
    view_def = view_def or {}
    reason = view_def.get(ORG_SCOPE_EXEMPT_KEY)
    exempt = ORG_SCOPE_EXEMPT_KEY in view_def
    if exempt and not (isinstance(reason, str) and reason.strip()):
        return f"'{entity}': {ORG_SCOPE_EXEMPT_KEY} must be a non-empty string stating the reason."
    unscoped = table_needs_org_scope(model, prisma_models) and not scoped
    if unscoped and not exempt:
        return (
            f"'{entity}': table '{model}' has an organization_id column, but the entity would be generated "
            f"without organization isolation, so its users could reach rows of other organizations. Declare "
            f"organization_id with its relation to organization under '{model}' in json_schema.yaml, or state "
            f"why the rows may be shared across organizations in {ORG_SCOPE_EXEMPT_KEY}."
        )
    if exempt and not unscoped:
        return (
            f"'{entity}': {ORG_SCOPE_EXEMPT_KEY} has no effect: "
            + (f"the entity is scoped by organization, and the key does not turn that off."
               if scoped else f"table '{model}' is not scoped by organization.")
            + " Remove it."
        )
    return None


def get_splittable_bridge_field(entity_def: dict) -> str:
    """The property name on an x-splittable entity that holds its per-child
    ledger/reservation bridge FK (e.g. purchase_per_item / receiving_receipt_line's
    inventory_transactionable_id).

    Config-driven via x-splittable.bridgeField, defaulting to
    'inventory_transactionable_id' — the two current x-splittable entities
    reach this field through different parent-side mechanisms (purchase_order's
    x-reservation.transaction.strategy: ledger_transaction vs. receiving_receipt's
    plain x-approval-lines + receiving_receipt_line's own x-ledger-source), so
    there is no single reverse lookup that resolves it for both; the entity's
    own x-splittable config is the one place both agree to declare it (cmd_312
    Phase1; see docs/knowledge/schema-yaml-configuration.md for background).
    """
    split_cfg = entity_def.get('x-splittable')
    split_dict = split_cfg if isinstance(split_cfg, dict) else {}
    return split_dict.get('bridgeField', 'inventory_transactionable_id')


def resolve_ledger_domain(schema: dict, domain_key: str) -> dict:
    """Resolve x-ledger-entities[domain_key] to
    {pool, ledger, transactionable, item_field, location_field,
    lot_field, expiration_field}.

    OD-1 underlying idea: config required, no defaults. Raises ValueError if
    the domain or any of its required keys is not declared in the schema.

    item_field/location_field/lot_field/expiration_field are the pool
    entity's own column names for its item-master FK, location FK, lot
    number, and expiration date (e.g. 'product_id', 'location_id',
    'lot_number', 'expiration_date'). cmd_546: previously these were
    hardcoded literals throughout generators.py and the ledger_* stub /
    split_action_route templates, which silently broke (no error) for any
    consumer naming these columns differently (e.g. one consumer's
    item-master FK is named 'product_id' as a workaround specifically
    because it was hardcoded here). The ledger entity's own columns reuse
    these same names (current consumer schemas declare them identically on
    both sides; no consumer has ever diverged the two).

    cmd_562: location_field is now an id-FK on *both* the pool and the
    ledger entity (matching item_field's existing shape) — the ledger row
    write is a plain id copy (`ledger.location_id = pool.location_id`), not
    a denormalized display-string snapshot. This resolver previously also
    derived location_relation (the Prisma relation accessor, e.g.
    'location_id' -> 'location') and location_label_field/
    location_label_target (the pool entity's x-relationship.labelField/
    .target on location_field) so the ledger stub / split-route templates
    could render a `.name`-equivalent snapshot string and later reverse-look
    -up that string back to a location row. None of that machinery is
    needed once the ledger column is an id itself: there is no display
    string to render and no reverse lookup to invert. PR #269 (cmd_550)
    built exactly that machinery to fix the previous hardcoded-`.name`
    plain-string design; cmd_562 removes both the old bug and the fix
    wholesale in favor of the strictly simpler id-FK design (see
    docs/knowledge/appendix/inventory-reservation-split.md).

    cmd_991: bin_field is OPT-IN, unlike the four fields above — a
    domain may omit `binField` entirely (no bin dimension for that pool),
    in which case bin_field is None and every ledger-row/tuple-match site
    that reads it (guarded by `{% if pool_bin_field %}` in the jinja2
    templates, `if bin_field:` in generators.py) renders exactly as before
    this key existed (golden-diff-zero for a consumer that never declares
    binField, e.g. proj_c's inventory_domain). This mirrors the same
    schema-declares-camelCase / generator-internals-use-snake_case split as
    the four required fields (`binField` -> `bin_field`) — see
    cmd_990/991 design note: a prior attempt to read `domain.get('binField')`
    directly (skipping this resolver) would have collided with the
    internal snake_case dict this function returns.
    """
    domains = schema.get('x-ledger-entities') or {}
    if domain_key not in domains:
        raise ValueError(f"x-ledger-entities.{domain_key!r} not declared in schema")
    domain = domains[domain_key]
    for required_key in (
        'pool', 'ledger', 'transactionable',
        'itemField', 'locationField', 'lotField', 'expirationField',
    ):
        if required_key not in domain:
            raise ValueError(f"x-ledger-entities.{domain_key!r}.{required_key!r} is required")
    return {
        'pool': domain['pool'],
        'ledger': domain['ledger'],
        'transactionable': domain['transactionable'],
        'item_field': domain['itemField'],
        'location_field': domain['locationField'],
        'lot_field': domain['lotField'],
        'expiration_field': domain['expirationField'],
        # cmd_991: OPT-IN — no required_key check, defaults to None.
        'bin_field': domain.get('binField'),
    }


def get_detail_relation_name(parent: str, target: str, schema: dict, detail_key: str | None = None) -> str:
    """Resolves the property name that $ref-s to `target` in the detail definition.
    e.g. for target='organization', finds 'organization' property with $ref: '#/definitions/organization'
    Falls back to target name if not found."""
    properties = get_detail_properties(parent, schema, detail_key)
    if not properties:
        return target
    for prop_name, prop in properties.items():
        ref = prop.get('$ref', '')
        if ref and ref.split('/')[-1] == target:
            return prop_name
    return target


def filter_fields(properties: dict, fields: list[str] | None = None) -> dict:
    """If fields whitelist is given, keep only those + id/timestamps. Otherwise return all."""
    if not fields:
        return properties
    allowed = set(fields) | {'id', 'created_at', 'updated_at', 'creator_id'}
    return {k: v for k, v in properties.items() if k in allowed}


def is_optional_fk_to_parent(child_def: dict, parent_model: str) -> bool:
    """Return True if the child's structural FK to parent_model is nullable.

    Uses get_parent_fk_props to find the actual parent FK column (convention-first),
    so a secondary x-relationship FK pointing to the same entity is not confused
    with the structural parent link.
    """
    fk_props = get_parent_fk_props(child_def, parent_model)
    props = child_def.get('properties', {})
    for fk_prop in fk_props:
        prop_def = props.get(fk_prop)
        if prop_def is not None:
            t = prop_def.get('type')
            return isinstance(t, list) and 'null' in t
    return False  # FK not found or not nullable → treat as mandatory


def get_parent_fk_props(child_def: dict, parent_model: str) -> set[str]:
    """Find the FK property (or properties) in child_def that represent the structural
    parent-to-child link — i.e. the column the parent uses to own/embed this child.

    Priority:
    1. The conventional '{parent_model}_id' field, if it exists on the child.
       This is the Prisma-style implicit FK and is often NOT annotated with
       x-relationship (which is reserved for additional relationship dropdowns).
    2. Fallback: scan x-relationship annotations for target == parent_model.
       Used when the child genuinely uses a non-conventional FK name.
    3. Last resort: return {'{parent_model}_id'} as the assumed convention even if
       the field was not found (preserves old behaviour for schema edge cases).

    NOTE: do NOT return x-relationship FKs when the conventional field already
    exists — a field like 'reference_id' may point to the same parent entity for
    a different purpose and must not be treated as the structural parent FK.
    """
    props = child_def.get('properties', {})
    convention = f'{parent_model}_id'
    if convention in props:
        return {convention}
    # Conventional field absent — scan for an annotated FK to this parent
    found = {
        prop_name
        for prop_name, prop in props.items()
        if (prop.get('x-relationship') or {}).get('target') == parent_model
    }
    return found or {convention}


def resolve_parent_fk_props(child_entry: dict, child_def: dict, parent_model: str) -> set[str]:
    """Structural parent FK column(s) of an embedded child.

    DataGrid children use the column(s) the parent's Prisma relation names
    (`parent_fk`, recorded by build_user_schema.py as `x-parent-fk`), so an
    unrelated second FK to the same model is never taken for the structural
    link. `list` children and children without a recorded `parent_fk` keep the
    `get_parent_fk_props` convention/annotation lookup unchanged.
    """
    declared = child_entry.get('parent_fk')
    if declared and child_entry.get('output_type') not in ('list', 'comments'):
        return set(declared)
    return get_parent_fk_props(child_def, parent_model)


def get_one_to_one_rels(parent_def: dict, schema: dict) -> list[dict]:
    """Returns outbound one-to-one FK relationship metadata (FK is on this model).

    Recognises two relation types and tags each entry accordingly:
      - 'one-to-one'        → selector OTO (target has own pages, picker UI)
      - 'one-to-one_bridge' → bridge OTO (target auto-created alongside parent,
                              e.g. approvable/commentable; no picker)

    Each entry: {prop_name, relation_name, target, label_field, relation_type,
                 is_selector, nullable, children}.
    'children' = array children of the target's _detail (for nested includes
    and display) — only populated for bridge OTO.
    'is_selector' = True for 'one-to-one', False for 'one-to-one_bridge';
    kept as a convenience so existing callers don't need to switch on the type
    string everywhere.
    'nullable' = True when the FK field itself is nullable."""
    props = parent_def.get('properties', {})
    result = []
    for prop_name, prop in props.items():
        rel = prop.get('x-relationship')
        if not rel or not rel.get('target'):
            continue
        relation_type = rel.get('type')
        if relation_type not in ('one-to-one', 'one-to-one_bridge'):
            continue
        target = rel['target']
        relation_name = prop_name[:-3] if prop_name.endswith('_id') else prop_name
        label_field = rel.get('labelField', 'name')

        is_selector = relation_type == 'one-to-one'

        # Determine if FK is nullable
        prop_type = prop.get('type')
        nullable = isinstance(prop_type, list) and 'null' in prop_type

        # Collect array children from the target's _detail definition (only for bridge OTO).
        # Selector OTO has no nested children rendered through this list — its target has its
        # own pages and uses regular m2o/list rendering.
        children = []
        if not is_selector:
            target_detail = schema['definitions'].get(target, {})
            target_detail_props = {}
            if 'properties' in target_detail:
                target_detail_props = target_detail['properties']
            else:
                for item in target_detail.get('allOf', []):
                    if 'properties' in item:
                        target_detail_props = item['properties']
                        break
            for cp_name, cp in target_detail_props.items():
                if cp.get('type') == 'array' and (cp.get('items') or {}).get('$ref'):
                    child_name = cp['items']['$ref'].split('/')[-1]
                    child_def = schema['definitions'].get(child_name, {})
                    child_rels = get_parent_relationships(child_def)
                    children.append({
                        'property_name': cp_name,
                        'child_name': child_name,
                        'child_rels': child_rels,
                        'child_def': child_def,
                    })

        result.append({
            'prop_name': prop_name,
            'relation_name': relation_name,
            'target': target,
            'label_field': label_field,
            'label_field_is_date': _label_field_is_date(label_field, target, schema),
            'relation_type': relation_type,
            'is_selector': is_selector,
            'nullable': nullable,
            'children': children,
        })
    return result


def get_internal_bridge_fk_prop_names(parent_def: dict, schema: dict) -> set[str]:
    """Returns FK property names on parent_def that point at an internal bridge
    model (e.g. approvable, commentable, attachable, inventory_transactionable)
    — server-managed plumbing with no client-visible generation surface, never
    a real user-facing relation despite existing as a physical FK column.

    Two shapes exist in this schema, and neither is visible to
    get_parent_relationships() / get_one_to_one_rels() on its own — both
    require x-relationship with a recognised type, which is exactly what
    these FKs lack or use differently (cmd_420):
      (a) x-relationship.type == 'one-to-one_bridge' (e.g. approvable_id) —
          excluded from get_parent_relationships() by relation type; only
          get_one_to_one_rels() sees it, and only under its own prop_name key.
      (b) no x-relationship at all (e.g. inventory_transactionable_id,
          "bridge created at approval time by ledger_move_stub") — invisible
          to every relationship-aware helper.

    Detection is by structural signal, not by field name: a `<x>_id` property
    targets an internal bridge only when `<x>` (and every `<x>_*` schema
    variant, e.g. `<x>_detail`) carries zero true x-generate flags — i.e. the
    target has no list/view/new/edit/delete/api surface anywhere. This is what
    separates a true internal bridge from an ordinary FK that merely omits
    x-relationship for unrelated reasons (e.g. field.db_table_id, where
    db_table is a fully exposed, independently generated entity).

    Callers that build an FK-exclusion set (CSV export allowlist, form field
    filtering, etc.) should union this into whatever get_parent_relationships()
    already gives them.
    """
    props = parent_def.get('properties', {})
    defs = schema.get('definitions', {})

    def _is_internal_bridge_entity(name: str) -> bool:
        variants = [name] + [n for n in defs if n.startswith(f'{name}_')]
        for v in variants:
            gen = (defs.get(v, {}) or {}).get('x-generate') or {}
            if any(gen.get(k) for k in ('list', 'view', 'new', 'edit', 'delete', 'api')):
                return False
        return True

    result = set()
    for prop_name, prop in props.items():
        if not isinstance(prop, dict) or not prop_name.endswith('_id'):
            continue
        rel = prop.get('x-relationship')
        if rel:
            if rel.get('type') != 'one-to-one_bridge':
                continue
            target = rel.get('target')
        else:
            target = prop_name[:-3]
        if not target or target not in defs:
            continue
        if _is_internal_bridge_entity(target):
            result.add(prop_name)
    return result


def _get_first_label_field(target: str, schema: dict) -> str:
    """Returns the first non-id/non-timestamp/non-fk simple field of target entity."""
    _SKIP = {'id', 'created_at', 'updated_at', 'creator_id', 'updater_id'}
    props = _get_entity_base_props(target, schema)
    for field_name, prop in props.items():
        if field_name in _SKIP or field_name.endswith('_id'):
            continue
        prop_type = prop.get('type')
        if isinstance(prop_type, list):
            prop_type = next((t for t in prop_type if t != 'null'), None)
        if prop_type in ('string', 'integer', 'number', 'boolean'):
            return field_name
    return 'id'


def _extract_flatten_fields(target_props: dict, parent_model: str) -> list[dict]:
    """Extract field info for flatten accordion display.

    Excludes system fields and back-references to the parent. Arrays of
    `$ref` items are surfaced with `is_array: True` so the renderer can
    show them as a read-only list inline in the accordion (e.g., a
    `pre_check_detail.symptoms` array shown inside the `pre_check` section
    of `checkup`'s form).
    """
    fields = []
    for field_name, prop in target_props.items():
        if field_name in _SYSTEM_FIELDS:
            continue
        prop_type = prop.get('type')

        # Array of $ref → render as a read-only list of item labels.
        if prop_type == 'array':
            items = prop.get('items', {}) if isinstance(prop.get('items'), dict) else {}
            ref = items.get('$ref', '')
            if not ref:
                continue
            item_target = ref.split('/')[-1]
            fields.append({
                'name': field_name,
                'prop_type': 'array',
                'is_array': True,
                'item_target': item_target,
                'is_fk': False,
                'format': None,
                'nullable': True,
                'enum': None,
            })
            continue

        # Plain $ref to another entity (no `type`, no `x-relationship`).
        # In a *_detail extension, these typically point back at the parent
        # (e.g., pre_check_detail.checkup → "#/definitions/checkup") and
        # are self-evident in the parent's form. Skip them.
        if '$ref' in prop and not prop_type:
            ref_target = prop['$ref'].split('/')[-1]
            if ref_target == parent_model or ref_target == f'__{parent_model}':
                continue
            # Forward-reference to a different entity inside a detail
            # extension — out of scope for inline accordion rendering today.
            continue

        rel = prop.get('x-relationship')
        if rel:
            rel_target = rel.get('target', '')
            if rel_target == parent_model:
                continue  # back-reference to parent — skip
            if rel.get('type') in ('many-to-one', 'one-to-one'):
                nullable = isinstance(prop_type, list) and 'null' in prop_type
                fields.append({
                    'name': field_name,
                    'prop_type': 'string',
                    'format': None,
                    'nullable': nullable,
                    'enum': None,
                    'is_fk': True,
                    'fk_target': rel_target,
                    'fk_label_field': rel.get('labelField', 'name'),
                    'relation_name': field_name.removesuffix('_id'),
                })
                continue
        # Regular field
        nullable = False
        if isinstance(prop_type, list):
            nullable = 'null' in prop_type
            prop_type = next((t for t in prop_type if t != 'null'), 'string')
        fields.append({
            'name': field_name,
            'prop_type': prop_type or 'string',
            'format': prop.get('format'),
            'nullable': nullable,
            'enum': prop.get('enum') if isinstance(prop.get('enum'), list) else None,
            'is_fk': False,
            # Numeric bounds — needed downstream by cypress_create_value so the
            # generated test value respects the schema cap (e.g. lifestyle's
            # quolity_of_sleep has max: 10; emitting '100' would be clipped by
            # the BaseNumberField on input and break the post-save assertion).
            'minimum': prop.get('minimum'),
            'maximum': prop.get('maximum'),
        })
    return fields


def _merge_allof_properties(defn: dict, schema: dict) -> dict:
    """Recursively merge a definition's own properties with every allOf
    ancestor's properties (base first, so extensions shadow same-name base
    fields). Walks $ref chains of any depth — e.g. `setting` -> `user`
    (view, no properties of its own) -> `__user` (raw) is two hops, not
    the one hop every raw/view pair normally is."""
    if 'properties' in defn:
        return defn['properties']

    merged: dict = {}
    for item in defn.get('allOf', []):
        if '$ref' in item:
            ref_def = schema['definitions'].get(item['$ref'].split('/')[-1], {})
            merged = {**merged, **_merge_allof_properties(ref_def, schema)}
        elif 'properties' in item:
            merged = {**merged, **item['properties']}
    return merged


def _get_flatten_target_props(target: str, schema: dict) -> dict:
    """Return displayable properties for a flatten target.

    Plain entity (`pre_check`): returns `properties`.
    View entity (`pre_check` = allOf[raw $ref, {properties}]):
        returns the *merge* of the raw entity's properties and the view's
        own extension properties (recursively, through any indirection —
        see `_merge_allof_properties`) so flatten rendering sees both the
        inherited fields (e.g., `ams_score` from the raw entity) and the
        extension's added ones (e.g., `symptoms` array, `checkup` back-ref).

    Order in the merge: base first, then extension overrides — extension
    properties shadow same-name base properties, mirroring JSON Schema
    semantics for allOf merging.

    Compare with `_get_entity_base_props`, which only returns the raw
    ancestor's own properties (walks to the end of the chain, no merge).
    That helper has callers that *deliberately* want just the base — keep
    it; flatten uses this one.
    """
    defn = schema['definitions'].get(target, {})
    return _merge_allof_properties(defn, schema)


def get_entity_properties(entity: str, schema: dict) -> dict:
    """Public merged-properties lookup for any entity key (raw `__x` or view `x`).

    Thin wrapper around `_get_flatten_target_props` — cross-file callers (e.g.
    validate.py) that need "does entity E have field F" for a bare model name
    should use this rather than a direct `defs[E].get('properties', {})`,
    since a view entity (`role`) carries no properties of its own; its fields
    live on the raw entity (`__role`) referenced via allOf[0].$ref.
    """
    return _get_flatten_target_props(entity, schema)


def _merge_allof_required(defn: dict, schema: dict) -> set:
    """Recursive counterpart to `_merge_allof_properties` for the 'required' list —
    JSON Schema allOf semantics union every branch's required fields."""
    merged = set(defn.get('required') or [])
    for item in defn.get('allOf', []):
        if '$ref' in item:
            ref_def = schema['definitions'].get(item['$ref'].split('/')[-1], {})
            merged |= _merge_allof_required(ref_def, schema)
        else:
            merged |= set(item.get('required') or [])
    return merged


def get_entity_required(entity: str, schema: dict) -> set:
    """Public merged-required lookup for any entity key (raw `__x` or view `x`).
    See `get_entity_properties` — same raw/view resolution problem, for 'required'."""
    defn = schema['definitions'].get(entity, {})
    return _merge_allof_required(defn, schema)


def get_flatten_rels(parent: str, parent_def: dict, schema: dict) -> list[dict]:
    """Returns $ref properties from the _detail definition with x-outputType: flatten.

    These are rendered as collapsible accordion sections showing the target entity's fields
    inline in the detail view (read-only). Fields that back-reference the parent are excluded.
    Each entry: {prop_name, relation_name, target, is_m2o, fields}
    """
    detail_props = get_detail_properties(parent, schema)
    if not detail_props:
        return []

    base_props = parent_def.get('properties', {})
    result = []
    for prop_name, prop in detail_props.items():
        if prop.get('x-outputType') != 'flatten':
            continue
        ref = prop.get('$ref', '')
        if not ref or prop.get('type') == 'array':
            continue
        target = ref.split('/')[-1]
        relation_name = prop.get('x-relationName') or prop_name
        is_m2o = f'{prop_name}_id' in base_props
        # Use the merged (base + detail) properties so a `_detail` target
        # surfaces both inherited scalar fields (ams_score) and the
        # extension's additions (symptoms array).
        target_props = _get_flatten_target_props(target, schema)
        fields = _extract_flatten_fields(target_props, parent)
        result.append({
            'prop_name': prop_name,
            'relation_name': relation_name,
            'target': target,
            'is_m2o': is_m2o,
            'fields': fields,
        })
    return result


def get_detail_ref_rels(parent: str, parent_def: dict, schema: dict) -> list[dict]:
    """Returns reverse one-to-one relation metadata from a _detail definition.

    These are plain $ref properties in the {parent}_detail extension that have NO
    corresponding FK field in the base model (the FK lives in the target, pointing back).
    Properties with x-outputType: flatten are excluded (handled by get_flatten_rels).
    Each entry: {prop_name, target, label_field}
    """
    detail_props = get_detail_properties(parent, schema)
    if not detail_props:
        return []

    base_props = parent_def.get('properties', {})
    # Many-to-one relation names (derived from FK prop_name by stripping _id)
    m2o_relation_names = {
        r['prop_name'].removesuffix('_id')
        for r in get_parent_relationships(parent_def, schema)
    }
    # Outbound OTO FK prop names (FK is in this model)
    oto_fk_names = {r['prop_name'] for r in get_one_to_one_rels(parent_def, schema)}

    result = []
    for prop_name, prop in detail_props.items():
        ref = prop.get('$ref', '')
        if not ref or prop.get('type') == 'array':
            continue
        # flatten properties are handled separately by get_flatten_rels
        if prop.get('x-outputType') == 'flatten':
            continue
        target = ref.split('/')[-1]
        # Skip if base model has a corresponding FK for this relation
        if f'{prop_name}_id' in base_props:
            continue
        # Skip if already handled as a many-to-one (relation name matches)
        if prop_name in m2o_relation_names:
            continue
        # Skip if the corresponding FK is an outbound OTO
        if f'{prop_name}_id' in oto_fk_names:
            continue
        label_field = prop.get('x-labelField') or _get_first_label_field(target, schema)
        # x-relationName lets the YAML override the Prisma relation name when it differs
        # from the property name (e.g. checkup.judgement vs detail property checkup_judgment)
        relation_name = prop.get('x-relationName') or prop_name
        result.append({
            'prop_name': prop_name,
            'relation_name': relation_name,
            'target': target,
            'label_field': label_field,
            'label_field_is_date': _label_field_is_date(label_field, target, schema),
        })
    return result


def get_parent_relationships(parent_def: dict, schema: dict | None = None) -> list[dict]:
    """Returns selectable FK relationship metadata from a schema definition.
    Each entry: {prop_name, target, label_field, label_field_is_date, required}"""
    props = parent_def.get('properties', {})
    required = set(parent_def.get('required') or [])
    result = []
    for prop_name, prop in props.items():
        rel = prop.get('x-relationship')
        if not rel or rel.get('type') not in ('many-to-one', 'one-to-one') or not rel.get('target'):
            continue
        if prop_name == 'creator_id':
            continue
        target = rel['target']
        lf = rel.get('labelField', 'name')
        result.append({
            'prop_name': prop_name,
            'target': target,
            'label_field': lf,
            'label_field_is_date': _label_field_is_date(lf, target, schema) if schema else False,
            'required': prop_name in required,
            # DP-5 (cmd_377/379): scalar field names from *this* entity's own
            # form state to forward as `formValues` into the target's
            # search{Target}Options() autocomplete filter hook. Empty when the
            # FK field carries no 'x-autocomplete-context' annotation — the
            # unchanged (Phase-1) default.
            'autocomplete_context_fields': list(prop.get('x-autocomplete-context') or []),
            # x-create-inline: the field's autocomplete also offers "Create new",
            # which opens the target's own generated form in a dialog.
            'create_inline': prop.get('x-create-inline') is True,
        })
    return result


def fk_reference_shapes(model: str, schema: dict) -> dict[str, str]:
    """Shape of every foreign-key property of `model` that refers to an
    organization-scoped entity: ``{prop_name: '<one_to_one|many_to_one>_<required|optional>'}``.

    These are the references the write-time reachability check applies to
    (a target without an `organization_id` column, `organization` and `user`
    are not scoped by organization). The security matrix uses the shape to
    declare which kinds of reference an entity holds.
    """
    defs = schema.get('definitions') or {}
    base = defs.get(f'__{model}') or defs.get(model) or {}
    required = set(base.get('required') or [])
    shapes = {}
    for prop_name, prop in (base.get('properties') or {}).items():
        rel = (prop or {}).get('x-relationship') or {}
        kind, target = rel.get('type'), rel.get('target')
        if kind not in ('many-to-one', 'one-to-one') or not target or prop_name == 'creator_id':
            continue
        if target in ('organization', 'user'):
            continue
        target_def = defs.get(f'__{target}') or defs.get(target) or {}
        if 'organization_id' not in (target_def.get('properties') or {}):
            continue
        shapes[prop_name] = f"{kind.replace('-', '_')}_{'required' if prop_name in required else 'optional'}"
    return shapes


def get_inline_create_fields(schema: dict) -> list[dict]:
    """Every field that declares `x-create-inline: true`.

    Each entry: {entity, prop_name, target, rel_type}. `target` and `rel_type`
    come from the field's own `x-relationship` and are empty when it has none
    (validate.py rejects that shape). Entities are visited by their view key
    (`x`), never by the raw `__x` twin, so a field is reported once.
    """
    found = []
    for key in (schema.get('definitions') or {}):
        if key.startswith('__'):
            continue
        for prop_name, prop in get_entity_properties(key, schema).items():
            if not isinstance(prop, dict) or prop.get('x-create-inline') is not True:
                continue
            rel = prop.get('x-relationship') or {}
            found.append({
                'entity': key,
                'prop_name': prop_name,
                'target': rel.get('target', ''),
                'rel_type': rel.get('type', ''),
            })
    return found


def get_inline_create_targets(schema: dict) -> set[str]:
    """Entities some many-to-one field offers to create in place (the entities
    that need the dialog component and the return-id mode of their save action)."""
    return {
        f['target'] for f in get_inline_create_fields(schema)
        if f['target'] and f['rel_type'] == 'many-to-one'
    }


def get_direct_attachment_fk_props(parent_def: dict) -> list[dict]:
    """Returns direct-attachment FK metadata: fields declaring
    `x-relationship: { target: attachment, type: direct }` (cmd_788/subtask_780a).

    Deliberately separate from get_parent_relationships() (which only matches
    `type in ('many-to-one', 'one-to-one')`): a direct-attachment FK is NOT a
    selectable relation — its target (`attachment`) has no list/view/new/edit
    pages of its own, and the field is rendered as a file-upload widget
    (SingleAttachmentUpload), never an EntityAutocomplete. Keeping it off
    get_parent_relationships' return value means it stays out of every
    autocomplete-specific code path (search{Target}Options, CSV export/import
    FK-label flattening, dashboard chart groupable fields) for free — none of
    those switch on x-relationship.type == 'direct', so an unrecognized type
    silently falls through and the field is excluded, matching how those
    subsystems already treat `attachment` as a non-selectable internal model.

    Each entry: {prop_name, relation_name, required}. `relation_name` is
    `prop_name` with a trailing `_id` stripped (e.g. `profile_picture_id` ->
    `profile_picture`), matching the Prisma relation-field naming convention
    used elsewhere in this generator (get_parent_relationships' callers strip
    `_id` the same way).
    """
    props = parent_def.get('properties', {})
    required = set(parent_def.get('required') or [])
    result = []
    for prop_name, prop in props.items():
        rel = prop.get('x-relationship')
        if not rel or rel.get('type') != 'direct' or rel.get('target') != 'attachment':
            continue
        relation_name = prop_name.removesuffix('_id') if prop_name.endswith('_id') else prop_name
        result.append({
            'prop_name': prop_name,
            'relation_name': relation_name,
            'required': prop_name in required,
        })
    return result


def schema_has_direct_attachment_fk(schema: dict) -> bool:
    """True if any entity in the schema declares a direct-attachment FK
    (`x-relationship: {target: attachment, type: direct}`, cmd_788).

    Walks the raw (`__`-prefixed) entities directly -- same scope as
    get_direct_attachment_fk_props()'s per-entity callers -- since FK
    properties always live on the raw entity, never the bare view. Shared by
    generate.py (whether to emit lib/attachment/direct_actions.ts at all,
    subtask_788b) and validate.py (whether to require the
    attachment.attachable_id Prisma-alignment prerequisite) so the two never
    drift onto different triggers.
    """
    return any(
        get_direct_attachment_fk_props(defn)
        for name, defn in (schema.get('definitions') or {}).items()
        if name.startswith('__') and isinstance(defn, dict)
    )


def find_fk_derivation_path(parent: str, parent_def: dict, target_q: str, schema: dict) -> dict | None:
    """Walk the parent's m2o/o2o FKs to find a way to derive a value of target_q's id.

    Used by the service generator when a flatten OTO target carries an external
    required FK (e.g. lifestyle has required `patient_id` while it lives flatten-
    inside `checkup`). The form does not ask the user for that FK — instead the
    service must derive it from data the parent already has.

    Walk depth = 2 (direct + one hop):
      * direct  : parent has its own m2o/o2o FK pointing to `target_q`.
      * one_hop : parent has FK to entity X, and X has a m2o/o2o FK to `target_q`.

    Returns dict {kind, parent_fk, parent_fk_var, intermediate, intermediate_fk}
    or None if no path exists. The caller emits the appropriate Prisma query
    against the resolved path.
    """
    parent_rels = get_parent_relationships(parent_def, schema)

    # Direct path — parent itself has an FK to target_q.
    for rel in parent_rels:
        if rel['target'] == target_q:
            return {
                'kind': 'direct',
                'parent_fk': rel['prop_name'],
                'intermediate': None,
                'intermediate_fk': None,
            }

    # One-hop path — parent → X → target_q. rel['target'] is the bare/view
    # name; its m2o/o2o FK annotations live on the raw entity.
    for rel in parent_rels:
        x_def = (
            schema['definitions'].get(f"__{rel['target']}", {})
            or schema['definitions'].get(rel['target'], {})
        )
        if not x_def:
            continue
        for x_rel in get_parent_relationships(x_def, schema):
            if x_rel['target'] == target_q:
                return {
                    'kind': 'one_hop',
                    'parent_fk': rel['prop_name'],
                    'intermediate': rel['target'],
                    'intermediate_fk': x_rel['prop_name'],
                }

    return None
