// Same filters for an entire report period and for the live rows in the renderer.
export const ISSUE_STATUSES = ['failed', 'blocked', 'cutOff', 'abandoned'];
export const isIssue = run => ISSUE_STATUSES.includes(run.status);

export function termMatcher(query) {
  const words = query.normalize('NFKC').toLowerCase().split(/\s+/).filter(Boolean);
  return fields => {
    const text = fields.filter(Boolean).join('\n').normalize('NFKC').toLowerCase();
    return words.every(word => text.includes(word));
  };
}

export function runMatcher({ query = '', sources = {}, models = {} } = {}, identity = run => run) {
  if (!query.trim()) return () => true;
  const match = termMatcher(query);
  return run => {
    const { executor, agent, model, source, status } = identity(run);
    const bare = agent === 'copilot' && model?.includes('/') ? model.slice(model.indexOf('/') + 1) : model;
    return match([
      run.id, run.name, run.task, run.cwd, run.orchestrator, executor, agent, model, run.account,
      source, run.threadId !== 'not started yet' && run.threadId, run.parentThreadId, run.effort, status, run.files,
      Object.hasOwn(sources, source) && sources[source],
      Object.hasOwn(models, model) ? models[model] : Object.hasOwn(models, bare) && models[bare],
    ]);
  };
}
