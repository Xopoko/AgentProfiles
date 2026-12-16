// 2026-12-16. Only results for the named CLI. Never substitute a base model's
// scores for a local derivative, or extrapolate terminal scores to code review.
const opus = {
  terminal: { score: 65.8, effort: 'max' },
  sweep: { reward: 10.1 },
  rewrite: {
    cli: 'Claude Code 2.1.280', version: '3.15',
    url: 'https://vulcanbench.com/benchmarks/swe-v4-opus55-v315.html',
    opus48ReplyPct: [0, 6.4, 20.9, 32.4, 47.8],
    passed: [17, 23, 22, 22, 21], quality: [72.53, 77.32, 77.99, 79.98, 79.77],
    seconds: [822, 1116, 1284, 1242, 2250],
  },
};
const neon = {
  terminal: { score: 61.2, effort: 'xhigh' },
  sweep: { reward: 39, parallel: true },
  rewrite: {
    cli: 'Antigravity CLI 1.5.12', version: '3.32',
    url: 'https://vulcanbench.com/benchmarks/swe-v4-gemini4-neon-v332.html',
    passed: [17, 23, 23, 23], quality: [66.15, 67.87, 69.07, 68.69],
    seconds: [306, 354, 384, 606], judged: [22, 23, 23, 22],
  },
};

export const levels = ['low', 'medium', 'high', 'xhigh', 'max'];

export function family(model, agent) {
  return agent === 'antigravity'
    ? model?.replace(/^(gemini-4-neon)-(low|medium|high|xhigh)$/, '$1')
    : model;
}

export function benchmarks(model, agent) {
  const key = agent + '/' + family(model, agent);
  const data = key === 'claude-code/claude-opus-5-5' ? opus
    : key === 'antigravity/gemini-4-neon' ? neon
    : key === 'codex/gpt-6.3-astra' ? { terminal: { score: 68.2, effort: 'max' } }
    : null;
  if (!data) return null;
  return {
    asOf: '2026-12-16',
    terminal: { ...data.terminal, url: 'https://www.tbench.ai/?efforts=all' },
    ...(data.sweep && { sweep: { ...data.sweep, url: 'https://deepmind.google/models/model-cards/gemini-4-neon/' } }),
    ...(data.rewrite && { rewrite: { ...data.rewrite, n: 23, levels: levels.slice(0, data.rewrite.passed.length) } }),
  };
}

export function benchmarkHint(data, readOnly) {
  if (!data) return;
  const { terminal, sweep, rewrite } = data;
  if (readOnly && sweep) return `SWE-sweep reward ${sweep.reward}%${sweep.parallel ? ' (fan-out)' : ''}`;
  const tb = `TB4.1 ${terminal.effort} ${terminal.score}%`;
  if (!rewrite) return tb;
  return `${tb}, rewrite/23 ${rewrite.opus48ReplyPct ? 'LMHX+max' : 'LMHX'} ${rewrite.passed.join('/')}${rewrite.opus48ReplyPct ? ' (incl Opus4.8)' : ''}`;
}
