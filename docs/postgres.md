# SAT-165. PostgreSQL в Docker

API, MCP и воркеры используют sat_live через роль sat_app. Compose подключает PostgreSQL 15 через docker-compose.override.yml, внутреннюю сеть и постоянный том. Храните отдельно от Git оба секрета .sat/pg-password и .sat/pg-app-password. Реестр пространств и файлы изображений остаются в data. Включайте их в резервное копирование.

## Запуск и режимы БД

- `npm run docker:run` — PostgreSQL, если установка пустая или есть маркер `data/.postgres`; иначе SQLite (одной строкой пишется, почему PostgreSQL не выбран);
- `npm run docker:run:proxy` — то же самое, но воркер получает прокси (`HTTPS_PROXY`/`RAIP_PROXY` из окружения) для Codex CLI;
- `npm run docker:run:postgres` — требовать PostgreSQL: без маркера при непустой установке команда останавливается и печатает шаги переноса, данные не трогает;
- `npm run docker:run -- --sqlite` — принудительно SQLite.

В режиме PostgreSQL при каждом запуске идемпотентно досоздаются роль `sat_app`, база `sat_live` и схема `default` (`provision.mjs sat_live --init`), поэтому пустой том при готовом маркере `data/.postgres` не оставляет приложение без схемы. Шаг занимает пару секунд и при уже инициализированной базе ничего не меняет.

## Перенос существующего SQLite

### Одной командой

`npm run docker:migrate` (или `npm run docker:migrate:proxy` — в конце воркер поднимется уже с прокси для Codex CLI) делает весь перенос сам: останавливает воркеры, готовит секреты, собирает образы, поднимает PostgreSQL, создаёт `sat_live`, проверяет целевую БД (`scripts/postgres/target.mjs`), снимает копию SQLite, импортирует её, пишет маркер `data/.postgres` только после «Committed and verified» и запускает приложение с воркером.

Что важно знать:

- команда отказывается работать, если маркер уже стоит или нет `data/workspaces.json` — повторный импорт не доливает строки, а только сверяет данные;
- пустые схемы-заглушки, созданные `provision --init` (метка `new` и ноль строк), удаляются перед импортом, иначе импорт упёрся бы в «Incompatible destination»;
- схемы с данными иного происхождения не трогаются: команда останавливается и предлагает отдельную БД через `SAT_PG_DATABASE`;
- при любой ошибке маркер не создаётся, установка остаётся на SQLite;
- снимок остаётся в `data/pg-snapshots` как резервная копия.

### По шагам вручную

Команды PowerShell выполняйте по одной, при ошибке остановитесь. Целевая БД должна быть пустой. Проверьте отсутствие активных запусков, остановите все внешние процессы записи. Для уже перенесённой установки достаточно npm run docker:run.

~~~powershell
npm run db:pg:prepare
docker compose --profile postgres build simple-ai-tracker pg-import
docker compose up -d --wait postgres
docker compose --profile postgres run --rm -T --no-deps pg-import node scripts/postgres/provision.mjs sat_live
node scripts/worker-service.mjs stop
docker compose stop simple-ai-tracker
docker compose -f docker-compose.yml run --no-deps --rm -T simple-ai-tracker node scripts/postgres/snapshot.mjs
docker compose --profile postgres run --no-deps --rm -T -e PGDATABASE=sat_live -e PGUSER=sat_app -e PGPASSWORD_FILE=/run/secrets/pg_app_password pg-import
~~~

Сверьте идентификатор снимка в data/pg-snapshots/latest.json и сообщении Committed and verified, состав пространств и счётчики. Снимки содержат частные данные. Только после проверки переключайте приложение.

~~~powershell
Set-Content -LiteralPath data/.postgres -Value sat_live -NoNewline -Encoding ascii
docker compose up -d --wait
npm run db:doctor
npm run audit:workspaces -- --skip-host-executables
node scripts/worker-service.mjs start --docker
~~~

После переключения SQLite устаревает. Сохраните исходные файлы и маркер data/.postgres. Для независимого локального SQLite используйте отдельный SAT_HOME.

## Что проверяет импортёр

