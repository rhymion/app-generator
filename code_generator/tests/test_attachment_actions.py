"""
Regression tests for the attachable-bridge actions generator.

Three surfaces are covered:

  1. `build_attachable_owners` — discovery of base entities that declare
     an `attachable_id` field with x-relationship.target: attachable.

  2. The rendered `lib/attachment/bridge_actions.ts` — one select / revalidate
     branch per owner. Drives the template through Jinja2 so format
     regressions (missing imports, malformed `creatorId` chain) fail here
     rather than at `demo:generate` time.

  3. cleanup deletes the file via the AUTO-GENERATED marker guard, for a
     hand-forked copy that predates the subtask_769d path rename (or any
     other stale leftover) — not because generate.py ever stops emitting
     it: the file is always written, at 0 owners too, because
     components/_standard/AttachmentSection.tsx imports from it
     unconditionally.
"""
import shutil
import subprocess
from pathlib import Path

from jinja2 import Environment, FileSystemLoader

from generators import build_attachable_owners
from cleanup import cleanup

REPO_ROOT = Path(__file__).resolve().parents[2]
TEMPLATES_DIR = REPO_ROOT / 'code_generator' / 'templates'


# ---------------------------------------------------------------------------
# Schema fixtures
# ---------------------------------------------------------------------------

def _attachable_owner(name: str) -> dict:
    return {
        'type': 'object',
        'required': ['id', 'attachable_id'],
        'properties': {
            'id': {'type': 'string', 'pattern': '^c[a-z0-9]{24,}$'},
            'attachable_id': {
                'type': 'string',
                'x-relationship': {
                    'type': 'one-to-one_bridge',
                    'target': 'attachable',
                    'labelField': 'id',
                },
            },
        },
    }


def _non_owner() -> dict:
    # Same FK column name, wrong relationship target — must not be picked up.
    return {
        'type': 'object',
        'properties': {
            'id': {'type': 'string'},
            'attachable_id': {
                'type': 'string',
                'x-relationship': {
                    'type': 'many-to-one',
                    'target': 'something_else',
                },
            },
        },
    }


def _schema(*owner_names: str, extras: dict | None = None) -> dict:
    # x-relationship (attachable_id) lives on the raw entity — '__'-prefixed.
    defs = {f'__{name}': _attachable_owner(name) for name in owner_names}
    if extras:
        defs.update(extras)
    return {'definitions': defs}


# ---------------------------------------------------------------------------
# build_attachable_owners
# ---------------------------------------------------------------------------

def test_build_attachable_owners_empty_schema():
    assert build_attachable_owners({'definitions': {}}) == []


def test_build_attachable_owners_picks_one_owner():
    schema = _schema('resource')
    assert build_attachable_owners(schema) == [{'name': 'resource', 'has_assignee': False, 'has_assignees': False}]


def test_build_attachable_owners_sorts_by_name():
    """Generator output is deterministic — owners come back alphabetised."""
    schema = _schema('resource', 'product')
    assert build_attachable_owners(schema) == [
        {'name': 'product', 'has_assignee': False, 'has_assignees': False},
        {'name': 'resource', 'has_assignee': False, 'has_assignees': False},
    ]


def test_build_attachable_owners_skips_view_definitions():
    """The bare view (`resource`) carries x-generate flags but never the FK
    itself — walking the raw ('__'-prefixed) entities is enough, and
    including the view too would double-count owners under the same name."""
    schema = _schema('resource', extras={
        'resource': _attachable_owner('resource'),
    })
    assert build_attachable_owners(schema) == [{'name': 'resource', 'has_assignee': False, 'has_assignees': False}]


def test_build_attachable_owners_ignores_wrong_target():
    """A field named `attachable_id` pointing at a different model is not
    an owner — only the actual bridge relationship counts."""
    schema = _schema(extras={'__misnamed': _non_owner()})
    assert build_attachable_owners(schema) == []


# ---------------------------------------------------------------------------
# Rendered template
# ---------------------------------------------------------------------------

def _render(owners: list[dict]) -> str:
    env = Environment(
        loader=FileSystemLoader(str(TEMPLATES_DIR)),
        trim_blocks=True, lstrip_blocks=True,
    )
    return env.get_template('attachment_actions.ts.jinja2').render(owners=owners)


