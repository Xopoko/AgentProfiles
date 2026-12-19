# Public model comparisons

The desktop inspector and Smart share a dated [data file](../core/benchmark-data.json) and [calculation](../core/benchmark-profile.mjs). Both work offline. Changing the queue, looking at a result or launching a task never contacts a benchmark site. The data contains no user accounts, prompts or local reports.

The 2026-12-19 snapshot includes **1,785 observations** for 15 model IDs from 16 publishers. It groups 217 metrics into 105 families, including reference material. Multiple releases, efforts and component scores can belong to one family. Coverage varies by model. The comparison set includes only the panel models with results in that row, regardless of which accounts are configured.

## Reading the results

1. Match the exact model ID. Antigravity's Neon effort suffix identifies a run setting. Unknown aliases, versions and local derivatives receive no inferred scores.
2. Within each comparable metric, count how many other models scored lower and add half a point for each tie. Divide by the number of peers. With three peers, one win and one tie give 50%. Missing data contributes nothing. Fewer than four measured models makes the row reference-only.
3. For each area, take the median across metrics of the same family and publisher, then across publishers in that family, then across families. Round once at the end. This keeps several CursorBench effort levels from giving it several votes. A bar measures relative standing within this panel. It cannot predict a task's success probability.
4. Smart uses areas with at least three eligible families and two publishers. At most two areas scoring 70 or higher get a `+`. At most one scoring 30 or lower gets a `-`. These are advisory thresholds. The detailed catalog gives the date, median share of peers beaten and number of families used per area. User guidance and local experience take priority. Smart leaves tags, permissions, model order and account routing unchanged.

Raw scores remain visible. Numbers labeled for reference include author examples, vendor comparisons, published indices, LiveBench component scores, style, cost and timing. For ranked rows, higher is better. Efforts, tools, evaluation dates and test populations can differ. Different publishers may use the same underlying tests. Small differences in ranks are weak evidence.

## Provenance

Each metric references a source key. Score arrays, per-model URLs and optional effort arrays use the order in `models`. A null cell means unavailable. The UI shows the publisher and copies the source URL. Hover over the copy button for the date, URL and archive filename where applicable.

- The collector reads [Artificial Analysis](https://artificialanalysis.ai/models/gpt-6-3-astra), [Vals AI](https://www.vals.ai/models/openai_gpt-6.3-astra), [CursorBench](https://cursor.com/cursorbench), and the [LiveBench 2.0 table](https://livebench.ai/data/20261216/table.csv) and [breakdown](https://livebench.ai/data/20261216/breakdown.json). The two LiveBench files count as one publisher.
- Epoch AI, [Capabilities & benchmarking](https://epoch.ai/benchmarks), [data archive](https://epoch.ai/data/benchmark_data.zip), [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). The selection includes Epoch evaluations and external tables distributed in that archive. We select exact versions at the highest reported effort available per test, convert fractions to percentages, round scores and assign task areas. Original points stay in points. The archive counts as one publisher.
- Reviewed tables include [SWE-rebench](https://swe-rebench.com/) for the July–November 2026 window and [Zapier](https://zapier.com/benchmarks/gpt6_3-astra-report). Vendor reports come from [OpenAI](https://openai.com/index/introducing-gpt-6-3-astra/), [Anthropic](https://www.anthropic.com/news/claude-opus-5-5), [Google DeepMind](https://deepmind.google/models/model-cards/gemini-4-neon/) and [Qwen](https://huggingface.co/Qwen/Qwen4-35B-A3B).
- Smaller studies include [Harbor HF Jobs](https://github.com/NielsRogge/harbor-hf-jobs/blob/main/docs/ple-results.md), [Flavio Copes](https://flaviocopes.com/gpt-6-3-astra/), [Kodus](https://kodus.io/en/gpt-astra-vs-claude), [CodeRabbit](https://www.coderabbit.ai/blog/gpt-6-3-astra-code-review) and [MegaLens](https://megalens.ai/blog/gemini-4-neon-code-review-speed). PLE mean rewards are scaled to 100. Code review runs with different issue sets remain separate.

## Refreshing the snapshot

From the repository root with [uv](https://docs.astral.sh/uv/) installed, choose a fresh cache directory outside the checkout for each new collection.

```sh
cache="$(mktemp -d)"
uv run launcher/benchmarks/collect.py --cache "$cache" --date "$(date -u +%F)"
git diff -- launcher/core/benchmark-data.json
node --test launcher/test/benchmark-profile.test.mjs
```

Use the same cache and date with `--offline` to reproduce a collection. Use `--output PATH` to preview a candidate file. The collector downloads public HTML and data files only when run explicitly.

Check for changed model identities, missing rows, units, versions, duplicate studies and licensing before shipping. Update the pinned LiveBench release as a pair. Recheck the dated `reviewed()` entries against their linked reports before moving their dates. Keep the same family ID for related tests. Add a new metric as reference-only until its scale and comparability are established. Rebuild the desktop app and start a fresh MCP process to load a new dataset.