В одной транзакции PostgreSQL создаётся схема на пространство. Имя состоит из `sat_` и первых 24 шестнадцатеричных символов SHA-256 имени пространства. Таблица `sat_import_info` хранит исходное имя и хеш схемы. Общая библиотека принадлежит `default`.

Поддерживаются снимки SQLite версий 9 и 10. Импортёр проверяет целостность, внешние ключи, таблицы и столбцы, сравнивает строки по первичным ключам после приведения типов и проверяет значения последовательностей. Индекс поиска перестраивается по карточкам, комментариям и тегам. Служебные таблицы SQLite FTS5 исключены. В памяти обрабатывается одна таблица целиком, запись идёт пакетами по 200 строк.

Повтор команды импорта с тем же снимком выдаёт `verified`. При расхождении операция откатывается. Для следующего независимого переноса используйте чистую целевую БД. Обновление изменённых данных и синхронизация на лету не реализованы. Интеграционный тест создаёт временную схему в транзакции, проверяет расхождения числа и содержимого строк и выполняет откат.

## Работа и восстановление

Клиент pg работает полностью асинхронно поверх пула Kysely (до трёх соединений на пространство) без блокирующего синхронного моста. Транзакции привязаны к текущей асинхронной цепочке вызовов через AsyncLocalStorage, поэтому вложенные операции разделяют одно соединение и корректно откатываются. Очередь использует SKIP LOCKED и LISTEN/NOTIFY с периодической проверкой. Полнотекстовый поиск использует GIN.

Команда npm run db:backup сохраняет все схемы через pg_dump в data/backups/postgres. Файлы с расширением .db здесь имеют формат PostgreSQL custom. Для проверки создайте новую пустую БД с уникальным номером и укажите имя своего файла.

~~~powershell
docker compose --profile postgres run --rm -T --no-deps pg-import node scripts/postgres/provision.mjs sat_restore_1001
$env:SAT_RESTORE_DATABASE='sat_restore_1001'
npm run db:restore -- --file tracker-2026-12-16_17-35-19.db
Remove-Item Env:SAT_RESTORE_DATABASE
docker compose run --rm -T --no-deps -e PGDATABASE=sat_restore_1001 simple-ai-tracker node scripts/audit-workspaces.mjs --skip-host-executables
~~~

Восстановление оставляет рабочую БД без изменений. Перед переключением на проверенную копию остановите запись, сохраните актуальную БД и задайте SAT_PG_DATABASE в окружении Compose.

## SAT-114. Проверки двух драйверов

Миграция 010 добавляет индексы запусков и переходов статусов. SQLite использует индексированные вычисляемые столбцы и сохраняет хеш аренды при записи. В PostgreSQL проекции запусков создаются при импорте, а версия последующих миграций хранится в sat_schema_versions каждой схемы.

Для проверки на локальной SQLite задайте SAT_DB_DRIVER=sqlite и выполните npm run test:contracts. На PostgreSQL используйте только отдельную БД sat_verify с инициализированным default, SAT_DB_DRIVER=postgres и параметрами PG*. Проверка создаёт временные пространства в отдельных схемах. CI использует одноразовый контейнер PostgreSQL 15. Тесты проверяют репозитории, откат Kysely, поиск, статистику, выдачу двух задач трём процессам и продление аренды.

Для типизированных запросов Kysely используется db.queries — внутри db.transaction() он возвращает текущее транзакционное соединение, а вне транзакции — пул пространства.

Репозитории описывают последовательность SQL-команд через Plan, а createRepositories оборачивает их в асинхронное выполнение через executeAsync. Для составной операции используйте db.transaction() или один план, чтобы сохранить одно соединение и единый снимок. В PostgreSQL транзакции чтения выполняются с REPEATABLE READ, а транзакции записи берут транзакционную advisory-блокировку пространства. Локальный режим SQLite остаётся доступным через тот же асинхронный интерфейс KyselyDatabase.

Проверка параллельного чтения статистики запускает два процесса после конкурентного захвата задач. Каждый одновременно запрашивает метрики MCP и скиллов. Два тестовых завершения должны давать два вызова в двух запусках у обоих читателей. Выдача скилла, чтение файла и применение из usedSkills учитываются по отдельности.
