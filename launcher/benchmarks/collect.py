# /// script
# requires-python = ">=3.11"
# dependencies = ["beautifulsoup4>=4.12,<5"]
# ///
"""Build the offline model comparison panel. See README.md before updating."""
import argparse
import csv
import datetime
import io
import json
import math
import re
import subprocess
import zipfile
from pathlib import Path

from bs4 import BeautifulSoup

# Exact launcher ID, Artificial Analysis slug and Vals slug. Preserve this order.
PANEL = [
    ("gpt-6.3-astra", "gpt-6-3-astra", "openai_gpt-6.3-astra"),
    ("claude-opus-5-5", "claude-opus-5-5", "anthropic_claude-opus-5-5"),
    ("gemini-4-neon", "gemini-4-neon", "google_gemini-4-neon"),
    ("qwen4-35b-a3b", "qwen4-35b-a3b", None),
    ("claude-fable-5-2", "claude-fable-5-2", "anthropic_claude-fable-5-2"),
    ("claude-sonnet-5-5", "claude-sonnet-5-5", "anthropic_claude-sonnet-5-5"),
    ("claude-haiku-5-5", "claude-haiku-5-5", "anthropic_claude-haiku-5-5"),
    ("gpt-6.2-sol", "gpt-6-2-sol", "openai_gpt-6.2-sol"),
    ("gpt-6.2-astra", "gpt-6-2-astra", "openai_gpt-6.2-astra"),
    ("gpt-6.1-terra", "gpt-6-1-terra", "openai_gpt-6.1-terra"),
    ("gpt-6-luna", "gpt-6-luna", "openai_gpt-6-luna"),
    ("gemini-4-carbon", "gemini-4-carbon", "google_gemini-4-carbon"),
    ("gemini-4-hydrogen", "gemini-4-hydrogen", "google_gemini-4-hydrogen"),
    ("gemini-helium", "gemini-helium", "google_gemini-helium"),
    ("qwen4-max", "qwen4-max", None),
]
MODELS = [m for m, _, _ in PANEL]
EFFORTS = ["unknown", "none", "low", "medium", "high", "xhigh", "max"]
SOURCES = {}
ROWS = []


def source(key, name, url):
    SOURCES[key] = {"name": name, "url": url}


def fetch(key, url):
    path = args.cache / key
    if not path.exists():
        if args.offline:
            raise FileNotFoundError(path)
        # Discard partial downloads. Reusing the cache makes reviews reproducible.
        temp = path.with_suffix(".part")
        subprocess.run(["curl", "--proto", "=https", "--fail", "--silent", "--show-error",
                        "--location", "--max-time", "60", "--max-filesize", "20000000",
                        "--output", str(temp), url], check=True)
        temp.replace(path)
    return path


def page(key, url):
    return BeautifulSoup(fetch(key, url).read_text(encoding="utf-8"), "html.parser")


def text(node):
    return " ".join(node.stripped_strings)


def table(doc):
    return [[text(c) for c in r.select("td, th")] for r in doc.table.select("tr")]


def row(src, area, family, label, values, unit="%", *, reference=False, effort=None):
    if not values or set(values) - set(MODELS):
        raise ValueError(f"{label}: absent or unknown models")
    for value in values.values():
        if not math.isfinite(value) or unit == "%" and not 0 <= value <= 100:
            raise ValueError((label, value))
    record = dict(source=src, area=area, family=family, test=label, unit=unit,
                  scores=[round(values[m], 4) if m in values else None for m in MODELS])
    if reference:
        record["reference"] = True
    if effort:
        record["effort"] = [effort.get(m) for m in MODELS] if isinstance(effort, dict) else effort
    ROWS.append(record)


def models_on(site, column, prefix):
    urls = [prefix + p[column] if p[column] else None for p in PANEL]
    source(site, "Artificial Analysis" if site == "aa" else "Vals AI", urls)
    for m, url in zip(MODELS, urls):
        if not url:
            continue
        doc = page(site + "-" + url.rsplit("/", 1)[1], url)
        title = re.sub("[^a-z0-9]", "", text(doc.title).lower())
        if not title.startswith(re.sub("[^a-z0-9]", "", m)):
            raise ValueError(f"Check identity of {m} at {url}")
        yield m, doc


