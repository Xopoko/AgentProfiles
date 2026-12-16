function Outcomes({ label, stats }) {
  if (!stats?.n) return null;
  const { n, blocked, failed, p50s, session, effort } = stats;
  return (
    <div className="ms-group">
      <strong>{label} · {n}</strong>
      {p50s != null && <span>Медиана {p50s} с</span>}
      <small>Блокировки {blocked} · Ошибки {failed} · Повторы {session?.reused?.n ?? 0}</small>
      {Object.keys(effort).length > 1 && (
        <small>{Object.entries(effort).map(([level, row]) => `${level} × ${row.n}`).join(' · ')}</small>
      )}
    </div>
  );
}

export function ModelStats({ data }) {
  if (!data) return null;
  const { read, write, benchmarks, calibration } = data;
  const { terminal, sweep, rewrite } = benchmarks ?? {};
  return (
    <details className="ms" data-testid="model-stats">
      <summary>История и бенчмарки</summary>
      <Outcomes label="Чтение" stats={read} />
      <Outcomes label="Запись" stats={write} />
      <p>{read.n + write.n ? 'За 30 дней, до 200 отчётов. Медиана по завершённым задачам. Завершение не гарантирует правильность.' : 'За 30 дней нет данных о запусках.'}</p>
      {calibration && (
        <div className="ms-group">
          <strong>ExampleApp · {calibration.effort}</strong>
          <small>Тесты × 3 · медиана {calibration.testSeconds} с</small>
          <small>Правка с тестами × 1 · {calibration.editSeconds} с</small>
        </div>
      )}
      {terminal && <p title={terminal.url}>Terminal-Bench 4.1 · {terminal.score}% ({terminal.effort})</p>}
      {sweep && <p title={sweep.url}>SWE-sweep · {sweep.reward}%{sweep.parallel && ' с параллельным поиском'}</p>}
      {rewrite && (
        <>
          <table>
            <caption title={rewrite.url}>VulcanBench · Frontier v4</caption>
            <thead><tr><th>Effort</th><th>Прошли</th><th>Код</th><th>Мин</th></tr></thead>
            <tbody>{rewrite.levels.map((level, i) => (
              <tr key={level}>
                <td>{level}</td><td>{rewrite.passed[i]}/{rewrite.n}</td>
                <td>{rewrite.quality[i].toFixed(1)}</td><td>{(rewrite.seconds[i] / 60).toFixed(1)}</td>
              </tr>
            ))}</tbody>
          </table>
          <p>{rewrite.cli} · {benchmarks.asOf}</p>
          {rewrite.opus48ReplyPct && <p>До 47,8% ответов дал Opus 4.8.</p>}
          {rewrite.judged && <p>Для low и xhigh оценили код 22 из 23 решений.</p>}
        </>
      )}
      {!benchmarks && <p>Для этой модели и CLI нет сопоставимых публичных замеров.</p>}
    </details>
  );
}
