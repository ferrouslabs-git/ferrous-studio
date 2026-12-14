"""The bundle format guide: generated from the real catalogue, not
hand-copied, so it can never drift out of sync with what
create_bundle_content actually accepts. Originally project_agent.py's own
tests -- moved here when the guide itself moved to catalog.py so a second
caller (board_mcp.py's wireframe tools) could read the exact same text
instead of a hand-duplicated copy (see catalog.py's own module docstring
for that)."""
import copy
import json

import pytest

from app.studio.catalog import BUNDLE_FORMAT_GUIDE, WORKED_EXAMPLE, catalogue_reference, get_catalog
from app.studio.importing import validate_bundle, wrap_bare_envelope
from app.studio.ops import remap_page_ids


def test_catalogue_reference_is_generated_not_hand_written():
    """Proves the reference text actually reflects the real catalogue --
    a hand-written copy could silently drift from what validate_bundle
    accepts; this can't, since it's built from get_catalog() itself."""
    ref = catalogue_reference()
    assert "navbar" in ref
    assert "list" in ref
    assert "canvas" in ref


def test_the_worked_example_is_actually_valid():
    """A live run against a real project showed the model needs a concrete
    example to get the shape right -- an element's label is a top-level
    field, not data.label/data.text, among other things (see
    WORKED_EXAMPLE's own comment for the exact failure). If this example
    were ever wrong, it would be actively teaching the model the wrong
    shape, so it must validate cleanly, always."""
    bundle = json.loads(WORKED_EXAMPLE)
    errors = validate_bundle(wrap_bare_envelope(bundle), get_catalog())
    assert errors == []


def test_the_guide_warns_about_the_mistakes_actually_seen_live():
    assert "TOP-LEVEL field" in BUNDLE_FORMAT_GUIDE
    assert "root layout node needs" in BUNDLE_FORMAT_GUIDE


def _example_pages() -> list[dict]:
    return json.loads(WORKED_EXAMPLE)["wireframes"][0]["pages"]


def _component(pages: list[dict], cmp_id: str) -> dict:
    def walk(node):
        for cmp in node.get("components") or []:
            if cmp["id"] == cmp_id:
                return cmp
        for child in node.get("children") or []:
            found = walk(child)
            if found:
                return found
        return None

    for page in pages:
        found = walk(page["layout"])
        if found:
            return found
    raise KeyError(cmp_id)


def test_the_worked_example_shows_every_kind_of_link_where_the_importer_reads_it():
    """Links sit on the COMPONENT keyed "el:<id>" -- the example once put them
    on the element, where the importer never looks, so they imported dead."""
    pages = _example_pages()
    nav = _component(pages, "c-nav")["props"]["links"]
    assert nav["el:e-security"] == {"pageId": "page-settings", "regionId": "r-security"}
    stat = _component(pages, "c-stats")["props"]["links"]["el:e-stat1"]
    assert stat["into"] == {"pageId": "page-dashboard", "regionId": "r-side"}
    assert _component(pages, "c-confirm")["props"]["links"]["el:e-cancel"] == {"pageId": "@back"}
    for page in pages:
        for el in _all_elements(page["layout"]):
            assert "props" not in el


def _all_elements(node):
    for cmp in node.get("components") or []:
        yield from cmp.get("elements") or []
    for child in node.get("children") or []:
        yield from _all_elements(child)


def test_the_worked_example_links_survive_the_page_id_remap_import_does():
    mapping = {p["id"]: f"new-{p['id']}" for p in _example_pages()}
    pages = remap_page_ids(_example_pages(), mapping)
    stat = _component(pages, "c-stats")["props"]["links"]["el:e-stat1"]
    assert stat == {"pageId": "new-page-users", "into": {"pageId": "new-page-dashboard", "regionId": "r-side"}}
    nav = _component(pages, "c-nav")["props"]["links"]
    assert nav["el:e-security"] == {"pageId": "new-page-settings", "regionId": "r-security"}


def _errors_with_link(cmp_id: str, link: dict) -> list[str]:
    bundle = json.loads(WORKED_EXAMPLE)
    pages = bundle["wireframes"][0]["pages"]
    _component(pages, cmp_id)["props"]["links"] = {"el:x": link}
    return [e.message for e in validate_bundle(wrap_bare_envelope(bundle), get_catalog())]


@pytest.mark.parametrize(
    "link, expected",
    [
        ({"pageId": "page-settings", "regionId": "r-nowhere"}, '"r-nowhere" is not a region of "page-settings"'),
        ({"pageId": "@back", "regionId": "r-root"}, "cannot open a region"),
        ({"pageId": "page-users", "into": {"pageId": "page-nowhere", "regionId": "r-side"}}, '"page-nowhere" is not a page'),
        ({"pageId": "page-users", "into": {"pageId": "page-dashboard", "regionId": "r-root"}}, '"r-root" is not a region of "page-dashboard"'),
        ({"pageId": "page-confirm-delete", "into": {"pageId": "page-dashboard", "regionId": "r-side"}}, "is an overlay page"),
        ({"pageId": "page-users", "into": {"pageId": "page-confirm-delete", "regionId": "r-root"}}, "cannot host a link"),
        ({"pageId": "@back", "into": {"pageId": "page-dashboard", "regionId": "r-side"}}, "cannot open into a region"),
    ],
)
def test_link_regions_must_exist(link, expected):
    errors = _errors_with_link("c-stats", link)
    assert any(expected in e for e in errors), errors


def test_a_valid_region_link_and_into_pass():
    assert _errors_with_link("c-stats", {"pageId": "page-settings", "regionId": "r-security"}) == []
    assert _errors_with_link(
        "c-stats", {"pageId": "page-settings", "into": {"pageId": "page-dashboard", "regionId": "r-side"}}
    ) == []


def test_the_guide_teaches_target_then_content():
    assert "The TARGET" in BUNDLE_FORMAT_GUIDE
    assert "The CONTENT" in BUNDLE_FORMAT_GUIDE
    assert '"el:<element id>"' in BUNDLE_FORMAT_GUIDE