def analysis():
    # Unversioned repeats and subscales share a family. Style dimensions have
    # no universal "better" direction. Composites are also reference-only.
    tests = {
        "AA-3D v2": ("design", "AA-3D"), "AA-AnalystAgent": ("work", "AnalystAgent"),
        "AA-Briefcase v1.1": ("work", "Briefcase"), "AA-CalendarBench": ("agents", "CalendarBench"),
        "AA-LCR v1.1": ("context", "LCR"), "MLCR-AA": ("context", "MLCR"),
        "AA-Omniscience v1.1 Accuracy": ("knowledge", "Omniscience"),
        "AA-Omniscience v1.1 Non-Hallucination Rate": ("knowledge", "Omniscience"),
        "APEX-Agents-AA": ("work", "APEX-Agents"), "ATLAS-Finance-AA": ("work", "ATLAS-Finance"),
        "AutomationBench-AA": ("agents", "AutomationBench"), "Code2Video-AA": ("design", "Code2Video"),
        "CritPt": ("research", "CritPt"), "CritPt v2 (Hard Subset)": ("research", "CritPt"),
        "EnterpriseOps-Gym-AA": ("agents", "EnterpriseOps-Gym"),
        "FrontierCode 1.1": ("coding", "FrontierCode"), "FrontierCode-AA 2.0": ("coding", "FrontierCode"),
        "FrontierPhysics": ("research", "FrontierPhysics"), "GDP.pdf v1.1": ("work", "GDP.pdf"),
        "GDPval-AA v2.1": ("work", "GDPval"), "HLE-Diamond": ("reasoning", "HLE"),
        "Harvey LAB-AA v1.1": ("work", "Harvey LAB"), "HealthBench": ("work", "HealthBench"),
        "HealthBench Professional": ("work", "HealthBench"), "Humanity's Last Exam": ("reasoning", "HLE"),
        "ITBench-AA": ("agents", "ITBench"), "MKA": ("vision", "MKA"),
        "MMMU-Pro": ("vision", "MMMU-Pro"), "SciCode": ("coding", "SciCode"),
        "Terminal-Bench 4.0": ("coding", "Terminal-Bench"), "Terminal-Bench 4.1": ("coding", "Terminal-Bench"),
        "Terminal-Bench-Science 0.1": ("research", "Terminal-Bench-Science"),
        "TinkerBench-AA": ("coding", "TinkerBench"), "VIALS-AA": ("vision", "VIALS"),
    }
    for style in ["Conviction", "Expressiveness", "Imagination", "Informativeness",
                  "Organization", "Slop", "Transparency", "Warmth"]:
        tests[f"AA-PersonalityBench: {style} Score"] = ("style", "PersonalityBench")
    scores, levels, units = {}, {}, {}
    for model, doc in models_on("aa", 1, "https://artificialanalysis.ai/models/"):
        matched = 0
        for item in doc.find_all("li"):
            match = re.fullmatch(r"(.+) \((-?[\d.]+)(%?)(?:, (max|xhigh|high|medium|low))?\)", text(item))
            if not match or match[1] not in tests:
                continue
            name, number, unit, effort = match.groups()
            unit = unit or ("Elo" if name in {"AA-Briefcase v1.1", "GDPval-AA v2.1"} else "pts")
            if units.setdefault(name, unit) != unit or model in scores.setdefault(name, {}):
                raise ValueError((name, model, unit))
            scores[name][model] = float(number)
            if effort:
                levels.setdefault(name, {})[model] = effort
            matched += 1
        if matched < 5:
            raise ValueError(f"Missing AA scores for {model}")
    for name, (area, family) in tests.items():
        if name in scores:
            row("aa", area, family, name, scores[name], units[name],
                reference=area == "style", effort=levels.get(name))


