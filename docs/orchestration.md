# Оркестрация: схема, маршрут, состояние

Одна схема описывает всю систему: кто оркестрирует, какие исполнители берут задачи субагентов, в каком порядке и за чей счёт. Её правит окно «Оркестрация» (`app/`), читают мод Claude Code (`orchestrators/claude/subagents-on-codex`) и прослойка для Codex (`launcher/`). Пользователь видит только окно; файлы ниже — договор между частями.

## Части

- `launcher/core/` — общее ядро на Node (ESM, без сборки): чтение, проверка и запись схемы, начальная схема из нынешних настроек, каталог агентов и моделей, состояние (usage, ресеты, сервисы, работающие агенты), статистика по отчётам, применение настроек оркестраторов.
- `launcher/mcp.mjs` — MCP-сервер, через который оркестратор Codex запускает субагентов по той же схеме.
- `orchestrators/claude/subagents-on-codex` — мод Claude Code: маршрутизирует Agent, тиммейтов и `agent()` по схеме. Своя реализация на TypeScript, тот же договор.
- `app/` — окно на Electron и React: схема на нодах, мониторинг, статистика. Ядро вызывает из главного процесса.

## Файлы

Папка `~/.orchestration` (`ORCHESTRATION_HOME` её заменяет):

| Файл | Кто пишет | Что |
| --- | --- | --- |
| `scheme.json` | окно | схема, формат ниже |
| `usage.json` | мод, прослойка | когда кончился usage источника, попытки ресета |
| `claude-usage.json` | мод | usage подписки Claude, если мод его видит |
| `reports/<id>.md` | прослойка | отчёты агентов оркестратора Codex |

Мод по-прежнему пишет свои отчёты в `~/.claude/codex-subagents/reports`. Статистика читает обе папки.

Запись — целиком во временный файл и `rename`. `usage.json` меняют под блокировкой: файл `usage.json.lock` создаётся эксклюзивно, блокировка старше 10 секунд считается брошенной; внутри — прочитать, изменить, записать.

## scheme.json

```json
{
  "version": 2,
  "sources": [
    { "id": "openai-second", "kind": "subscription", "vendor": "openai", "name": "Second", "home": "C:\\Users\\me\\AppData\\Local\\ProfileStore\\codex-homes\\second", "resets": true },
    { "id": "openai-main", "kind": "subscription", "vendor": "openai", "name": "Main", "home": "C:\\Users\\me\\AppData\\Local\\ProfileStore\\codex-homes\\account-2" },
    { "id": "openai-own", "kind": "subscription", "vendor": "openai", "name": "Codex", "home": "C:\\Users\\me\\.codex" },
    { "id": "anthropic", "kind": "subscription", "vendor": "anthropic", "name": "Claude" },
    { "id": "google", "kind": "subscription", "vendor": "google", "name": "Google AI" },
    { "id": "github", "kind": "subscription", "vendor": "github", "name": "Copilot" },
    { "id": "strata", "kind": "local", "vendor": "strata", "name": "Strata", "url": "http://127.0.0.1:8081" },
    { "id": "openrouter", "kind": "api", "vendor": "openrouter", "name": "OpenRouter", "keyEnv": "OPENROUTER_API_KEY", "off": true }
  ],
  "orchestrators": [
    { "id": "claude", "agent": "claude-code", "source": "anthropic",
      "models": [ { "model": "claude-fable-5-2" }, { "model": "claude-opus-5-5" }, { "model": "claude-sonnet-5-5" }, { "model": "claude-haiku-5-5", "off": true } ] },
    { "id": "codex", "agent": "codex", "source": "openai-own",
      "models": [ { "model": "gpt-6.2-astra", "effort": "high" } ], "off": true }
  ],
  "subagents": {
    "enabled": true,
    "sandbox": "full-access",
    "levels": [
      { "id": "l1", "executors": [
        { "id": "codex-second", "agent": "codex", "source": "openai-second", "model": "gpt-6.2-sol", "effort": "xhigh", "clean": true },
        { "id": "codex-main", "agent": "codex", "source": "openai-main", "model": "gpt-6.2-sol", "effort": "xhigh", "clean": true }
      ] },
      { "id": "l2", "executors": [
        { "id": "agy", "agent": "antigravity", "source": "google", "model": "gemini-4-neon-high" },
        { "id": "copilot", "agent": "copilot", "source": "github", "model": "auto" }
      ] },
      { "id": "l3", "executors": [
        { "id": "qwen", "agent": "copilot", "source": "strata", "model": "qwen4" }
      ] },
      { "id": "l4", "executors": [
        { "id": "claude-writers", "agent": "claude-code", "source": "anthropic", "model": "claude-sonnet-5-5", "tasks": "writers" },
        { "id": "claude-local", "agent": "claude-code", "source": "strata", "model": "local", "tasks": "read-only" }
      ] }
    ]
  },
  "rules": {
    "guide": "Markdown: общие указания оркестратору о субагентах.",
    "models": [
      { "model": "gpt-6.1-terra", "effort": "medium", "when": "Всё, что только читает: поиск, Explore, пересказ, сверка." },
      { "model": "gpt-6.2-sol", "effort": "high", "when": "Пишет или правит код в нескольких местах, отлаживает, проектирует, ревью." }
    ]
  }
}
```

