<div align="center">

# claude-gemini-helper

**Claude Code — ведущий разработчик, Gemini — младший: рутина уходит в квоту Google AI Pro, а Claude держит основу и проверяет всё.**

![Claude Code](https://img.shields.io/badge/Claude%20Code-MCP-D97757)
![Gemini](https://img.shields.io/badge/Gemini-Antigravity%20CLI-4285F4)
![Node](https://img.shields.io/badge/node-%3E%3D18-339933?logo=node.js&logoColor=white)
![License](https://img.shields.io/badge/license-MIT-green)

[English version](README.md)

</div>

---

MCP-сервер и набор skills для Claude Code: Claude отдаёт Gemini через Antigravity CLI (`agy`)
**длинную, механическую, недорогую в ошибке** работу, а потом проверяет и вливает результат. Claude
сам решает, что отдать, пишет короткое задание, параллельно делает сложную часть и проверяет сделанное
Gemini до того, как оно попадёт в проект.

```
 вы ──▶ Claude Code ──── архитектура, логика, баги, ревью ─────────────────▶ ваш проект
              │                                                        ▲
              │ agy_run(задание, папка)          agy_result()          │ Claude проверяет
              ▼                                                        │ и переносит
         MCP-сервер ──▶ agy -p "…" ──▶ Gemini ──▶ ~/gemini-work/<задача>/ ─┘
         (прогрев, повторы,          (auto-approve,     файлы + STATUS.md
          живой токен)                отдельная папка)
```

> Сделано на основе [agy-gemini-mcp](https://github.com/velime/agy-gemini-mcp) от **velime** (MIT).
> Здесь добавлен слой надёжности в сервер и схема делегирования поверх него; см.
> [чем отличается](#чем-отличается-от-agy-gemini-mcp).

## Что уходит Gemini

| Gemini | Claude |
|---|---|
| Много однотипных файлов по образцу, который написал Claude | Архитектура, интерфейсы, структура файлов |
| Таблицы данных и конфиги, переводы, тексты-заглушки | Основная логика, алгоритмы, производительность |
| Простые тесты, docstring, разделы README, длинные записи журнала | Баги и отладка |
| Первый просмотр листов скриншотов (`DEFECTS.md`) | Безопасность, данные пользователя, сохранения |
| Механические правки по многим файлам | Итоговая проверка и сборка всего |

Skill [`gemini-helper`](skills/gemini-helper/SKILL.md) — свод правил для Claude: когда задачу стоит
отдать (длинная, ошибка дешёвая, описывается одним примером), как писать задание, как держать
контекст Gemini маленьким (новая задача — новый разговор, `STATUS.md` вместо длинной истории), как
проверять, что делать, когда у одной из сторон кончились лимиты, и журнал `JOURNAL.md` по каждой
отданной задаче — видно, окупилось ли.

## Чем отличается от agy-gemini-mcp

Сервер ([`server/server.mjs`](server/server.mjs)):

- **TLS-прогрев перед каждой задачей.** Через медленный прокси или VPN первое соединение после
  долгого простоя часто отваливается по таймауту. agy тогда не повторяет обновление токена, а
  переходит на вход через браузер, открывает вкладку Google и падает через 60 с. Сервер сначала делает
  одно TLS-рукопожатие с `oauth2.googleapis.com` через тот же прокси (кроме рукопожатия ничего не
  отправляется) и запускает agy только после него.
- **Повтор зависшего входа.** Если agy всё равно просит войти через браузер, а в его логе сетевая
  ошибка, задача сразу убивается и повторяется через 15 / 45 / 90 с. Настоящий выход из аккаунта
  (refresh-токен отклонён) возвращается как `auth_kind: "login"` и не повторяется.
- **Keep-alive.** Пока открыт Claude, сервер держит туннель тёплым и в фоне обновляет часовой токен
  agy (`agy models`, квоту не тратит), так что задачи стартуют с живым токеном. Несколько сессий
  Claude делят эту работу через файлы-метки. Пока Gemini выключен, ничего не запускается.
- **Закреплённая версия agy.** `AGY_CLI_DISABLE_AUTO_UPDATE=true` для каждого запуска.
- **Проброс `agy_error`** объясняет задачи, которые завершились, но шли слишком долго (зависания стрима).

Схема работы:

- Skill [`gemini-helper`](skills/gemini-helper/SKILL.md): правила делегирования, постоянные роли,
  лимиты, журнал (вместо исходного skill `gemini-code`).
- **Выключатель:** skills `/gemini-off` и `/gemini-on` плюс хук `PreToolUse`, который блокирует
  `agy_run`, пока есть файл `~/.claude/gemini-helper.off` — «выключено» держится, даже если модель
  забудет.
- [`gemini-work/GEMINI.md`](gemini-work/GEMINI.md): правила, которые agy подгружает в каждую задачу
  (только своя папка, без разведки, этапы, короткие ответы), поэтому задания остаются короткими.

Картинки (`gemini-image-loop`), живой просмотр шагов и арена Gemini — в исходном репозитории.

## Установка

**1. Antigravity CLI.** Установите с [antigravity.google](https://antigravity.google/), один раз
запустите `agy` в терминале и войдите в Google-аккаунт с подпиской Google AI Pro.

**2. Сервер.**

```bash
git clone https://github.com/awtrader01/claude-gemini-helper.git
cd claude-gemini-helper/server
npm install
claude mcp add --scope user agy -- node /absolute/path/to/claude-gemini-helper/server/server.mjs
```

Или вручную, см. [`mcp.example.json`](mcp.example.json). Имя сервера должно быть `agy`: skills и хук
ссылаются на `mcp__agy__agy_run`.

**3. Рабочая папка Gemini.** Gemini работает с auto-approve, поэтому ему — отдельная папка:

```bash
mkdir -p ~/gemini-work && cp ../gemini-work/GEMINI.md ~/gemini-work/
cd ~/gemini-work && git init   # agy ищет GEMINI.md до корня git
```

Или установщик и шаблоны из
[gemini-task-memory](https://github.com/awtrader01/gemini-task-memory) — там же описаны файлы
`STATUS.md` / `NOTES.md` / `JOURNAL.md`, на которые опирается skill.

**4. Skills.** Скопируйте три папки из [`skills/`](skills) в `~/.claude/skills/`.

**5. Хук-выключатель.** Добавьте [`hooks/settings.hooks.json`](hooks/settings.hooks.json) в
`~/.claude/settings.json` (в существующий список `hooks` → `PreToolUse`, если он есть). Нужен `bash`
(на Windows — Git Bash).

Перезапустите Claude Code. Проверка: попросите Claude «отправь Gemini `/usage`» — это не тратит квоту
и показывает, что вся цепочка работает.

### Настройки

| Переменная | По умолчанию | Смысл |
|---|---|---|
| `AGY_PATH` | `%LOCALAPPDATA%\agy\bin\agy.exe` на Windows, иначе `agy` | Путь к agy |
| `AGY_WORK_ROOT` | `~/gemini-work` | Единственная папка, где задачи могут работать |
| `HTTPS_PROXY` | не задан | Прокси для agy и для прогрева |
| `AGY_AUTH_RETRY_WAIT_S` | `15,45,90` | Паузы перед повторами входа |
| `AGY_WARMUP_WAIT_S` | `10,30,60` | Паузы между попытками прогрева |

## Инструменты

- `agy_run(prompt, workdir, conversation_id?, model?, effort?, mode?, timeout_min?)` → сразу `job_id`.
- `agy_result(job_id, wait_s?)` → состояние, ответ Gemini, `conversation_id`, расход токенов, а при
  проблемах — `attempts` / `auth_retries` / `auth_kind` / `agy_error`.
- `agy_cancel(job_id)`.

Задания длиннее 6000 символов передаются через `TASK.md` (лимит командной строки Windows); stdout agy
пишется в файл, а не в pipe, потому что в print-режиме на Windows через pipe может ничего не прийти.

## Риски

- **Условия использования.** Antigravity доступен не во всех странах. Использование из региона, где
  он не предлагается, может нарушать условия Google, аккаунт могут ограничить. Проект не даёт и не
  рекомендует способов обхода региональных ограничений.
- **Auto-approve.** agy запускается с `--dangerously-skip-permissions`. `AGY_WORK_ROOT` — защита от
  ошибок, а не песочница. Держите её подальше от важного и не кладите туда секреты.
- **Квота.** При активной работе дневной лимит Google может кончиться; сервер сообщает об ошибке
  квоты, а не повторяет запрос.
- Проверено на Windows 11 с Claude Code в приложении Claude. Linux и macOS должны работать (agy
  берётся из `PATH`), но не проверялись.

Не связан с Google или Anthropic.

## Лицензия

[MIT](LICENSE). Исходный сервер © velime, изменения © awtrader01.