def vals():
    areas = {
        "general": "vals_index finance_index legal_index science_index rsi_index",
        "work": ("a2j emb-v1-1 fabv2-1 immigration legal_research medscribe public-benefits-bench "
                 "tax_agent_bench hlab financial-coaching-bench medcode claimbench legal_bench"),
        "research": "mysterymechanism sage biomysterybench terminal-bench-science",
        "coding": ("code-migration-v1-1 srebench vcb-1-100-v1-1 vibe-code-v1-1-1 ioi "
                   "programbench swebench-multimodal terminal-bench-4-1 vcb-1-100 terminal-bench-4"),
        "reasoning": "autoform_hard proof_bench",
        "agents": "cua_bench cua_work time_horizon_index robo_bench",
    }
    groups = {slug: area for area, slugs in areas.items() for slug in slugs.split()}
    families = {"hlab": "Harvey LAB", "terminal-bench-science": "Terminal-Bench-Science",
                "code-migration-v1-1": "Code Migration", "cua_work": "CUA-bench",
                "cua_bench": "CUA-bench", "vals_index": "Vals Index"}
    scores = {}
    for model, doc in models_on("vals", 2, "https://www.vals.ai/models/"):
        seen = set()
        for link in doc.select('a[href^="/benchmarks/"]'):
            slug = link["href"].split("/")[-1]
            if slug not in groups or slug in seen or text(link):
                continue
            match = re.fullmatch(r"(.+?) ([\d.]+)( %)?(?: ± [\d.]+)? \d+ / \d+", text(link.parent).replace("\x00", ""))
            if match:
                name, value, pct = match.groups()
                scores.setdefault((slug, name, "%" if pct else "pts"), {})[model] = float(value)
                seen.add(slug)
        if len(seen) < 5:
            raise ValueError(f"Missing Vals scores for {model}")
    for (slug, test, unit), values in scores.items():
        family = families.get(slug, test)
        if slug.startswith(("vcb-", "vibe-code")):
            family = "Vibe Code Bench"
        elif slug.startswith("terminal-bench-4"):
            family = "Terminal-Bench"
        row("vals", groups[slug], family, test, values, unit,
            reference=groups[slug] == "general" or slug == "time_horizon_index")


def livebench():
    prefix = "https://livebench.ai/data/20261216/"
    source("live", "LiveBench", prefix + "table.csv")
    source("parts", "LiveBench", prefix + "breakdown.json")
    with fetch("livecsv", SOURCES["live"]["url"]).open() as f:
        scores = {r["model"]: r for r in csv.DictReader(f)}
    detail = json.loads(fetch("livedetail", SOURCES["parts"]["url"]).read_text())
    ids = {m: re.sub(r"-(\d)-(\d)$", r"-\1.\2", m) if m.startswith("claude-") else m for m in MODELS}
    for section, area in [("Long Agentic", "agents"), ("Reasoning", "reasoning"),
                          ("Coding", "coding"), ("Browser", "agents"), ("Data Analysis", "work"),
                          ("Research", "research"), ("Design", "design")]:
        key = section.lower().replace(" ", "_")
        label = "LiveBench 2.0 · " + section
        values = {m: float(scores[i][key]) for m, i in ids.items() if i in scores and scores[i][key]}
        row("live", area, "LiveBench", label, values, "pts")
        breakdown = detail[section]
        for part in breakdown["parts"]:
            name = part["name"]
            values = {m: breakdown["models"][i]["scores"][name] for m, i in ids.items()
                      if breakdown["models"].get(i, {}).get("scores", {}).get(name) is not None}
            row("parts", area, "LiveBench", label + " · " + name, values, "pts", reference=True)