Все поля, кроме `version`, `id`, `agent`, `source`, `model`, необязательны. Неизвестные ключи читатели пропускают, окно сохраняет.

### Источники (`sources`)

Откуда берётся модель и чей usage тратится.

- `kind`: `subscription` (подписка, вход в CLI), `api` (ключ в переменной `keyEnv`; сам ключ в схеме не хранится), `local` (сервер на этой машине, `url`).
- `vendor`: `openai`, `anthropic`, `google`, `github`, `strata`, `ollama`, `openrouter` и другие.
- `home` — папка `CODEX_HOME` для подписок OpenAI. Один источник — один вход.
- `resets: true` — когда кончились все источники уровня, мод может потратить кредит ресета этого источника. **Аккаунт Main никогда не сбрасывается**, что бы ни стояло в схеме: ни источник с именем или id `main`, ни любой другой источник, вошедший в тот же аккаунт (сравнивается `chatgpt_account_id` из `auth.json`; без `Main` в схеме — аккаунт папки ProfileStore `account-2`). Источник, чей аккаунт не узнать, тоже не сбрасывается. Окно не даёт включить таким ресеты.
- `off: true` — источник выключен: исполнители на нём пропускаются.

### Исполнители и уровни (`subagents`)

Исполнитель — агент (CLI) + источник + модель по умолчанию. Уровни — группы исполнителей, сверху вниз; внутри уровня порядок тоже важен. Любой исполнитель может стоять на любом уровне.

Поля исполнителя:

- `agent`: `codex`, `antigravity`, `copilot`, `claude-code`, `opencode` (каталог ниже).
- `model`, `effort` — по умолчанию, когда задача их не называет. `model` у `claude-code` + `strata` — `local` (локальная модель через шлюз лимитов).
- `models` — какие модели исполнитель берёт по тегу `[model: …]`. Нет поля — только своя `model`. Исключения: `codex` без `model` берёт все модели аккаунта, `claude-code` с `anthropic` — любую модель Claude, `copilot` на локальном источнике — модели своего провайдера.
- `tasks`: `all` (по умолчанию), `writers` — только пишущие задачи, `read-only` — только читающие.
- `clean` — только для `codex`: чистый профиль без личных MCP и скиллов (как сейчас).
- `off: true` — стоит на месте пунктиром, в маршруте не участвует.

`enabled: false` выключает маршрутизацию: субагенты остаются на моделях оркестратора. `sandbox` — доступ пишущих агентов: `workspace-write`, `full-access`, `read-only`.

### Маршрут по уровням без `rules.selection`

Задача приходит с желаемой моделью (тег `[model: …]`, параметр `model` или ничего), effort и признаком «только чтение».

1. Исполнители выстраиваются в один список: уровень 1 сверху вниз, затем уровень 2 и так далее. Выключенные, исполнители на выключенном источнике и исполнители, чей `tasks` не подходит задаче, выпадают.
2. Модель названа: берётся первый исполнитель, который её даёт и чей источник не исчерпан; он работает на названной модели. Если все такие исполнители исчерпаны, задача идёт к следующему годному исполнителю **после первого, который давал эту модель**, на его модели по умолчанию.
3. Модель не названа: первый годный исполнитель на своей модели по умолчанию.
4. Кончился usage посреди работы — агент переезжает к следующему годному исполнителю, как сейчас мод переходит с Codex на запасные.
5. Никого не осталось — ошибка с перечнем, кто когда освободится.

Синонимы моделей: `sonnet`, `opus`, `fable`, `haiku` → `claude-<имя>-<версия>` из каталога; `local` → локальная модель через шлюз; `qwen4` — модель Strata. Effort подгоняется под то, что поддерживает модель (как сейчас).

### Оркестраторы (`orchestrators`)

Оркестратор — тот, с кем разговаривает пользователь. Их может быть несколько; все раздают задачи по одним уровням.