def test_template_emits_select_branch_per_owner():
    out = _render([{'name': 'resource'}, {'name': 'product'}])
    assert 'resource: { select: { id: true, creator_id: true } }' in out
    assert 'product: { select: { id: true, creator_id: true } }' in out
    assert 'resource: { select: { id: true } }' in out
    assert 'product: { select: { id: true } }' in out


def test_template_emits_select_branch_includes_assignee_when_present():
    """cmd_413: an owner with its own assignee_id gets it added to the
    permission-check select so requireRecordPermission's Assignee item-level
    resolution has the field it needs."""
    out = _render([{'name': 'resource', 'has_assignee': True, 'has_assignees': False}])
    assert 'resource: { select: { id: true, creator_id: true, assignee_id: true } }' in out


def test_template_emits_owner_permission_check_per_owner():
    """cmd_419/Issue #750: editing an attachment defers to the owner's own
    permission (RBAC + Creator/Assignee item-level resolution) rather than
    a bespoke creatorId check — one branch per owner, falling through to a
    final error when none of the owner FKs resolved. Since #750, the
    item-level check reuses the per-owner RichPermissions already fetched
    by the coarse pre-check (resolveRecordPermissions), rather than a second
    requireRecordPermission(model, 'update', item) call."""
    out = _render([{'name': 'resource'}, {'name': 'product'}])
    assert "const resolved = await resolveRecordPermissions(basePermsByOwner['resource'], owner.resource, userId);" in out
    assert "const resolved = await resolveRecordPermissions(basePermsByOwner['product'], owner.product, userId);" in out
    assert "throw new Error('Attachable has no owner');" in out


def test_template_coarse_check_precedes_owner_row_fetch():
    """Issue #750: the coarse, item-independent permission gate (spanning
    every candidate owner model, since which one applies isn't known until
    the row is fetched) must run BEFORE the attachable/owner row fetch —
    otherwise a caller with zero possible update grant on any candidate
    owner model can still distinguish an existing-but-forbidden
    attachable_id from a non-existent one via which error is thrown."""
    out = _render([{'name': 'resource'}, {'name': 'product'}])
    coarse_fetch = "basePermsByOwner['resource'] = (await getModelPermissions('resource', userId)).permissions;"
    coarse_gate = "if (!Object.values(basePermsByOwner).some((p) => p.update)) {"
    owner_fetch = 'const owner = await prisma.attachable.findUnique({'
    assert coarse_fetch in out
    assert coarse_gate in out
    assert owner_fetch in out
    assert out.index(coarse_fetch) < out.index(coarse_gate)
    assert out.index(coarse_gate) < out.index(owner_fetch)
    # No second getModelPermissions()-backed call for either model -- the
    # item-level check reuses basePermsByOwner via resolveRecordPermissions().
    assert "getModelPermissions('resource', userId)" in out
    assert out.count("getModelPermissions('resource', userId)") == 1


def test_template_emits_revalidate_paths_per_owner():
    out = _render([{'name': 'resource'}])
    assert "revalidatePath(`/[locale]/resource/view/${row.resource.id}`, 'page')" in out
    assert "revalidatePath(`/[locale]/resource/edit/${row.resource.id}`, 'page')" in out


def test_template_with_no_owners_still_renders():
    """When the schema has no attachable owners the file shouldn't be emitted
    at all (see generate.py), but the template must still render to valid
    TypeScript so a future caller that does emit it can rely on the shape.
    With zero candidate owner models, the Issue #750 coarse pre-check block
    (which itself needs at least one owner to check any grant against) is
    skipped entirely — this dead-code branch renders exactly as it did
    before #750, falling straight to the final error."""
    out = _render([])
    # No owner branches to check against — falls straight to the error,
    # with no coarse-check block rendered (nothing to check).
    assert "if (!Object.values(basePermsByOwner).some((p) => p.update)) {" not in out
    assert "throw new Error('Attachable has no owner');" in out
    # No branches in the select clauses.
    assert ': { select: { id: true, creator_id: true } }' not in out


# ---------------------------------------------------------------------------
# cleanup — deletes lib/attachment/bridge_actions.ts and lib/dashboard/catalog.ts
# ---------------------------------------------------------------------------