def epoch():
    source("epoch", "Epoch AI", "https://epoch.ai/benchmarks")
    SOURCES["epoch"]["attribution"] = (
        "Epoch AI, Capabilities & benchmarking (including external evaluations), CC BY 4.0 "
        "https://creativecommons.org/licenses/by/4.0/ · Selected versions, normalized units and rounded.")
    url = "https://epoch.ai/data/benchmark_data.zip"
    SOURCES["epoch"]["download"] = url
    # Keys are exact archive table names. The archive stores percentages as fractions.
    primary = [
        ("gpqa_diamond", "knowledge", "GPQA · Diamond"),
        ("otis_mock_aime_2024_2025", "reasoning", "OTIS Mock AIME 2024–25"),
        ("frontiermath_tiers_1_3_v2", "reasoning", "FrontierMath · Tiers 1–3 v2"),
        ("frontiermath_tier_4_v2", "reasoning", "FrontierMath · Tier 4 v2"),
        ("frontiermath_erdos", "reasoning", "FrontierMath · Erdős"),
        ("ebr_bench", "agents", "EBR-Bench"),
        ("simpleqa_verified", "knowledge", "SimpleQA Verified"),
        ("chess_puzzles", "reasoning", "Chess puzzles"),
        ("mystery_game_puzzles", "reasoning", "Mystery game puzzles"),
        ("mirrorcode", "coding", "MirrorCode"),
        ("furniture_assembly", "vision", "Furniture Assembly"),
        ("spireclimb", "agents", "SpireClimb"),
    ]
    external = [
        ("weirdml_v3", "coding", "WeirdML v3", "Score"),
        ("simplebench", "reasoning", "SimpleBench", "Score (AVG@5)"),
        ("gdp_pdf", "work", "GDP.pdf", "GDP.pdf score"),
        ("frontierswe", "coding", "FrontierSWE", "Score"),
        ("gbaeval", "agents", "GBAEval", "Overall score"),
        ("posttrainbench", "coding", "PostTrainBench", "Average (%)"),
        ("webdev_arena", "design", "WebDev Arena", "Arena Score"),
        ("arc_agi", "reasoning", "ARC-AGI · 1", "Score"),
        ("arc_agi_2", "reasoning", "ARC-AGI · 2", "Score"),
        ("apex_agents", "work", "APEX-Agents", "Pass@1 score"),
        ("hle", "reasoning", "HLE", "Accuracy"),
        ("rli", "work", "RLI", "Score"),
        ("ale_bench", "coding", "ALE-Bench", "Performance"),
        ("blueprint_bench_2", "vision", "Blueprint-Bench 2", "Score"),
        ("lmca", "reasoning", "LMCA", "Score"),
        ("dtbench", "reasoning", "DTBench", "Accuracy"),
        ("mazebench", "reasoning", "MazeBench", "Score"),
    ]
    tables = [(key, area, name, "mean_score") for key, area, name in primary]
    tables.extend((key + "_external", area, name, field) for key, area, name, field in external)
    with zipfile.ZipFile(fetch("epoch", url)) as archive:
        for key, area, label, field in tables:
            scores, effort = {}, {}
            points = key in ("webdev_arena_external", "ale_bench_external", "lmca_external")
            data = archive.read(key + ".csv").decode("utf-8-sig")
            for r in csv.DictReader(io.StringIO(data)):
                m, _, level = r["Model version"].rpartition("_")
                if m not in MODELS or level not in EFFORTS or not r[field]:
                    continue
                if m in effort:
                    if effort[m] == level:
                        raise ValueError(f"Ambiguous {key} {m} {level}")
                    if EFFORTS.index(effort[m]) > EFFORTS.index(level):
                        continue
                scores[m] = float(r[field]) * (1 if points else 100)
                effort[m] = level
            row("epoch", area, label.split(" · ")[0], label, scores, "pts" if points else "%",
                effort={m: e for m, e in effort.items() if e != "unknown"})
            ROWS[-1]["file"] = key + ".csv"


