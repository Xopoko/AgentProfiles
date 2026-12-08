# Сборка профилей

Рендерер работает с Python 3.11 и новее. Команды запускаются из корня репозитория.

```powershell
python render/agentprofiles.py build
python render/agentprofiles.py install-codex --home "C:\path\to\codex-home" --role subagent --dry-run
python render/agentprofiles.py install-codex --home "C:\path\to\codex-home" --role subagent
python render/agentprofiles.py install-claude
```

`build` собирает оба маркетплейса `agentprofiles-packs` в `build/marketplace`. У каждой CLI свой каталог плагина. Установщики пересобирают маркетплейс из текущего содержимого пака. `--dry-run` выводит команды и настройки без записи файлов.

## Исходники

Профиль `profiles/<имя>.toml` содержит только массив `packs`. У `standard` массив пустой. `game-creating` подключает одноимённый пак.

В `packs/<имя>/pack.toml` заданы `name`, `version`, `description`, массив `[[sources]]` и таблица `[mcp_servers]`. Каждый источник задаёт `id`, список CLI `clients` и список каталогов `skills`. Скиллы копируются из `skills/<id>/<имя>/`. Поля `url` и `commit` закрепляют внешние исходники. `origin` обозначает локальный источник.

Содержимое `shared/` и каталога соответствующей CLI копируется в корень её плагина. Так обе сборки получают CLI DreamFX, а Claude получает свой хук. Лицензии внешних источников находятся в `licenses/`. MCP в манифесте задаётся через `transport = "http"` и `url`. Внешние репозитории в `vendor/` служат кэшем исходников для ревью и обновлений. Сборка использует файлы из `packs/`.

## Codex

`install-codex` выполняет `codex plugin marketplace add` и `codex plugin add` с указанным `CODEX_HOME`. Повторный `plugin add` обновляет локальный кэш даже при той же версии плагина. В основном `config.toml` сохраняются регистрация маркетплейса и `enabled = false` для паков. Остальной текст, комментарии и переводы строк сохраняются. После установки профиль загружается командой `codex -p game-creating` с тем же `CODEX_HOME`.

- `--role personal` включает паки профиля поверх пользовательской конфигурации.
- `--role subagent` отключает остальные плагины из `config.toml` и `plugins/cache`, остальные MCP из основного конфига и пользовательские скиллы из `<home>/skills` и `~/.agents/skills`. Если в основном конфиге уже указан MCP с именем сервера пака, профиль включает эту запись. Она может переопределять адрес плагина.
- Скиллы в `<home>/skills/.system` остаются в ведении Codex. Он может создавать этот каталог при запуске. Настройки скиллов проекта применяются обычным способом.
- `standard.config.toml` не требуется. Запуск без `-p` использует основной конфиг и правила базового слоя вызывающей стороны.

## Claude Code

`install-claude` печатает команды регистрации маркетплейса и установки. Он записывает `build/claude/<имя>.settings.json` с ключами `<пак>@agentprofiles-packs` в `enabledPlugins`. После выполнения напечатанных команд профиль выбирается через `claude --settings build/claude/game-creating.settings.json`. Для `standard` используйте `build/claude/standard.settings.json`.

Установлено 2026-12-08: маркетплейс `agentprofiles-packs` из `build/marketplace`, плагин `game-creating@agentprofiles-packs` глобально выключен и включён в `D:\Examples\Games\.claude\settings.json`. Claude Code читает настройки проекта только из рабочей папки сессии, поэтому пак есть у сессий, открытых в `D:\Examples\Games`, а у сессий в `D:\Examples\Games\ExampleGame` его нет. Проверено в `D:\Examples\Games`: 39 скиллов пака, хук `SessionStart` завершается с кодом 0, `unreal-mcp` подключается, когда запущен редактор. Плагин читается прямо из `build/marketplace`: после очистки `build/` его нужно собрать заново (`build`).

Git Bash нужен для хука `SessionStart`. На этой машине он установлен в `C:\Program Files\Git\bin\bash.exe`. Claude Code может получить этот путь через `CLAUDE_CODE_GIT_BASH_PATH`.

## Game Creating

Пак рассчитан на Unreal Engine 5.8. Текущий проект — `D:\Examples\Games\ExampleGame` с UE 5.8.4.

| Источник | Claude Code | Codex |
| --- | ---: | ---: |
| Epic Games | 3 | 0 |
| Oleg Soroko | 0 | 1 |
| QuodSoler | 31 | 31 |
| DreamFX | 4 | 4 |
| Локальные скиллы по геймдизайну | 1 | 2 |
| **Всего** | **39** | **38** |

