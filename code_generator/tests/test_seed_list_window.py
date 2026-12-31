"""
Generated specs of an entity with many seed rows (Issue #1605).

`db:grantAllPermissions` writes one permission row per entity, so a schema with more than about 50 entities
fills the first page of the permission list and the rows a test adds land on a later one. The specs open the
page that holds those rows and count with `total`, so no number of entities breaks them.
"""
import re
from pathlib import Path

import pytest

from generate import _make_env, _render
from generators_test import (
    _LIST_DEFAULT_PAGE_SIZE, _LIST_MAX_PAGE_SIZE, _LIST_MAX_POPULATED, api_spec_context, seed_list_window, spec_context,
)

from test_e2e_context import _entity, _string_enum_primary_schema

REPO_ROOT = Path(__file__).resolve().parents[2]


def test_page_sizes_match_the_app():
    source = (REPO_ROOT / 'lib' / '_pagination.ts').read_text()
    assert f'DEFAULT_PAGE_SIZE = {_LIST_DEFAULT_PAGE_SIZE};' in source
    assert f'MAX_LIST_PAGE_SIZE = {_LIST_MAX_PAGE_SIZE};' in source
    assert 'MAX_PAGE_SIZE = 200;' in source  # the literal in test_api_spec.cy.ts.jinja2


def test_a_seed_that_fits_the_first_page_opens_the_plain_list():
    for seed_count in (0, 1, _LIST_DEFAULT_PAGE_SIZE - _LIST_MAX_POPULATED):
        assert seed_list_window(seed_count) == {'list_query': '', 'list_offset': 0}


@pytest.mark.parametrize('seed_count', range(_LIST_DEFAULT_PAGE_SIZE - _LIST_MAX_POPULATED + 1, 1200))
def test_the_page_holds_every_populated_row(seed_count):
    window = seed_list_window(seed_count)
    m = re.fullmatch(r'\?(?:page=(\d+)&)?pageSize=(\d+)', window['list_query'])
    page, size = int(m.group(1) or 0), int(m.group(2))
    assert size <= _LIST_MAX_PAGE_SIZE
    assert window['list_offset'] == page * size
    assert page * size < seed_count  # not an empty page before a test adds a row
    assert seed_count + _LIST_MAX_POPULATED <= (page + 1) * size


def _permission_specs(seed_count: int) -> tuple[str, str, str]:
    """The desktop, mobile and API specs of an entity named `permission` with `seed_count` seed rows."""
    schema = _string_enum_primary_schema()
    schema['definitions']['permission'] = schema['definitions']['task_item']
    entity = _entity('task_item')
    config = {**entity['generate_config'], 'api': True}
    args = ('permission', [], schema, 'task_item', 'task_item_detail', config, seed_count)
    env = _make_env()
    spec = spec_context(*args)
    assert spec['seed_count'] == seed_count
    return (
        _render(env, 'test_spec.cy.ts.jinja2', spec),
        _render(env, 'test_spec_mobile.cy.ts.jinja2', spec),
        _render(env, 'test_api_spec.cy.ts.jinja2', api_spec_context(*args)),
    )


def _example(rendered: str, number: str) -> str:
    m = re.search(rf"it\('{re.escape(number)} .*?\n    \}}\);", rendered, re.S)
    assert m, f'example {number} not found in rendered spec'
    return m.group(0)


@pytest.mark.parametrize('seed_count, query, on_page', [
    (60, '?pageSize=100', 60),
    (130, '?page=1&pageSize=100', 30),
    (250, '?page=2&pageSize=100', 50),
])
def test_specs_reach_the_new_rows_beyond_the_default_page(seed_count, query, on_page):
    desktop, mobile, api = _permission_specs(seed_count)

    for rendered in (desktop, mobile):
        # Every visit of the list names the page; the plain list shows the first 50 rows only.
        assert f"cy.visit('/en/permission{query}');" in rendered
        assert "cy.visit('/en/permission');" not in rendered

    # The desktop grid reports the total over all pages.
    assert f"getDataGridTotalRowCount().should('eq', {seed_count + 3});" in _example(desktop, '1.3')
    # The save opens the plain list, so the spec reopens the page before it looks for the row.
    created = _example(desktop, '2.1')
    assert created.index("clickButton('Save')") < created.rindex(f"cy.visit('/en/permission{query}');")

    # The cards are those of the opened page.
    assert f"should('have.length', {on_page});" in _example(mobile, '1.1')
    assert f"should('have.length', {on_page + 3});" in _example(mobile, '1.3')
    for number in ('4.1', '4.2'):
        body = _example(mobile, number)
        waited = body.index("cy.location('search').should('eq', '');")
        assert body.index('button[aria-label="Delete"]') < waited < body.rindex(f"cy.visit('/en/permission{query}');")
        assert f"should('have.length', {on_page + 1});" in body

    assert f'expect(res.body.total).to.eq({seed_count});' in _example(api, '1.1')
    assert f'to.have.length({min(seed_count, 200)});' in _example(api, '1.1')
    assert f'expect(res.body.total).to.eq({seed_count + 1});' in _example(api, '1.2')
    assert f'to.have.length({min(seed_count + 1, 200)});' in _example(api, '1.2')
    for number in ('1.1', '1.2'):
        assert '`${API_BASE}?pageSize=200`' in _example(api, number)


def test_specs_of_a_small_seed_open_the_plain_list():
    desktop, mobile, _ = _permission_specs(12)
    for rendered in (desktop, mobile):
        assert "cy.visit('/en/permission');" in rendered
        assert 'pageSize=' not in rendered
