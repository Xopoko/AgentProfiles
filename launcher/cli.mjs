#!/usr/bin/env node
import { catalog, createAnalyticsReader, history, loadScheme, status } from './core/index.mjs';
import { AgentManager } from './runners/index.mjs';

function usage(help = false) {
  (help ? process.stdout : process.stderr).write(
    [
      'Usage:',
      '  node cli.mjs scheme',
      '  node cli.mjs status',
      '  node cli.mjs catalog',
      '  node cli.mjs history [--days N]',
      '  node cli.mjs analytics',
      '  node cli.mjs run --task "..." [--model M] [--effort E] [--profile P] [--name N] [--read-only] [--cwd DIR]',
      '',
    ].join('\n'),
  );
  process.exitCode = help ? 0 : 1;
}

function parseRunArgs(args) {
  const opts = {
    task: undefined,
    model: undefined,
    effort: undefined,
    profile: undefined,
    name: undefined,
    read_only: false,
    cwd: undefined,
  };

  const takeValue = (flag, i) => {
    if (args[i + 1] === undefined) {
      throw new Error(`Missing value for ${flag}`);
    }
    return args[i + 1];
  };

  for (let i = 1; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--task') {
      opts.task = takeValue(arg, i++);
    } else if (arg.startsWith('--task=')) {
      opts.task = arg.slice('--task='.length);
    } else if (arg === '--model') {
      opts.model = takeValue(arg, i++);
    } else if (arg.startsWith('--model=')) {
      opts.model = arg.slice('--model='.length);
    } else if (arg === '--effort') {
      opts.effort = takeValue(arg, i++);
    } else if (arg.startsWith('--effort=')) {
      opts.effort = arg.slice('--effort='.length);
    } else if (arg === '--profile') {
      opts.profile = takeValue(arg, i++);
    } else if (arg.startsWith('--profile=')) {
      opts.profile = arg.slice('--profile='.length);
    } else if (arg === '--name') {
      opts.name = takeValue(arg, i++);
    } else if (arg.startsWith('--name=')) {
      opts.name = arg.slice('--name='.length);
    } else if (arg === '--cwd') {
      opts.cwd = takeValue(arg, i++);
    } else if (arg.startsWith('--cwd=')) {
      opts.cwd = arg.slice('--cwd='.length);
    } else if (arg === '--read-only' || arg === '--read_only') {
      opts.read_only = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (!opts.task || !opts.task.trim()) {
    throw new Error('Option --task is required.');
  }
  return opts;
}

async function main() {
  const args = process.argv.slice(2);
  const command = args[0];

  if (!command || command === '-h' || command === '--help') {
    usage(Boolean(command));
    return;
  }

  let output;
  if (command === 'scheme') {
    output = await loadScheme();
  } else if (command === 'status') {
    output = await status();
  } else if (command === 'catalog') {
    output = await catalog();
  } else if (command === 'run') {
    let runOpts;
    try {
      runOpts = parseRunArgs(args);
    } catch (err) {
      process.stderr.write(`${err.message}\n`);
      usage();
      return;
    }
    const manager = new AgentManager({ orchestrator: 'codex', defaultCwd: process.cwd() });
    output = await manager.runOnce(runOpts);
    if (output?.status === 'failed' || output?.status === 'cut off') {
      process.exitCode = 1;
    }
  } else if (command === 'history') {
    let days = 7;
    for (let i = 1; i < args.length; i++) {
      const arg = args[i];
      if (arg === '--days' && args[i + 1] !== undefined) {
        const parsed = Number(args[++i]);
        if (!Number.isFinite(parsed) || parsed < 0) {
          process.stderr.write(`Invalid --days value: ${args[i]}\n`);
          process.exitCode = 1;
          return;
        }
        days = parsed === 0 ? null : parsed;
      } else if (arg.startsWith('--days=')) {
        const raw = arg.slice('--days='.length);
        const parsed = Number(raw);
        if (!Number.isFinite(parsed) || parsed < 0) {
          process.stderr.write(`Invalid --days value: ${raw}\n`);
          process.exitCode = 1;
          return;
        }
        days = parsed === 0 ? null : parsed;
      } else {
        process.stderr.write(`Unknown argument: ${arg}\n`);
        usage();
        return;
      }
    }
    output = await history({ days });
  } else if (command === 'analytics') {
    const readAnalytics = createAnalyticsReader();
    output = await readAnalytics();
  } else {
    process.stderr.write(`Unknown command: ${command}\n`);
    usage();
    return;
  }

  process.stdout.write(JSON.stringify(output, null, 2) + '\n');
}

main().catch((err) => {
  process.stderr.write(`${err instanceof Error ? err.stack || err.message : String(err)}\n`);
  process.exitCode = 1;
});
