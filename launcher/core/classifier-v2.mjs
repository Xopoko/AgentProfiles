// Detect a deliverable before looking at the configured models. Signals are
// stable identifiers, never excerpts from the task or a user's private notes.
const skills = {
  translation: ['translation', 'translate', 'localization', 'localisation', 'localize', 'перевод', 'локализация', 'переводы'],
  translationEditing: ['translation editing', 'translation review', 'language qa', 'редактура перевода', 'проверка переводов'],
  debugging: ['debugging', 'отладка', 'диагностика'],
  architecture: ['architecture', 'архитектура'],
  design: ['design', 'дизайн'],
  refactoring: ['refactoring', 'рефакторинг'],
  complexDevelopment: ['complex development', 'сложная разработка', 'development', 'разработка'],
  independentReview: ['independent review', 'review', 'независимое ревью', 'ревью', 'независимая проверка'],
  comparingOptions: ['comparing options', 'сравнение вариантов'],
  documentation: ['documentation', 'документация'],
  codebaseOverview: ['codebase overview', 'обзор кодовой базы'],
  research: ['research', 'исследования', 'исследование'],
  targetedSearch: ['targeted search', 'точечный поиск', 'search', 'поиск', 'fast local search'],
  mechanicalEdits: ['mechanical edits', 'механические правки'],
  runningTests: ['running tests', 'запуск тестов', 'tests', 'тесты'],
  builds: ['builds', 'сборка'],
  terminal: ['terminal', 'терминал'],
};
const aliases = new Map(Object.entries(skills).flatMap(([key, tags]) => tags.map(tag => [tag, key])));
const normalize = s => s.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}+#]+/gu, ' ').trim();

function instructions(text) {
  // Keep sentence boundaries when paths disappear. A comma in a list of
  // prohibitions does not, by itself, introduce a new instruction.
  const positive = text.slice(0, 6000).normalize('NFKC').toLowerCase()
    .replace(/(^|\s)(?:\S*[/\\]|\.build\b)\S*/gu, token => token.replace(/[^,.;!?\n]/gu, ' '))
    .replace(/ (?:but |then |затем |но |после этого )/gu, '. ')
    .replace(/(^|[^\p{L}\p{N}])(?:без|without) [^,.;!?\n]*? (?=запусти |собери |переведи |исправь |проверь |run |translate |review )/gu, '$1')
    .replace(/(^|[^\p{L}\p{N}])(?:не|без|no|not|never|without|don't|don’t|skip|avoid|i will|i'll|i implement|я сам[а]?)\s+[^.;!?\n]*?(?=[.;!?\n]|,\s*(?:run|implement|fix|review|translate|build|add|check|write|запусти|собери|исправь|проверь|реализуй|переведи|добавь|напиши) |$)/gu, '$1');
  return ' ' + normalize(positive) + ' ';
}

function mathProblem(task) {
  if (/ (?:theorem|теорем|polynomial|многочлен|mathematical |математич|counterexample|контрпример|inequalit|неравенств|by induction |по индукции )/u.test(task)) return true;
  return / (?:реши (?:самостоятельную )?задачу |solve (?:the |a )?problem )/u.test(task)
    && / (?:равновероят|вероятност|probabilit|equally likely )/u.test(task);
}

