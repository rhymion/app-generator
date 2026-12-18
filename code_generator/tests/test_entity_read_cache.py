"""
Tests for `x-cache`, the opt-in per-entity list read cache (Issue #1500).

Verifies:
  - read_cache_errors: shape, bounds, unknown keys, and the explicit decision required for x-pii
    and write-only fields (allow_sensitive_fields).
  - validate_schema reports an invalid declaration.
  - build_context reads x-cache from the view entry only (a sibling view of the same raw model
    is not cached), and the converters keep it on the view.
  - getters_internal.ts.jinja2: an entity without x-cache renders exactly as before; with it,
    get<Entity>Page() reads through readThroughEntityCache() with the whole query as the key,
    after the access scope is built and before the row mapping.
  - relation_map: model -> relation field -> target model from schema.prisma.
"""
import json
from pathlib import Path

import pytest
from jinja2 import Environment, FileSystemLoader

from build_context import build_context
from build_user_schema import _VIEW_LEVEL_CONFIG_KEYS as BUILD_VIEW_KEYS
from convert_to_user_schema import _VIEW_LEVEL_CONFIG_KEYS as CONVERT_VIEW_KEYS
from entity_read_cache import (
    DEFAULT_MAX_ENTRIES,
    read_cache_context,
    read_cache_errors,
    relation_map,
    sensitive_field_names,
)
from helpers.naming import to_camel_case, to_pascal_case
from schema_deriver import parse_prisma_schema
from validate import SchemaValidationError, validate_schema

ID = {"type": "string", "pattern": "^c[a-z0-9]{24,}$"}
GENERATE = {"list": True, "view": True, "new": True, "edit": True, "delete": True, "api": True, "test": False, "fields": None}


def _schema(view_cache=None, sibling: bool = False, raw_props: dict | None = None) -> dict:
    props = raw_props or {"id": ID, "name": {"type": "string"}, "organization_id": ID}
    view: dict = {"x-generate": GENERATE, "allOf": [{"$ref": "#/definitions/__item"}]}
    if view_cache is not None:
        view["x-cache"] = view_cache
    defs = {"__item": {"type": "object", "required": ["id", "name"], "properties": props}, "item": view}
    if sibling:
        defs["item_open"] = {"x-generate": GENERATE, "allOf": [{"$ref": "#/definitions/__item"}]}
    return {"definitions": defs}


def _entity(definition_key: str = "item") -> dict:
    return {"parent": definition_key, "model": "item", "definition_key": definition_key, "children": [], "generate_config": GENERATE}


def _render(template_name: str, ctx: dict) -> str:
    env = Environment(
        loader=FileSystemLoader(Path(__file__).parent.parent / "templates"),
        trim_blocks=True,
        lstrip_blocks=True,
        keep_trailing_newline=True,
    )
    env.filters["pascal_case"] = to_pascal_case
    env.filters["camel_case"] = to_camel_case
    env.filters["tojson"] = json.dumps
    return env.get_template(template_name).render(**ctx)


class TestReadCacheErrors:
    PLAIN = {"name": {"type": "string"}}

    def test_minimal_declaration_is_valid(self):
        assert read_cache_errors("item", {"ttl_seconds": 60}, self.PLAIN) == []
        assert read_cache_errors("item", {"ttl_seconds": 1, "max_entries": 1}, self.PLAIN) == []

    @pytest.mark.parametrize("declared", [True, 60, "60s", None, []])
    def test_not_a_mapping(self, declared):
        assert any("must be a mapping" in e for e in read_cache_errors("item", declared, self.PLAIN))

    @pytest.mark.parametrize("ttl", [None, 0, -1, 3601, 1.5, True, "60"])
    def test_ttl_out_of_range_or_wrong_type(self, ttl):
        declared = {} if ttl is None else {"ttl_seconds": ttl}
        assert any("ttl_seconds" in e for e in read_cache_errors("item", declared, self.PLAIN))

    @pytest.mark.parametrize("size", [0, 100_001, "500", False])
    def test_max_entries_out_of_range_or_wrong_type(self, size):
        errors = read_cache_errors("item", {"ttl_seconds": 60, "max_entries": size}, self.PLAIN)
        assert any("max_entries" in e for e in errors)

    def test_unknown_key(self):
        errors = read_cache_errors("item", {"ttl_seconds": 60, "ttl": 5}, self.PLAIN)
        assert any("unknown key(s) ['ttl']" in e for e in errors)

    def test_pii_field_needs_explicit_decision(self):
        props = {"email": {"type": "string", "x-pii": "direct"}}
        assert any("allow_sensitive_fields: true" in e for e in read_cache_errors("item", {"ttl_seconds": 60}, props))
        assert read_cache_errors("item", {"ttl_seconds": 60, "allow_sensitive_fields": True}, props) == []

    def test_pii_none_is_not_sensitive(self):
        props = {"note": {"type": "string", "x-pii": "none"}}
        assert sensitive_field_names(props) == []
        assert read_cache_errors("item", {"ttl_seconds": 60}, props) == []

    def test_write_only_field_needs_explicit_decision(self):
        # Write-only = a string field drawn only on the form (x-custom-component target upsert, no view).
        props = {"password": {"type": "string", "x-custom-component": {"target": ["upsert"]}}}
        assert sensitive_field_names(props) == ["password"]
        assert any("allow_sensitive_fields: true" in e for e in read_cache_errors("item", {"ttl_seconds": 60}, props))
        assert read_cache_errors("item", {"ttl_seconds": 60, "allow_sensitive_fields": True}, props) == []

    def test_allow_sensitive_fields_without_sensitive_fields_is_rejected(self):
        errors = read_cache_errors("item", {"ttl_seconds": 60, "allow_sensitive_fields": True}, self.PLAIN)
        assert any("remove it" in e for e in errors)

    def test_context_defaults(self):
        assert read_cache_context(None) is None
        assert read_cache_context({"ttl_seconds": 30}) == {"ttl_ms": 30_000, "max_entries": DEFAULT_MAX_ENTRIES}
        assert read_cache_context({"ttl_seconds": 2, "max_entries": 7}) == {"ttl_ms": 2_000, "max_entries": 7}