- `claude` (`agent: claude-code`): `models` — основная модель и цепочка на случай лимита. Первая включённая — модель Claude Code (`model` в `~/.claude/settings.json`), весь включённый список — цепочка мода (бывший `CODEX_SUBAGENTS_CLAUDE_CHAIN`).
- `codex` (`agent: codex`): первая модель и её effort — `model` и `model_reasoning_effort` в `~/.codex/config.toml`. `off: false` — в этот же файл добавлен управляемый блок с MCP-сервером `launcher/mcp.mjs`, `off: true` — блок убран. Цепочки моделей у Codex нет.

Эти файлы меняет ядро (`applyOrchestrators`), когда окно сохраняет схему: только перечисленные ключи и свой блок между метками, остальное не трогает.

### Правила (`rules`)

- `guide` — общие указания оркестратору: как ставить задачи субагентам, что проверять за ними.
- `models` — когда брать какую модель и с каким effort.

В режиме уровней ведущий агент получает общие указания и правила доступных моделей. При включённом выборе по профилям вместо списка `rules.models` используются профили. Общие указания сохраняются.

### Автовыбор по профилям

Пример поля `rules.selection` для двух настроенных моделей.

```json
{
  "mode": "lead",
  "useNotes": true,
  "fallback": "gpt-6.3-astra",
  "models": [
    { "model": "gpt-6.3-astra", "tags": ["код", "тесты"], "strong": "Изменения в нескольких файлах" },
    { "model": "claude-opus-5-5", "tags": ["сюжет", "режиссура"], "avoid": "Массовый разбор логов" }
  ]
}
```

- В режиме `lead` ведущий агент сопоставляет поручение с тегами и заметками. Claude Code передаёт рекомендацию через `[route-model: …]`, `[route-tags: …]` и `[route-reason: …]`. Codex читает варианты через `agent_models`.
- В режиме `local` уже загруженная модель Strata получает до 6000 символов поручения и перечень кандидатов. Разрешён только локальный адрес. При ошибке или тайм-ауте выбор продолжится с запасной модели.
- В режиме `priority` используется порядок профилей. Для автоматических режимов без совпадения предусмотрен `fallback`.
- На модель можно задать до 32 свободных тегов по 64 символа и две заметки по 2000 символов. При `useNotes: false` остаются только теги. Порядок в `models` задаёт приоритет. Карточка без исполнителя остаётся в каталоге и сама по себе запусков не добавляет.
- Для каждой модели проверяются настроенные исполнители в порядке уровней. Выключенные источники, неподходящие права, недоступные сервисы и известные исчерпанные лимиты исключаются. Перед переходом к другой модели проверяются остальные аккаунты этой модели.
- Явный запрос через `[model: …]` или `agent_start.model` сохраняет указанную модель. В Codex замену можно отдельно разрешить параметром `allow_model_fallback`. Если модели нет ни на одной карточке, мод предупреждает и выбирает модель как для задачи без тега.
- Возврат к прежним правилам перемещает настройки в `rules.savedSelection`. Новое включение выбора восстанавливает теги, приоритеты и заметки.

### Личный резерв

Поле источника `reservePercent` от 0 до 100 задаёт долю для личной работы. При остатке не выше порога новые задачи переходят дальше. Уже запущенные задачи продолжают работу. Для подтверждённых входов в один аккаунт действует наибольший из их порогов.

Окно сохраняет в `~/.orchestration/reserve.json` время проверки, остатки по окнам, время сброса и сведения для сопоставления аккаунтов. Показания действуют две минуты и теряют силу при сбросе окна. При положительном резерве и отсутствии свежих данных источник пропускается. При нулевом резерве неизвестный остаток сам по себе запуску не мешает.

## usage.json

```json
{
  "sources": {
    "openai-second": { "exhaustedUntil": 1797515176000, "lastResetAttempt": { "at": 1796910359755, "outcome": "reset" } }
  },
  "models": {
    "claude-fable-5-2": { "exhaustedUntil": 1797199046000 },
    "antigravity:gemini": { "exhaustedUntil": 1797199046000 }
  }
}
```

Время — миллисекунды Unix. В `models` хранятся лимиты отдельных моделей Claude и двух независимых групп Antigravity (`antigravity:gemini` и `antigravity:claude-gpt`). Ранее записанный лимит всего источника продолжает действовать до сброса. При первом запуске мод переносит сюда `~/.claude/codex-subagents/accounts.json` и `claude-limits.json` (имена аккаунтов → id источников).

Отметку `exhaustedUntil` источника Codex снимают досрочно, когда живые лимиты показывают сброс: каждое окно занято меньше чем на 90% и ни одно не кончается в отмеченное время (отметку ставят на конец окна). Ядро сверяет отметки при каждом `status()` и перед каждым агентом моста, мод — раз в 10 минут, начиная с первой встречи с отметкой. Снимается только та отметка, которую видели: новую, записанную за это время другим процессом, никто не трогает.