def cursor():
    url = "https://cursor.com/cursorbench"
    source("cursor", "Cursor", url)
    labels = {
        "GPT-6.3 Astra": "gpt-6.3-astra", "GPT-6.2 Astra": "gpt-6.2-astra",
        "GPT-6.2 Sol": "gpt-6.2-sol", "GPT-6.1 Terra": "gpt-6.1-terra", "GPT-6 Luna": "gpt-6-luna",
        "Opus 5.5": "claude-opus-5-5", "Sonnet 5.5": "claude-sonnet-5-5",
        "Haiku 5.5": "claude-haiku-5-5", "Fable 5.2": "claude-fable-5-2",
        "Gemini Neon": "gemini-4-neon", "Gemini Hydrogen": "gemini-4-hydrogen",
        "Gemini Carbon": "gemini-4-carbon", "Gemini Helium": "gemini-helium",
    }
    doc = page("cursor", url)
    if "4.1" not in text(doc):
        raise ValueError("Review CursorBench version")
    levels = {}
    for r in table(doc)[1:]:
        name, _, effort = r[1].replace("Extra High", "xhigh").rpartition(" ")
        if name in labels and effort.lower() in EFFORTS:
            scores = levels.setdefault(effort.lower(), {})
            if labels[name] in scores:
                raise ValueError(r[1])
            scores[labels[name]] = (float(r[2].strip(" %")), float(r[3].strip("$ ")))
    for level, scores in levels.items():
        row("cursor", "coding", "CursorBench", "CursorBench 4.1",
            {m: v[0] for m, v in scores.items()}, effort=level)
        row("cursor", "efficiency", "CursorBench", "CursorBench 4.1 · USD/task",
            {m: v[1] for m, v in scores.items()}, "USD", reference=True, effort=level)