Два upstream-скилла `unreal-mcp` получили имена `epic-unreal-mcp` и `oleg-unreal-mcp`. У локального `book-art-of-game-design-skill` есть отдельная версия для каждой CLI.

Обе сборки объявляют `unreal-mcp` по HTTP на `http://127.0.0.1:8000/mcp`. В редакторе включаются Unreal MCP и нужные toolsets для PCG и Niagara либо All Toolsets. Агентам, которые строят PCG или Niagara через MCP, нужен свой запущенный редактор. Для параллельных редакторов назначьте каждому свой порт через настройки Unreal или `-ModelContextProtocolPort=<порт>`. Направьте каждый сеанс в его редактор. Для Codex можно передать `-c mcp_servers.unreal-mcp.url=http://127.0.0.1:8101/mcp`. Для другого адреса по умолчанию поменяйте `url` в манифесте пака и пересоберите его. [Документация Unreal MCP для 5.8](https://dev.epicgames.com/documentation/unreal-engine/unreal-mcp-in-unreal-editor?application_version=5.8)

Скиллы DreamFX используют `.skill/dfx.ps1` и импортируемый им `.skill/dfx-lib.ps1` из каталога плагина CLI. Команды запускаются из проекта с установленным Unreal-плагином DreamFX. Документация в скиллах ссылается на закреплённый upstream.

## Проверка исполняемых компонентов

- **Epic Games.** `hooks/unreal-context.sh` на `SessionStart` ищет вверх по дереву `.uproject` или `GenerateProjectFiles.*`. Он проверяет наличие `.mcp.json`, печатает краткий JSON-контекст и может писать отладочный вывод в stderr. Хук работает с именами файлов и каталогов. Записей в проект или сетевых запросов в нём нет. В паке путь к скрипту заключён в кавычки и явно указан shell Bash. В справочных материалах есть команды для отдельной установки прокси Unreal MCP и загрузки Python-компонентов в редакторе. Они запускаются вручную.
- **Oleg Soroko.** Необязательный upstream-хук запускает `unreal_context.py` через PowerShell и Python. Он читает рабочую папку из JSON stdin, ищет признаки UE и читает локальный `.codex/config.toml` для обнаружения Unreal MCP. Он выдаёт JSON-контекст. В пак включён скилл, а хук остаётся в upstream. `.mcp.json` объявляет нативный loopback HTTP без команды запуска. Скилл также описывает работу с уже настроенным Python bridge.
- **QuodSoler.** В репозитории Markdown-скиллы и справочники. Хуков, MCP-конфига и исполняемых файлов нет. README предлагает внешние установщики `npx skills` и SkillKit.
- **DreamFX.** `dfx.ps1` разыскивает `.uproject` и движок через конфигурацию проекта, реестр Windows или манифест Epic Launcher. Скрипт запускает `UnrealEditor-Cmd.exe` с командами DreamFX, обрабатывает журнал и использует Git для классификации ассетов. Команды записи могут создать и перезаписать ассеты. `-CleanNew` может удалить новые незатреканные или игнорируемые ассеты. `dfx-lib.ps1` содержит вспомогательные функции диагностики, разбора результата и определения версий. В этих двух скриптах нет прямых сетевых запросов.
- **Дополнительный код DreamFX в upstream.** `ci.ps1` запускает проверки и регрессии, `close-round.ps1` пересобирает ассеты и проверяет зеркала с corpus, `gen-diagnostics.ps1` и `gen-knowledge.ps1` обновляют диагностику, шпаргалку и фикстуры, `sync-skills.ps1` публикует скиллы в проект. `l3_equivalence.py` сравнивает результаты симуляции. `Tests/Tools` проверяет драйвер и Python-компаратор. `Tools/TestHost/New-DreamFXTestHost.ps1` готовит изолированный проект и Git worktree. Код C++ и правила сборки C# принадлежат плагину Unreal. GitHub Actions загружают `dreamdocs`, проверяют документацию, оповещают сайт через GitHub API и переводят материалы через настроенный API с возможной публикацией PR. Проверка knowledge запускает локальные генераторы. Эти компоненты остаются в upstream.
- **Локальный Codex-скилл по механикам.** `scripts/print_shop.py` моделирует три стратегии инвестирования, используя локальный генератор псевдослучайных чисел, и печатает статистику.