def test_cleanup_deletes_generated_catalogs(tmp_path: Path):
    """The dashboard catalog is emitted by generate.py only when at least
    one contributing entity exists; the attachment bridge_actions.ts is
    always emitted (see module docstring). This test only exercises
    cleanup's marker-guarded deletion of a stale/leftover copy of either
    file — it does not assert anything about generate.py's write
    condition. With no manifest present cleanup falls back to the
    schema-driven sweep, which collects them via the AUTO-GENERATED marker
    guard, while a user-forked copy (marker stripped) would be
    preserved."""
    out = tmp_path
    (out / 'lib' / 'attachment').mkdir(parents=True)
    (out / 'lib' / 'dashboard').mkdir(parents=True)
    # Real generated catalogs carry this marker; the guard keys off it.
    marker = '// AUTO-GENERATED - DO NOT EDIT\n'
    (out / 'lib' / 'attachment' / 'bridge_actions.ts').write_text(marker + '// stale\n')
    (out / 'lib' / 'dashboard' / 'catalog.ts').write_text(marker + '// stale\n')

    # Minimal schema — one entity so cleanup() has something to iterate.
    schema_path = tmp_path / 'schema.yaml'
    schema_path.write_text(
        'definitions:\n'
        '  __thing:\n'
        '    type: object\n'
        '    properties:\n'
        '      id: {type: string}\n'
        '      name: {type: string}\n'
        '  thing:\n'
        '    x-generate: {list: true, view: true, new: true, edit: true,'
        ' delete: true, api: true, test: false}\n'
        '    allOf: [{$ref: "#/definitions/__thing"}]\n'
    )

    cleanup(str(schema_path), str(out))

    assert not (out / 'lib' / 'attachment' / 'bridge_actions.ts').exists()
    assert not (out / 'lib' / 'dashboard' / 'catalog.ts').exists()
    # And the now-empty parent dirs are pruned (rmdir attempts the parent;
    # leaves siblings alone — but here both dirs are empty after cleanup).
    assert not (out / 'lib' / 'attachment').exists()
    # `lib/dashboard/` would still hold the per-entity files if the dashboard
    # entity were in the schema. The minimal fixture above has only `thing`,
    # so lib/dashboard is empty and gets pruned too.
    assert not (out / 'lib' / 'dashboard').exists()


# ---------------------------------------------------------------------------
# setAttachmentsForBridge ownership (Issue #958)
# ---------------------------------------------------------------------------

BRIDGE_FIXTURE = REPO_ROOT / 'code_generator' / 'tests' / 'fixtures' / 'attachment_bridge_actions'
BRIDGE_STAGE = REPO_ROOT / '.generated-attachment-bridge-test'


def test_rendered_bridge_action_rejects_foreign_attachment_ids():
    """Runs the rendered action under vitest against an in-memory Prisma fake.

    Covers an attachment id of a same-organization record, of another
    organization, of the same record but another type, and an upload another
    user made (all rejected with nothing written), linking the caller's own
    upload, the replace/order semantics, and the permission check that
    precedes it. The test names live in bridge_actions.test.ts.
    """
    shutil.rmtree(BRIDGE_STAGE, ignore_errors=True)
    (BRIDGE_STAGE / 'lib').mkdir(parents=True)
    try:
        shutil.copy(REPO_ROOT / 'lib' / '_errors.ts', BRIDGE_STAGE / 'lib' / '_errors.ts')
        shutil.copytree(BRIDGE_FIXTURE / 'fake', BRIDGE_STAGE / 'fake')
        for name in ('bridge_actions.test.ts', 'vitest.config.mts'):
            shutil.copy(BRIDGE_FIXTURE / name, BRIDGE_STAGE / name)
        env = Environment(
            loader=FileSystemLoader(str(TEMPLATES_DIR)),
            trim_blocks=True, lstrip_blocks=True,
        )
        (BRIDGE_STAGE / 'bridge_actions.ts').write_text(
            env.get_template('attachment_actions.ts.jinja2').render(
                owners=[{'name': 'resource'}], type_ts='number',
            )
        )
        result = subprocess.run(
            ['npx', 'vitest', 'run', '--config', str(BRIDGE_STAGE / 'vitest.config.mts')],
            cwd=REPO_ROOT, capture_output=True, text=True,
        )
        assert result.returncode == 0, result.stdout + result.stderr
    finally:
        shutil.rmtree(BRIDGE_STAGE, ignore_errors=True)
