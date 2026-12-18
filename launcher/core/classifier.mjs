// Only the delegated text and the assigned tags are inputs. Custom tags match
// as whole phrases. Common English and Russian tags also accept action verbs.
const intents = [
  ['architecture', 'архитектура', / (?:architectur|архитектур|спроектиру)/u],
  ['debugging', 'отладка', / (?:debug|diagnos|troubleshoot|root cause|отлад|диагност|найди причину|выясни почему|исправь ошиб)/u],
  ['refactoring', 'рефакторинг', / (?:refactor|рефактор|отрефактор)/u],
  ['design', 'дизайн', / (?:design |дизайн|проектирован)/u],
  ['complex development', 'сложная разработка', / (?:implement |redesign|optimize |fix |write tests|разработай|реализуй|оптимизируй|исправь |добавь поддержку|напиши тест|добавь тест)/u],
  ['independent review', 'независимое ревью', / (?:review |audit |ревью|аудит|независимо провер|проверь независимо)/u],
  ['comparing options', 'сравнение вариантов', / (?:compare |comparison |сравни|сопостав|сверь )/u],
  ['documentation', 'документация', / (?:docs |document |documentation |readme |документац)/u],
  ['codebase overview', 'обзор кодовой базы', / (?:overview |summarize |обзор |обобщи |карту код)/u],
  ['running tests', 'запуск тестов', / (?:run|rerun|запусти|прогони|перезапусти) (?:\S+ ){0,4}(?:tests? |тест|проверк)| (?:npm test|swift test|pytest) /u],
  ['builds', 'сборка', / (?:build |compile |собери |скомпилируй |запусти сборк)/u],
  ['targeted search', 'точечный поиск', / (?:locate |find where |найди где |найди все |найди в |поиск )/u],
  ['mechanical edits', 'механические правки', / (?:rename |переименуй |замени все )/u],
  ['terminal', 'терминал', / (?:terminal |shell command |терминал|выполни команд)/u],
];
const patterns = new Map(intents.flatMap(([en, ru, pattern]) => [[en, pattern], [ru, pattern]]));
const normalize = text => text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}+#]+/gu, ' ').trim();

export function classifyTask(text, profiles) {
  return classifyTaskV1(text, profiles).model;
}

export function classifyTaskV1(text, profiles) {
  // Avoid treating paths like .build/… or checks reserved for the caller
  // as instructions to the worker.
  const positive = text.slice(0, 6000)
    .replace(/(^|\s)(?:\S*[/\\]|\.build\b)\S*/giu, '$1')
    .replace(/(^|[^\p{L}\p{N}])(?:не|без|no|not|never|without|don't|don’t|skip|avoid|i will|i'll|я сам[а]?)\s+[^,.;!?\n]*/giu, '$1');
  const task = ' ' + normalize(positive) + ' ';
  let best = 0;
  let leaders = [];
  let matched = new Set();
  for (const profile of profiles) {
    const signals = new Set();
    for (const raw of profile.tags) {
      const tag = normalize(raw);
      const pattern = patterns.get(tag);
      if (tag && (task.includes(' ' + tag + ' ') || pattern?.test(task))) signals.add(pattern ?? tag);
    }
    if (!signals.size || signals.size < best) continue;
    if (signals.size > best) {
      best = signals.size;
      leaders = [];
      matched = new Set();
    }
    leaders.push(profile.model);
    for (const signal of signals) {
      const name = intents.find(row => row[2] === signal)?.[0];
      matched.add(name?.replace(/ (\w)/g, (_, c) => c.toUpperCase()) ?? 'custom');
    }
  }
  return {
    model: leaders.length === 1 ? leaders[0] : null,
    reason: !best ? 'unknown' : leaders.length > 1 ? 'tie' : 'tags',
    signals: [...matched], leaders: leaders.slice(0, 8),
  };
}
