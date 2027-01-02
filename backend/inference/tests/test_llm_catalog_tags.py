"""Catalogue `tags` column (migration 052): requested from the database and applied over the built-in tags."""
import pytest

from inference.supabase_telemetry import SupabaseTelemetryRepository
from providers import llm_router as router

MODEL = "cerebras/llama3.1-8b"  # built-in tags: ("fast",)
ROW = {"id": MODEL, "model": "llama3.1-8b", "input_usd_per_1m": 0.1, "output_usd_per_1m": 0.1, "commission_pct": 10, "enabled": True}


@pytest.fixture(autouse=True)
def _reset_catalog():
    router.set_catalog_loader(None)
    yield
    router.set_catalog_loader(None)


def test_list_llm_model_endpoints_selects_tags():
    repo = object.__new__(SupabaseTelemetryRepository)
    seen = {}

    def fake_request(method, path, query_params=None, **_):
        seen.update(query_params)
        return []

    repo._request_json = fake_request
    repo.list_llm_model_endpoints()
    assert "tags" in seen["select"].split(",")


@pytest.mark.parametrize(
    "tags, expected",
    [
        (None, ("fast",)),  # NULL keeps the built-in tags
        (["code", "vision"], ("code", "vision")),  # a saved list replaces them
        ([], ()),  # an empty list removes them
    ],
)
def test_catalog_tags_override_built_in(tags, expected):
    router.set_catalog_loader(lambda: [{**ROW, "tags": tags}])
    assert router.model_tags()[MODEL] == expected