def reviewed():
    # Hand-checked tables, charts and community runs, frozen on 2026-12-19.
    # Require explicit column identities for every block. Vendor reproductions,
    # different harnesses and small runs are useful context without extra votes.
    astra, astra62, sol, terra = "gpt-6.3-astra", "gpt-6.2-astra", "gpt-6.2-sol", "gpt-6.1-terra"
    opus, fable, sonnet = "claude-opus-5-5", "claude-fable-5-2", "claude-sonnet-5-5"
    neon, carbon, hydrogen = "gemini-4-neon", "gemini-4-carbon", "gemini-4-hydrogen"
    qwen = "qwen4-35b-a3b"

    def block(key, publisher, url, models, rows, *, effort=None, reference=True):
        source(key, publisher, url)
        SOURCES[key]["asOf"] = "2026-12-19"
        for area, family, name, unit, *scores in rows:
            values = {m: v for m, v in zip(models, scores, strict=True) if v is not None}
            row(key, area, family, name, values, unit, reference=reference, effort=effort)

    models = [neon, astra, astra62, fable, sol, opus, qwen]
    block("swe", "SWE-rebench", "https://swe-rebench.com/", models, [
        ("coding", "SWE-rebench", "SWE-rebench · 2026-07–11 · resolved", "%", 82.7, 79.3, 78.3, 78, 72.7, 68.3, 29.7),
        ("coding", "SWE-rebench", "SWE-rebench · 2026-07–11 · pass@5", "%", 87, 83, 84, 84, 81, 82, 49),
    ], effort={m: "xhigh" if m == qwen else "high" for m in models}, reference=False)
    models = [neon, astra, carbon, fable, hydrogen, sonnet, opus, terra]
    block("zapier", "Zapier", "https://zapier.com/benchmarks/gpt6_3-astra-report", models, [
        ("agents", "AutomationBench", "AutomationBench 1.5.3 · best pass^5", "%", 71, 45, 45, 45, 44, 35, 27, 24),
    ], effort=dict(zip(models, ["xhigh", "xhigh", "high", "max", "high", "max", "max", "max"])),
          reference=False)
    block("openai", "OpenAI", "https://openai.com/index/introducing-gpt-6-3-astra/",
          [astra, opus, fable, neon], [
        ("general", "Vals Index", "Vals Index v2.3", "%", 71.7, 68.6, 70.4, 69.8),
        ("general", "AA Index", "AA Intelligence Index v5.0.2", "pts", 64, 59.1, 64.8, 61.5),
        ("coding", "Terminal-Bench", "Terminal-Bench 4.1", "%", 67.3, 65.8, 65.8, 61.2),
        ("coding", "FrontierCode", "FrontierCode-AA 2.0", "%", 48.4, 46.9, 48.8, 44.4),
        ("coding", "Code Migration", "Code Migration v1.1", "%", 89.6, 80.5, 85.8, 75.8),
        ("research", "Terminal-Bench-Science", "Terminal-Bench-Science 0.1", "%", 78.9, 63.3, 74.6, 70.5),
        ("work", "Harvey LAB", "Harvey LAB-AA v1.1", "%", 17.5, 4.2, 7.2, 5.8),
        ("work", "Julius DeepFinance", "Julius DeepFinance", "%", 64.7, 54.8, 62, None),
        ("work", "Data Science", "Data Science (internal)", "%", 51, 38.9, 43.5, 45.7),
    ])
    block("anthropic", "Anthropic", "https://www.anthropic.com/news/claude-opus-5-5", [opus], [
        ("coding", "Terminal-Bench", "Terminal-Bench 4.0", "%", 66.4),
        ("coding", "FrontierCode", "FrontierCode 1.1", "%", 54.4),
        ("coding", "CursorBench", "CursorBench 4.0", "%", 57.8),
        ("work", "GDPval", "GDPval-AA v2.1", "Elo", 1846),
        ("agents", "AutomationBench", "AutomationBench", "%", 40),
        ("reasoning", "HLE", "HLE · tools", "%", 67.7),
        ("research", "Terminal-Bench-Science", "Terminal-Bench-Science 0.1", "%", 58.7),
        ("agents", "OSWorld", "OSWorld 2.1 · partial", "%", 81.8),
        ("vision", "Chartography", "Chartography · tools", "%", 89),
    ])
    block("google", "Google DeepMind", "https://deepmind.google/models/model-cards/gemini-4-neon/",
          [neon, opus, sol], [
        ("general", "AA Index", "AA Index v5.0.1", "pts", 61, 59, 57),
        ("general", "Vals Index", "Vals Index v2.2", "%", 70.9, 70.1, 66.1),
        ("coding", "CursorBench", "CursorBench 4.1", "%", 65.4, 58.1, None),
        ("coding", "Terminal-Bench", "Terminal-Bench 4.1", "%", 65.2, 65.8, 61.5),
        ("coding", "FrontierCode", "FrontierCode 2.0", "%", 46.2, 47.3, 43.8),
        ("coding", "SWE-sweep", "SWE-sweep · provider", "%", 39, 10.1, 8.3),
        ("coding", "SWE-sweep", "SWE-sweep · Mini-SWE", "%", 12.8, 3.6, 11.6),
        ("agents", "AutomationBench", "AutomationBench", "%", 56.3, 42.5, 41.3),
        ("agents", "Agents' Last Exam", "Agents' Last Exam v1.1", "%", 75.8, 71.6, 73),
        ("reasoning", "RiemannBench", "RiemannBench", "%", 84, 80, 80),
        ("research", "Terminal-Bench-Science", "Terminal-Bench-Science 0.1", "%", 70.5, 63.3, 68),
        ("reasoning", "HLE", "HLE-Diamond", "%", 71.3, 67.9, 64),
        ("vision", "MKA", "MKA · Climb WSR", "%", 56.5, 53, 52.7),
        ("vision", "Chartography", "Chartography", "%", 73.5, 66.3, 75.1),
        ("vision", "LVBench", "LVBench", "%", 89, 83.7, 87.6),
        ("context", "GraphWalks", "GraphWalks · 256k–1M BFS F1", "%", 95.2, 66.8, 80.1),
    ])
    block("qwen", "Qwen", "https://huggingface.co/Qwen/Qwen4-35B-A3B", [qwen], [
        ("coding", "DeepSWE", "DeepSWE v1.1", "%", 61.8),
        ("coding", "Terminal-Bench", "Terminal-Bench 4.1", "%", 21.2),
        ("coding", "FrontierCode", "FrontierCode-AA 2.0", "%", 16.1),
        ("coding", "NL2Repo", "NL2Repo", "%", 51.7),
        ("work", "Work360", "Work360", "%", 42.9),
        ("work", "APEX-Agents", "APEX-Agents v1.1", "%", 59),
        ("work", "Briefcase", "AA-Briefcase v1.1", "Elo", 1486),
        ("agents", "AutomationBench", "AutomationBench-AA", "%", 57.9),
        ("work", "HealthBench", "HealthBench Professional", "%", 47.4),
        ("knowledge", "GPQA", "GPQA", "%", 86.9),
        ("vision", "Chartography", "Chartography", "%", 27.8),
        ("vision", "VideoIndex", "VideoIndex", "%", 52.9),
    ])
    block("ple", "Harbor HF Jobs", "https://github.com/NielsRogge/harbor-hf-jobs/blob/main/docs/ple-results.md",
          [qwen], [
        ("coding", "PLE", "PLE dev · Codex · mean reward", "%", 24.8),
        ("coding", "PLE", "PLE dev · terminus-2 · mean reward", "%", 27.7),
    ])
    block("copes", "Flavio Copes", "https://flaviocopes.com/gpt-6-3-astra/", [astra, astra62, sol, opus, neon], [
        ("efficiency", "Copes", "JS bug fix · 4 files", "s", 68.9, 57.5, 86.2, 50.5, 179.2),
        ("efficiency", "Copes", "Swift 6 package", "s", 87.2, 80.7, 109.9, 71.5, 182.6),
        ("efficiency", "Copes", "110k recall", "s", 10.5, 13.1, 7.2, 21.8, 102.3),
    ])
    block("kodus", "Kodus", "https://kodus.io/en/gpt-astra-vs-claude", [astra, opus], [
        ("coding", "CodeReviewBench", "CodeReviewBench · balanced · recall", "%", 58.8, 29.8),
        ("coding", "CodeReviewBench", "CodeReviewBench · balanced · precision", "%", 74.2, 75.3),
    ])
    # Keep only single estimates. Other models in this article have ranges across settings.
    block("coderabbit", "CodeRabbit", "https://www.coderabbit.ai/blog/gpt-6-3-astra-code-review",
          [astra, astra62], [
        ("coding", "CodeRabbit", "Code review · recall", "%", 68.8, 69.9),
        ("coding", "CodeRabbit", "Code review · precision", "%", 31.5, 12.2),
    ], effort={astra: "medium"})
    block("megalens", "MegaLens", "https://megalens.ai/blog/gemini-4-neon-code-review-speed", [neon], [
        ("coding", "MegaLens", "Code review · recall (16/27)", "%", 100 * 16 / 27),
        ("efficiency", "MegaLens", "Code review · median (14 PRs)", "min", 5.85),
    ])


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cache", type=Path, required=True)
    parser.add_argument("--date", type=datetime.date.fromisoformat, required=True)
    parser.add_argument("--offline", action="store_true")
    parser.add_argument("--output", type=Path, default=Path(__file__).parent.parent / "core/benchmark-data.json")
    args = parser.parse_args()
    args.cache.mkdir(parents=True, exist_ok=True)
    analysis()
    vals()
    livebench()
    epoch()
    cursor()
    reviewed()

    # Keep one metric per line so a reviewer can check the diff on refresh.
    panel = dict(asOf=args.date.isoformat(), models=MODELS, sources=SOURCES)
    metrics = ",\n".join("    " + json.dumps(r, ensure_ascii=False) for r in ROWS)
    args.output.write_text(json.dumps(panel, ensure_ascii=False, indent=2)[:-2] +
                           ',\n  "metrics": [\n' + metrics + '\n  ]\n}\n', encoding="utf-8")
    print(len(MODELS), "models,", len({s["name"] for s in SOURCES.values()}), "sources,",
          len({r["family"] for r in ROWS}), "families,", len(ROWS), "metrics,",
          sum(v is not None for r in ROWS for v in r["scores"]), "scores")
