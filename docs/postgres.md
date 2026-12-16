# SAT-165. PostgreSQL в Docker

API, MCP и воркеры используют sat_live через роль sat_app. Compose подключает PostgreSQL 15 через docker-compose.override.yml, внутреннюю сеть и постоянный том. Храните отдельно от Git оба секрета .sat/pg-password и .sat/pg-app-password. Реестр пространств и файлы изображений остаются в data. Включайте их в резервное копирование.

## Перенос существующего SQLite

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

Поддерживается SQLite версии схемы 9. Импортёр проверяет целостность, внешние ключи, таблицы и столбцы, сравнивает строки по первичным ключам после приведения типов и проверяет значения последовательностей. Индекс поиска перестраивается по карточкам, комментариям и тегам. Служебные таблицы SQLite FTS5 исключены. В памяти обрабатывается одна таблица целиком, запись идёт пакетами по 200 строк.

Повтор команды импорта с тем же снимком выдаёт `verified`. При расхождении операция откатывается. Для следующего независимого переноса используйте чистую целевую БД. Обновление изменённых данных и синхронизация на лету не реализованы. Интеграционный тест создаёт временную схему в транзакции, проверяет расхождения числа и содержимого строк и выполняет откат.

## Работа и восстановление

Клиент pg выполняет запросы в отдельном потоке по пространству. Вызовы репозиториев остаются синхронными и блокируют вызывающий поток до ответа. Очередь использует SKIP LOCKED и LISTEN/NOTIFY с периодической проверкой. Полнотекстовый поиск использует GIN.

Команда npm run db:backup сохраняет все схемы через pg_dump в data/backups/postgres. Файлы с расширением .db здесь имеют формат PostgreSQL custom. Для проверки создайте новую пустую БД с уникальным номером и укажите имя своего файла.

~~~powershell
docker compose --profile postgres run --rm -T --no-deps pg-import node scripts/postgres/provision.mjs sat_restore_1001
$env:SAT_RESTORE_DATABASE='sat_restore_1001'
npm run db:restore -- --file tracker-2026-12-16_17-35-19.db
Remove-Item Env:SAT_RESTORE_DATABASE
docker compose run --rm -T --no-deps -e PGDATABASE=sat_restore_1001 simple-ai-tracker node scripts/audit-workspaces.mjs --skip-host-executables
~~~

Восстановление оставляет рабочую БД без изменений. Перед переключением на проверенную копию остановите запись, сохраните актуальную БД и задайте SAT_PG_DATABASE в окружении Compose.
