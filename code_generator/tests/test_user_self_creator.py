"""A generated add<User>() makes the new row its own creator.

`setting` is a view of the user's own `user` row, opened through the Creator role and
x-self-only, both of which compare creator_id with the signed-in user. A row created with
`creator_id: actorId` would lock its user out (docs/knowledge/self-only-entity.md).
The default schema has `user.x-generate.new: false`, so only these tests render this branch.
"""
from build_context import build_context
from generate import _make_env
from generators import service_context

_GEN = {
    "list": True, "view": True, "new": True, "edit": True,
    "delete": False, "api": True, "test": False,
}


def _render(name: str) -> str:
    schema = {"definitions": {name: {
        "type": "object",
        "x-generate": _GEN,
        "required": ["id", "name"],
        "properties": {"id": {"type": "string"}, "name": {"type": "string"}},
    }}}
    entity = {
        "parent": name, "model": name, "definition_key": name,
        "generate_config": _GEN, "children": [],
    }
    ctx = build_context(entity, schema)
    return _make_env().get_template("service.ts.jinja2").render(**{**ctx, **service_context(ctx, schema)})


def _create_data(out: str, model: str) -> str:
    return out.split(f"await tx.{model}.create({{", 1)[1].split("});", 1)[0]


def test_created_user_is_its_own_creator():
    out = _render("user")
    assert "import { createId } from '@paralleldrive/cuid2';" in out
    assert "const _userId = createId();" in out
    data = _create_data(out, "user")
    assert "id: _userId," in data
    assert "creator_id: _userId," in data
    assert "creator_id: actorId" not in data
    # Who did it is still recorded.
    assert "updater_id: actorId," in data


def test_update_of_a_user_never_writes_creator_id():
    update = _render("user").split("await tx.user.update({", 1)[1].split("});", 1)[0]
    assert "updater_id: actorId," in update
    assert "creator_id" not in update


def test_other_entities_keep_the_actor_as_creator():
    out = _render("thing")
    assert "createId" not in out
    data = _create_data(out, "thing")
    assert "creator_id: actorId," in data
    assert " id:" not in data
