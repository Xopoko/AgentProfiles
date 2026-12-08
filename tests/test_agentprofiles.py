import json
from pathlib import Path
import tomllib

import pytest

from render import agentprofiles as ap


PACK_ID = "game-creating@agentprofiles-packs"


def test_build_keeps_cli_variants_and_replaces_stale_files(tmp_path, monkeypatch):
    monkeypatch.setattr(ap, "BUILD", tmp_path)
    packs, profiles = ap.load_catalog()
    assert profiles == {"standard": [], "game-creating": ["game-creating"]}
    marketplace = ap.build_marketplace(packs)
    variants = [
        ("claude", ".claude-plugin/marketplace.json", "epic-unreal-mcp", 39),
        ("codex", ".agents/plugins/marketplace.json", "oleg-unreal-mcp", 38),
    ]
    for client, catalog_file, skill, count in variants:
        catalog = json.loads((marketplace / catalog_file).read_bytes())
        assert catalog["name"] == ap.MARKETPLACE
        source = catalog["plugins"][0]["source"]
        plugin = marketplace / (source if client == "claude" else source["path"])
        manifest = json.loads((plugin / f".{client}-plugin/plugin.json").read_bytes())
        assert manifest["name"] == "game-creating"
        assert len(list((plugin / "skills").glob("*/SKILL.md"))) == count
        assert (plugin / "skills" / skill / "SKILL.md").is_file()
        assert (plugin / ".skill/dfx.ps1").is_file()
        assert (plugin / ".skill/dfx-lib.ps1").is_file()
        assert (plugin / "hooks/hooks.json").exists() is (client == "claude")
        servers = json.loads((plugin / ".mcp.json").read_bytes())["mcpServers"]
        assert servers == {"unreal-mcp": {"type": "http", "url": "http://127.0.0.1:8000/mcp"}}
        if client == "codex":
            assert manifest["skills"] == "./skills/"
            assert manifest["mcpServers"] == "./.mcp.json"
    stale = marketplace / "stale"
    stale.touch()
    ap.build_marketplace(packs)
    assert not stale.exists()


@pytest.mark.parametrize("original", [
    f'[plugins."{PACK_ID}"]  # header\r\nenabled = true # change this one\r\n',
    f'plugins."{PACK_ID}".enabled = true\r\n',
    f'plugins = {{ "{PACK_ID}" = {{ enabled = true }}, other = {{ enabled = true }} }}\r\n',
])
def test_disable_changes_only_the_pack_flag(original):
    preamble = '# enabled = true\r\ntext = """\n enabled = true\r\n"""\n'
    expected = preamble + original.replace("enabled = true", "enabled = false", 1)
    actual = ap.set_config_value(preamble + original, ("plugins", PACK_ID, "enabled"), False)
    assert actual == expected


def test_registration_can_extend_inline_config_without_reformatting():
    original = 'marketplaces = { other = { source = "keep" } }\n'
    actual = ap.set_config_value(original, ("marketplaces", ap.MARKETPLACE, "source_type"), "local")
    actual = ap.set_config_value(actual, ("marketplaces", ap.MARKETPLACE, "source"), r"D:\pack path")
    assert actual.startswith('marketplaces = { other = { source = "keep" },')
    assert tomllib.loads(actual)["marketplaces"] == {
        "other": {"source": "keep"},
        ap.MARKETPLACE: {"source_type": "local", "source": r"D:\pack path"},
    }


def test_roles_and_cached_plugins(tmp_path):
    home = tmp_path / "home"
    user = tmp_path / "user"
    local = home / "skills/local/SKILL.md"
    shared = user / ".agents/skills/shared/SKILL.md"
    system = home / "skills/.system/system/SKILL.md"
    cached = home / "plugins/cache/other/cached/1.0.0/.codex-plugin/plugin.json"
    for file in (local, shared, system, cached):
        file.parent.mkdir(parents=True)
        file.touch()
    config = {"plugins": {"configured@other": {}}, "mcp_servers": {"global": {}, "unreal-mcp": {}}}
    packs, profiles = ap.load_catalog()
    names = profiles["game-creating"]
    subagent = tomllib.loads(ap.codex_layer(names, "subagent", home, config, user, packs))
    assert subagent["plugins"] == {
        "configured@other": {"enabled": False},
        "cached@other": {"enabled": False},
        PACK_ID: {"enabled": True},
    }
    assert subagent["mcp_servers"] == {
        "global": {"enabled": False}, "unreal-mcp": {"enabled": True}
    }
    assert all(not skill["enabled"] for skill in subagent["skills"]["config"])
    assert {Path(skill["path"]) for skill in subagent["skills"]["config"]} == {local, shared}

    personal = tomllib.loads(ap.codex_layer(names, "personal", home, config, user, packs))
    assert personal == {"plugins": {PACK_ID: {"enabled": True}}}


def test_claude_settings_and_dry_run(tmp_path, monkeypatch, capsys):
    build = tmp_path / "build"
    monkeypatch.setattr(ap, "BUILD", build)
    packs, profiles = ap.load_catalog()
    ap.install_claude(packs, profiles, dry_run=True)
    assert not build.exists()
    assert f"claude plugin install {PACK_ID}" in capsys.readouterr().out
    ap.install_claude(packs, profiles, dry_run=False)
    for name, enabled in (("standard", False), ("game-creating", True)):
        settings = json.loads((build / "claude" / f"{name}.settings.json").read_bytes())
        assert settings == {"enabledPlugins": {PACK_ID: enabled}}
