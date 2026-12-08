"""Build AgentProfiles plugins and prepare CLI profile settings."""

import argparse
import json
import os
from pathlib import Path
import re
import shlex
import shutil
import subprocess
import sys
import tempfile
import tomllib


ROOT = Path(__file__).resolve().parents[1]
BUILD = ROOT / "build"
MARKETPLACE = "agentprofiles-packs"
CLIENTS = ("claude", "codex")


def read_toml(path):
    return tomllib.loads(path.read_bytes().decode("utf-8-sig"))


def identifier(name):
    if not isinstance(name, str) or not re.fullmatch(r"[a-z0-9]+(?:-[a-z0-9]+)*", name):
        raise ValueError(f"Invalid name: {name!r}")
    return name


def load_catalog():
    packs = {}
    for path in sorted((ROOT / "packs").glob("*/pack.toml")):
        pack = read_toml(path)
        name = identifier(pack["name"])
        if name != path.parent.name:
            raise ValueError(f"{path}: pack name must match its directory")
        for source in pack["sources"]:
            identifier(source["id"])
            if not set(source["clients"]) <= set(CLIENTS):
                raise ValueError(f"{path}: invalid clients for {source['id']}")
            for skill in source["skills"]:
                identifier(skill)
        packs[name] = pack

    profiles = {}
    for path in sorted((ROOT / "profiles").glob("*.toml")):
        names = read_toml(path)["packs"]
        if not isinstance(names, list) or not all(isinstance(name, str) for name in names):
            raise ValueError(f"{path}: packs must be an array of names")
        if set(names) - packs.keys() or len(set(names)) != len(names):
            raise ValueError(f"{path}: unknown or repeated pack name")
        profiles[identifier(path.stem)] = names
    return packs, profiles