function detect(task, readOnly) {
  const review = / (?:review |audit |ревью|аудит|независим\p{L}* (?:провер|взгляд|анализ)|проверь независимо)/u.test(task);
  const translation = / (?:translations? |locali[sz]ation |language qa |перевод|локализац)/u.test(task);
  const correction = / (?:fix |correct |исправь |поправь |устрани |отредактируй )/u.test(task);
  const write = !readOnly && !/ (?:read only |только чтение |только консультация )/u.test(task);
  const suggest = / (?:recommend|suggest|propose|предлож|порекомендуй|рекоменд)/u.test(task);
  const edit = write && correction && !suggest;

  // A review requesting a proposed fix is still a review. A request to
  // actually repair translated strings has a different deliverable.
  if (/ (?:translate |locali[sz]e |переведи |локализуй )/u.test(task)) return 'translation';
  if (translation && edit) return 'translationEditing';
  if (translation && (review || / (?:language qa |проверь |check )/u.test(task))) return 'independentReview';
  if (/^ (?:translation of |locali[sz]ation of |перевод |локализация )/u.test(task)) return 'translation';
  if (/ (?:debug|diagnos|troubleshoot|root cause|диагност|отлад|найди причин|выясни почему|причин\p{L}* (?:сбо|ошиб|паден)|ищи регресси)/u.test(task)
    || / (?:найди|ищи|проверь|find|investigate) (?:\S+ ){0,5}(?:ошибк|дефект|баг|регресс|затрат|утечк|bug |regression|leak |bottleneck)/u.test(task)) return 'debugging';
  if (write && / (?:refactor |рефактор|отрефактор)/u.test(task)) return 'refactoring';
  if (write && / (?:rename |replace all |переименуй |замени все )/u.test(task)) return 'mechanicalEdits';
  if (write && / (?:implement |optimize |redesign |write tests|add tests|add support |разработай|реализуй|оптимизируй|добавь поддержку|(?:напиши|добавь) (?:\S+ ){0,3}тест)/u.test(task)) return 'complexDevelopment';
  if (write && (/ (?:выполни|напиши|создай) (?:\S+ ){0,3}(?:модуль|движок|компонент|код|приложение) (?:и|с) (?:\S+ ){0,5}тест(?:ы|ами) /u.test(task)
    || / (?:write|create) (?:\S+ ){0,3}(?:module|engine|component|code|app) (?:and|with) (?:\S+ ){0,5}tests /u.test(task))) return 'complexDevelopment';
  if (edit) return / (?:bug|crash|ошиб|сбой|падени)/u.test(task) ? 'debugging' : 'complexDevelopment';
  if (review) return 'independentReview';
  if (/ (?:compare |comparison |сравни|сопостав|сверь )/u.test(task)) return 'comparingOptions';
  if (/ (?:architecture |архитектур|спроектиру)/u.test(task)) return 'architecture';
  if (/ (?:design |дизайн|проектирован)/u.test(task)) return 'design';
  if (/ (?:document |documentation |документац|(?:update|write|обнови|напиши) (?:\S+ ){0,2}(?:readme |docs ))/u.test(task)) return 'documentation';
  if (/ (?:overview |summarize |обзор |обобщи |карту код)/u.test(task)) return 'codebaseOverview';
  // An explicit proof of a mathematical claim can include a secondary check.
  // Otherwise let a request to run tests or build take priority over "prove".
  const proof = / (?:prove|докажи) \S/u.test(task);
  const math = mathProblem(task);
  if (/ (?:research |исследуй )/u.test(task) || (proof && math)) return 'research';
  if (/ (?:locate |find where |найди где |найди все |найди в |поиск |search )/u.test(task)) return 'targetedSearch';
  if (/ (?:run|rerun|запусти|прогони|перезапусти) (?:\S+ ){0,4}(?:tests? |тест|проверк)| (?:npm test|swift test|pytest) /u.test(task)) return 'runningTests';
  if (/ (?:build (?:the |project |app |only |and |$)|compile |собери |скомпилируй |запусти сборк)/u.test(task)) return 'builds';
  if (/ (?:terminal |shell command |терминал|выполни команд)/u.test(task)) return 'terminal';
  if (math) return 'research';
  if (proof && !/ (?:tests? |build |logs? |passes |works |тест|сборк|лог(?:и|ам|ах) |прохождени|работает |работоспособност)/u.test(task)) return 'research';
}

// Checked outcomes may break an otherwise exact tie. Unchecked completions,
// speed and the frequency with which a model was chosen are not quality votes.
function checkedWinner(leaders, checks) {
  if (!checks) return;
  const samples = leaders.map(model => checks(model));
  if (samples.some(s => s.passed + s.failed < 3)) return;
  const winner = samples.findIndex(s => s.failed === 0);
  if (winner >= 0 && samples.every((s, i) => i === winner || s.failed >= 2)) return leaders[winner];
}

export function classifyTaskV2(text, profiles, { readOnly = false, available, checks } = {}) {
  const task = instructions(text);
  const intent = detect(task, readOnly);
  // Allow a translation specialist to edit translations. A generic fix or
  // build mentioned in the task cannot stand in for the missing specialty.
  const candidates = [];
  for (const { model, tags } of profiles) {
    const known = new Set();
    let custom = false;
    for (const raw of tags) {
      if (typeof raw !== 'string') continue;
      const tag = normalize(raw);
      const skill = aliases.get(tag);
      if (skill) known.add(skill);
      else if (tag && task.includes(' ' + tag + ' ')) custom = true;
    }
    const exact = intent && known.has(intent);
    const related = intent === 'translationEditing' && known.has('translation');
    if (intent ? exact || related : custom) candidates.push({ model, score: (exact ? 2 : 0) + Number(custom) });
  }
  const signals = intent ? [intent] : candidates.length ? ['custom'] : [];
  if (!candidates.length) return { model: null, reason: intent ? 'unsupported' : 'unknown', signals };
  const eligible = available ? candidates.filter(p => available.has(p.model)) : candidates;
  if (!eligible.length) return { model: null, reason: 'unavailable', signals };
  const best = Math.max(...eligible.map(p => p.score));
  const leaders = eligible.filter(p => p.score === best).map(p => p.model);
  const model = leaders.length === 1 ? leaders[0] : checkedWinner(leaders, checks) ?? null;
  return { model, reason: !model ? 'tie' : leaders.length > 1 ? 'history' : 'tags', signals, leaders: leaders.slice(0, 8) };
}