class TestValidateSchema:
    def test_invalid_declaration_fails_validation(self):
        with pytest.raises(SchemaValidationError, match="x-cache.ttl_seconds"):
            validate_schema(_schema(view_cache={"ttl_seconds": 0}))

    def test_pii_without_decision_fails_validation(self):
        props = {"id": ID, "name": {"type": "string"}, "email": {"type": "string", "x-pii": "direct"}}
        with pytest.raises(SchemaValidationError, match="allow_sensitive_fields"):
            validate_schema(_schema(view_cache={"ttl_seconds": 60}, raw_props=props))


class TestViewScope:
    def test_converters_keep_x_cache_on_the_view(self):
        assert "x-cache" in BUILD_VIEW_KEYS
        assert "x-cache" in CONVERT_VIEW_KEYS

    def test_context_read_from_the_view_only(self):
        schema = _schema(view_cache={"ttl_seconds": 60}, sibling=True)
        assert build_context(_entity("item"), schema)["read_cache"] == {"ttl_ms": 60_000, "max_entries": DEFAULT_MAX_ENTRIES}
        assert build_context(_entity("item_open"), schema)["read_cache"] is None

    def test_no_declaration_no_context(self):
        assert build_context(_entity(), _schema())["read_cache"] is None


class TestGettersTemplate:
    def test_without_x_cache_nothing_is_generated(self):
        rendered = _render("getters_internal.ts.jinja2", build_context(_entity(), _schema()))
        assert "readThroughEntityCache" not in rendered
        assert "entity_read_cache" not in rendered
        assert "const [rowsRaw, total] = await Promise.all([" in rendered

    def test_with_x_cache_the_list_query_reads_through_the_cache(self):
        rendered = _render("getters_internal.ts.jinja2", build_context(_entity(), _schema(view_cache={"ttl_seconds": 45, "max_entries": 9})))
        assert "import { readThroughEntityCache, type EntityReadCacheConfig } from '@/lib/_entity_read_cache';" in rendered
        assert "import { ENTITY_READ_CACHE_RELATIONS } from '@/lib/entity_read_cache_relations';" in rendered
        assert "const READ_CACHE: EntityReadCacheConfig = { name: 'item', model: 'item', ttlMs: 45000, maxEntries: 9 };" in rendered
        page = rendered[rendered.index("export async function getItemPage("):]
        page = page[: page.index("\n}\n")]
        call = page.index("await readThroughEntityCache(")
        # The access scope (organization / Creator / Assignee) is part of `where`, built before the call,
        # and the whole query is the key.
        assert page.index("const accessAnd = await buildItemAccessWhere(") < call
        assert "{ where, orderBy, skip, take" in page[call:]
        # The database query runs only inside the loader.
        assert page.count("prisma.item.findMany(") == 1
        assert page.index("prisma.item.findMany(") > call
        assert "return [rowsRaw, total] as const;" in page
        # Rows are mapped on every request, after the cache.
        assert page.index("const rows = rowsRaw.map(") > call


class TestRelationMap:
    def test_maps_both_sides_of_each_relation(self, tmp_path):
        prisma = tmp_path / "schema.prisma"
        prisma.write_text(
            "model organization {\n  id String @id\n  users user[]\n  items item[]\n}\n"
            "model user {\n  id String @id\n  organizations organization[]\n}\n"
            "model item {\n  id String @id\n  organization_id String\n"
            "  organization organization @relation(fields: [organization_id], references: [id])\n  name String\n}\n",
            encoding="utf-8",
        )
        assert relation_map(parse_prisma_schema(prisma)) == {
            "item": {"organization": "organization"},
            "organization": {"items": "item", "users": "user"},
            "user": {"organizations": "organization"},
        }