def write_json(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def plugin_id(name):
    return f"{name}@{MARKETPLACE}"


def build_marketplace(packs):
    BUILD.mkdir(exist_ok=True)
    marketplace = BUILD / "marketplace"
    with tempfile.TemporaryDirectory(prefix="marketplace-", dir=BUILD) as staging:
        stage = Path(staging) / "new"
        entries = {client: [] for client in CLIENTS}
        for name, pack in packs.items():
            source_root = ROOT / "packs" / name
            servers = {}
            for server, details in pack.get("mcp_servers", {}).items():
                if details["transport"] != "http":
                    raise ValueError(f"{name}: unsupported MCP transport for {server}")
                servers[server] = {"type": "http", "url": details["url"]}

            for client in CLIENTS:
                relative = f"./plugins/{client}/{name}"
                plugin = stage / relative
                plugin.mkdir(parents=True)
                for extra in ("shared", client):
                    if (source_root / extra).is_dir():
                        shutil.copytree(source_root / extra, plugin, dirs_exist_ok=True)
                if (source_root / "licenses").is_dir():
                    shutil.copytree(source_root / "licenses", plugin / "licenses")

                for source in pack["sources"]:
                    if client in source["clients"]:
                        for skill in source["skills"]:
                            folder = source_root / "skills" / source["id"] / skill
                            if not (folder / "SKILL.md").is_file():
                                raise ValueError(f"Missing skill: {folder / 'SKILL.md'}")
                            shutil.copytree(folder, plugin / "skills" / skill)

                manifest = {key: pack[key] for key in ("name", "version", "description")}
                manifest["author"] = {"name": "AgentProfiles"}
                entry = {"name": name, "source": relative}
                if servers:
                    write_json(plugin / ".mcp.json", {"mcpServers": servers})
                if client == "codex":
                    manifest["skills"] = "./skills/"
                    if servers:
                        manifest["mcpServers"] = "./.mcp.json"
                    entry["source"] = {"source": "local", "path": relative}
                    entry["policy"] = {"installation": "AVAILABLE", "authentication": "ON_INSTALL"}
                write_json(plugin / f".{client}-plugin/plugin.json", manifest)
                entries[client].append(entry)

        write_json(stage / ".claude-plugin/marketplace.json", {
            "name": MARKETPLACE,
            "description": "Local AgentProfiles content packs.",
            "owner": {"name": "AgentProfiles"},
            "plugins": entries["claude"],
        })
        write_json(stage / ".agents/plugins/marketplace.json", {
            "name": MARKETPLACE,
            "interface": {"displayName": "AgentProfiles Packs"},
            "plugins": entries["codex"],
        })
        previous = Path(staging) / "previous"
        if marketplace.exists():
            marketplace.rename(previous)
        try:
            stage.rename(marketplace)
        except OSError:
            if previous.exists():
                previous.rename(marketplace)
            raise
    return marketplace


def toml_string(value):
    return json.dumps(value, ensure_ascii=False)


TOML_KEY = r"""(?:[A-Za-z0-9_-]+|"(?:\\.|[^"\\\r\n])*"|'[^'\r\n]*')"""
DOTTED_KEY = rf"{TOML_KEY}(?:[ \t]*\.[ \t]*{TOML_KEY})*"
TABLE_HEADER = re.compile(
    rf"^[ \t]*\[[ \t]*({DOTTED_KEY})[ \t]*\][ \t]*(?:#[^\r\n]*)?(?:\r?\n|$)", re.M
)
STRING_VALUE = (
    r"""(?:""" + r'"""(?:\\[\s\S]|"{1,2}(?!")|[^"\\])*"{3,5}'
    + r"""|'''[\s\S]*?'{3,5}|"(?:\\.|[^"\\\r\n])*"|'[^'\r\n]*')"""
)
SCALAR_VALUE = re.compile(rf"({DOTTED_KEY})[ \t]*=[ \t]*({STRING_VALUE}|true\b|false\b)")


def key_parts(dotted_key):
    try:
        node = tomllib.loads(f"{dotted_key} = true")
    except tomllib.TOMLDecodeError:
        return ()
    keys = []
    while isinstance(node, dict):
        (key, node), = node.items()
        keys.append(key)
    return tuple(keys)


def set_config_value(document, path, value):
    """Edit a managed scalar while leaving all unrelated TOML source intact."""
    # Keep a canonical representation of floats so unrelated NaNs compare equal.
    def parse(text):
        return tomllib.loads(text, parse_float=lambda literal: ("float", literal))

    expected = parse(document)
    table = expected
    for key in path[:-1]:
        table = table.setdefault(key, {})
        if not isinstance(table, dict):
            raise ValueError(f"Cannot set {'.'.join(path)} in config.toml")
    leaf = path[-1]
    if table.get(leaf) == value:
        return document
    exists = leaf in table
    table[leaf] = value
    literal = ("true" if value else "false") if isinstance(value, bool) else toml_string(value)
    newline = "\r\n" if "\r\n" in document else "\n"
    keys = tuple(map(toml_string, path))

    def matches(candidate):
        try:
            return parse(candidate) == expected
        except tomllib.TOMLDecodeError:
            return False

    if exists:
        for match in SCALAR_VALUE.finditer(document):
            if key_parts(match[1])[-1:] == (leaf,):
                candidate = document[:match.start(2)] + literal + document[match.end(2):]
                if matches(candidate):
                    return candidate
    else:
        gap = "" if not document else newline if document.endswith("\n") else newline * 2
        candidate = document + gap + f"[{'.'.join(keys[:-1])}]{newline}{keys[-1]} = {literal}{newline}"
        if matches(candidate):
            return candidate

        # A TOML namespace can be declared with a table header, dotted keys,
        # or an inline table. Validate each insertion against the intended tree.
        headers = [((), 0)]
        for match in TABLE_HEADER.finditer(document):
            if prefix := key_parts(match[1]):
                headers.append((prefix, match.end()))
        for prefix, end in sorted(headers, key=lambda header: -len(header[0])):
            if prefix == path[:len(prefix)] and len(prefix) < len(path):
                leading = newline if end and not document[:end].endswith("\n") else ""
                line = f"{leading}{'.'.join(keys[len(prefix):])} = {literal}{newline}"
                candidate = document[:end] + line + document[end:]
                if matches(candidate):
                    return candidate

        for match in re.finditer(r"}", document):
            before = document[:match.start()].rstrip(" \t")
            separator = "" if before.endswith("{") else ", "
            for size in range(len(path) - 1, 0, -1):
                entry = f"{separator}{'.'.join(keys[size:])} = {literal}"
                candidate = before + entry + document[len(before):]
                if matches(candidate):
                    return candidate

    raise ValueError(f"Cannot preserve config.toml while setting {'.'.join(path)}")


def installed_plugin_ids(home, config):
    ids = set(config.get("plugins", {}))
    cache = home / "plugins/cache"
    for manifest in cache.glob("*/*/*/.codex-plugin/plugin.json"):
        market, plugin = manifest.relative_to(cache).parts[:2]
        ids.add(f"{plugin}@{market}")
    return ids


def global_skill_paths(home, user_home):
    skills = set()
    for root in (home / "skills", user_home / ".agents/skills"):
        if root.is_dir():
            for child in root.iterdir():
                if child.is_dir() and not child.name.startswith("."):
                    skills.update(path.absolute() for path in child.rglob("SKILL.md") if path.is_file())
    return sorted(skills)


def codex_layer(names, role, home, config, user_home, packs):
    selected = {plugin_id(name) for name in names}
    disabled = installed_plugin_ids(home, config) - selected if role == "subagent" else set()
    blocks = [
        f"[plugins.{toml_string(name)}]\nenabled = {'true' if name in selected else 'false'}"
        for name in sorted(selected | disabled)
    ]
    if role == "subagent":
        pack_servers = {server for name in names for server in packs[name].get("mcp_servers", {})}
        blocks.extend(
            f"[mcp_servers.{toml_string(name)}]\nenabled = {'true' if name in pack_servers else 'false'}"
            for name in sorted(config.get("mcp_servers", {}))
        )
        blocks.extend(
            f"[[skills.config]]\npath = {toml_string(str(path))}\nenabled = false"
            for path in global_skill_paths(home, user_home)
        )
    return "\n\n".join(blocks) + "\n" if blocks else ""


def atomic_write(path, data):
    if path.exists() and path.read_bytes() == data:
        return
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as handle:
        temporary = Path(handle.name)
        handle.write(data)
    try:
        temporary.replace(path)
    finally:
        temporary.unlink(missing_ok=True)


def command_text(command):
    return subprocess.list2cmdline(command) if os.name == "nt" else shlex.join(command)


def codex_command():
    executable = shutil.which("codex")
    if not executable:
        raise ValueError("codex must be on PATH")
    # Launch the npm entry point directly when PATH resolves to a Windows shim.
    if Path(executable).suffix.lower() == ".cmd":
        entry = Path(executable).parent / "node_modules/@openai/codex/bin/codex.js"
        if entry.is_file():
            return ["node", str(entry)]
    return [executable]


def install_codex(packs, profiles, home, role, dry_run):
    home = home.expanduser().resolve()
    config_path = home / "config.toml"
    layers = {name: names for name, names in profiles.items() if name != "standard"}
    market_args = ("plugin", "marketplace", "add", str(BUILD / "marketplace"))
    plugin_args = [("plugin", "add", plugin_id(name)) for name in packs]

    if dry_run:
        print(f"CODEX_HOME = {home}")
        print("Build marketplace:", BUILD / "marketplace")
        for args in (market_args, *plugin_args):
            print(command_text(["codex", *args]))
        print(f"Register {MARKETPLACE} and disable in {config_path}: {', '.join(map(plugin_id, packs))}")
        config = read_toml(config_path) if config_path.is_file() else {}
        # Include all packs because the actual installation runs before writing profiles.
        preview = {**config, "plugins": config.get("plugins", {}) | dict.fromkeys(map(plugin_id, packs))}
        for name, names in layers.items():
            print(f"Write {home / (name + '.config.toml')}")
            print(codex_layer(names, role, home, preview, Path.home(), packs), end="")
        return

    launcher = codex_command()
    build_marketplace(packs)
    home.mkdir(parents=True, exist_ok=True)
    lock = home / ".agentprofiles-install.lock"
    lock.mkdir()
    try:
        original = config_path.read_bytes() if config_path.is_file() else None
        baseline = (original or b"").decode("utf-8-sig")
        tomllib.loads(baseline)
        env = {**os.environ, "CODEX_HOME": str(home)}
        try:
            for args in (market_args, *plugin_args):
                subprocess.run([*launcher, *args], env=env, stdin=subprocess.DEVNULL, check=True, timeout=90)

            # The CLI normalizes CRLF and can expand inline tables. Keep only
            # its registration values and apply them to the original document.
            registration = read_toml(config_path)["marketplaces"][MARKETPLACE]
            updated = baseline
            for key in ("source_type", "source"):
                updated = set_config_value(updated, ("marketplaces", MARKETPLACE, key), registration[key])
            for name in packs:
                updated = set_config_value(updated, ("plugins", plugin_id(name), "enabled"), False)
            config = tomllib.loads(updated)
            encoding = "utf-8-sig" if original and original.startswith(b"\xef\xbb\xbf") else "utf-8"
            atomic_write(config_path, updated.encode(encoding))
        except BaseException:
            if original is None:
                config_path.unlink(missing_ok=True)
            else:
                atomic_write(config_path, original)
            raise

        for name, names in layers.items():
            layer = codex_layer(names, role, home, config, Path.home(), packs)
            atomic_write(home / f"{name}.config.toml", layer.encode("utf-8"))
    finally:
        lock.rmdir()


def install_claude(packs, profiles, dry_run):
    if not dry_run:
        build_marketplace(packs)
    print(command_text(["claude", "plugin", "marketplace", "add", str(BUILD / "marketplace")]))
    for name in packs:
        print(command_text(["claude", "plugin", "install", plugin_id(name)]))
    for profile, names in profiles.items():
        path = BUILD / "claude" / f"{profile}.settings.json"
        settings = {"enabledPlugins": {plugin_id(name): name in names for name in packs}}
        if dry_run:
            print(f"Write {path}")
            print(json.dumps(settings, indent=2))
        else:
            write_json(path, settings)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("build", help="assemble the local Claude and Codex marketplaces")
    codex = commands.add_parser("install-codex", help="install packs and write Codex profile layers")
    codex.add_argument("--home", required=True, type=Path)
    codex.add_argument("--role", required=True, choices=("subagent", "personal"))
    codex.add_argument("--dry-run", action="store_true")
    claude = commands.add_parser("install-claude", help="print Claude install commands and write settings")
    claude.add_argument("--dry-run", action="store_true")
    args = parser.parse_args(argv)
    try:
        packs, profiles = load_catalog()
        if args.command == "build":
            print(build_marketplace(packs))
        elif args.command == "install-codex":
            install_codex(packs, profiles, args.home, args.role, args.dry_run)
        else:
            install_claude(packs, profiles, args.dry_run)
    except (OSError, ValueError, KeyError, subprocess.SubprocessError) as error:
        print(f"agentprofiles: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