## Отчёты агентов

Формат отчётов мода (`# <Агент> subagent <id>`, затем строки `- Поле: значение`, разделы `## Task`, `## Answer`). Новые поля: `- Executor: <id>`, `- Source: <id>`, `- Level: <номер с 1>`, `- Orchestrator: claude|codex`, `- Started: <ISO>`. Поля `Read only`, `Finished` и `Routing` отражают права, завершение и ход выбора. В `Routing` хранятся данные рекомендации (`selection`) и события (`events`). История возвращает до 100 последних записей периода в `recentRuns`. Старые отчёты читаются без реконструкции недостающих причин.

## Ядро: что отдаёт окну

`launcher/core/index.mjs` экспортирует:

- `loadScheme()` → `{ scheme, source: 'file' | 'seed', problems: string[], etag }`. Нет файла — начальная схема из нынешних настроек (`seedScheme`), `etag: 'none'`.
- `saveScheme(scheme, etag)` → `{ status: 200 | 400 | 409, … }`: 400 с `problems`, 409 со свежей схемой, если файл менялся; при 200 — запись файла и `applyOrchestrators`.
- `seedScheme()` — схема из `CODEX_SUBAGENTS_*` (окружение, `~/.claude/settings.json`, реестр Windows), найденных папок ProfileStore и раздела «Сабагенты» в `~/.claude/CLAUDE.md` (правила).
- `catalog()` → `{ agents, models, sources }`: что установлено (путь, версия), какие модели у какого агента на каком источнике, найденные источники (папки ProfileStore, `~/.codex`, Strata, Ollama — только если уже слушает порт, сам сервер не запускать).
- `status()` → состояние для схемы и мониторинга:

```json
{
  "at": "2026-12-11T12:00:00Z",
  "sources": {
    "openai-second": { "ok": true, "plan": "Plus", "windows": [ { "name": "week", "usedPercent": 99, "resetsAt": "2026-12-17T14:46:00Z" } ], "resetCredits": 0, "exhaustedUntil": null },
    "google": { "ok": true, "windows": [ { "name": "5h", "usedPercent": 5, "resetsAt": "…" }, { "name": "week", "usedPercent": 23, "resetsAt": "…" } ] },
    "strata": { "ok": true, "model": "local-model-35b", "family": "qwen4" }
  },
  "services": { "gateway": { "up": false }, "strata": { "up": true } },
  "running": [ { "id": "a1b2", "orchestrator": "claude", "executor": "codex-second", "agent": "codex", "model": "gpt-6.2-sol", "task": "…", "cwd": "…", "startedAt": "…" } ]
}
```

Окна usage: `5h`, `week`, `month`. Источник, чей usage не узнать, — `{ "ok": false, "error": "…" }`. Пробы кэшируются минуту, медленные идут параллельно, ни одна не ждёт дольше 15 секунд.

- `checkUpdates()` → для `codex`, `claude-code`, `copilot`, `antigravity`: `{ installed, available, via: 'npm' | 'self', current, latest, note? }`. Установленные из npm сверяются с `npm view <пакет> version`, Copilot — с `copilot version`, Antigravity обновляется сам и отдаёт итог своей последней попытки. Кэш — час.
- `updateAgent(id)` → `{ ok, output?, error? }`: `npm install -g <пакет>@latest` для npm, `<cli> update` для остальных, без окон; после — сброс кэшей каталога и проверки.
- `history({ days })` → статистика по отчётам: число агентов по дням, исполнителям, агентам и моделям, завершённые и упавшие, длительность, переезды на запасные, ресеты.

## Оркестратор Codex

`launcher/mcp.mjs` — MCP-сервер в `~/.codex/config.toml` (управляемый блок, его ставит и убирает переключатель «Подключён»). Инструменты:

- `agent_models` {read_only?} возвращает варианты на момент запроса с учётом доступа к файлам.
- `agent_start` {task, name?, model?, effort?, profile?, read_only?, cwd?, allow_model_fallback?, alternative_models?, matched_tags?, selection_reason?} — запускает агента в фоне по маршруту выше и сразу отвечает, кто и на чём его взял.
- `agent_wait` {ids?, mode?: all|any, timeout_sec?} — ждёт и отдаёт ответы.
- `agent_message` {id, message} — продолжение того же агента.
- `agent_list`, `agent_stop`.

Первая строка описания сервера (Codex показывает модели только её) называет инструменты и модели; дальше — `rules.guide` и правила моделей. Дочерние агенты получают `ORCHESTRATION_DEPTH=1`, и в них сервер не даёт инструментов. Кредиты ресета прослойка не тратит.
