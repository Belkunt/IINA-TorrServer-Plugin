# TorrServer для IINA

Плагин для медиаплеера [IINA](https://iina.io) (macOS): открытие файлов `.torrent` из Finder →
загрузка в [TorrServer](https://github.com/YouROK/TorrServer) → онлайн-просмотр в IINA,
плюс единое окно управления торрентами всех настроенных серверов.

## Возможности

- **Запуск `.torrent` из Finder**: двойной клик → обработчик `TorrServer.app` передаёт файл в IINA →
  плагин загружает торрент в TorrServer (`POST /torrent/upload`) и подменяет поток на
  `http://<сервер>/play/<hash>/<id>`.
- **Окно прогресса**: при загрузке сразу показываются плеер IINA и окно со статусом
  (проверка сервера → загрузка торрента → обработка списка → выбор файла → буферизация → запуск).
- **Единое окно TorrServer** (меню «Плагины → TorrServer → Открыть TorrServer…»):
  - список торрентов — общий микс со всех серверов (плашка сервера, статус, размер, пиры, hash);
  - прогрессивная загрузка: каждый сервер проверяется независимо, его список появляется сразу
    после подключения, не дожидаясь остальных;
  - поиск по названию фильма и фильтр по серверу;
  - «Открыть .torrent…», «Веб-интерфейс», пиктограмма обновления, «Настройки»;
  - удаление записи из TorrServer (корзина у строки, с подтверждением);
  - «Смотреть (N)» — открыть торрент в новом окне IINA с плейлистом в порядке торрента:
    без выбранных файлов N = число файлов торрента (в плейлист идут все медиафайлы),
    с выбранными — N = число выбранных; строка торрента с несколькими файлами разворачивается
    «клювиком», в перечне файлов — флажки выбора и отметки просмотренных ✓ (TorrServer `/viewed`);
  - состояние окна (активный элемент, развёрнутые строки, выбранные файлы, поиск/фильтр, прокрутка)
    и геометрия (размер, позиция, экран) сохраняются и восстанавливаются при открытии; если сохранённый
    экран недоступен — окно открывается на активном дисплее.
- **Несколько серверов TorrServer**: список адресов (по одному в строке), первый — основной;
  ошибки недоступных серверов видны в их плашках.
- **Настройки в окне и в «Настройки IINA → Плагины → TorrServer»**: серверы, «Сохранять торренты в базе»,
  «Спрашивать файл при нескольких видео», «Загружать при запуске IINA».
- **Окно TorrServer** запоминает размер, позицию и экран; при недоступном сохранённом экране открывается по центру активного дисплея. Просмотренные файлы отмечаются в TorrServer (`POST /viewed`).
- **Плейлист**: при выключенной настройке «Спрашивать файл при нескольких видео» все медиафайлы торрента добавляются в плейлист IINA в порядке торрента с именами записей по именам файлов (при открытии `.torrent` из Finder).
- **Опция «Загружать при запуске IINA»**: окно TorrServer открывается при запуске IINA и после
  закрытия последнего окна плеера после просмотра (при завершении IINA — не открывается).
- **Подписка на события (SSE)**, если сервер её объявляет в `/swagger/doc.json`: список обновляется
  автоматически. TorrServer MatriX.152 такой API не предоставляет — список обновляется кнопкой.

## Требования

### TorrServer (оригинальный проект)

Плагин является надстройкой и не содержит TorrServer — он должен быть установлен и доступен по HTTP.

- **Оригинальный TorrServer**: <https://github.com/YouROK/TorrServer>
- **Инструкция по установке TorrServer**: <https://github.com/YouROK/TorrServer#installation>
  - **macOS**: <https://github.com/YouROK/TorrServer#macos> — установка скриптом:
    ```bash
    curl -s https://raw.githubusercontent.com/YouROK/TorrServer/master/installTorrServerMac.sh -o installTorrServerMac.sh \
      && chmod 755 installTorrServerMac.sh && bash ./installTorrServerMac.sh --install
    ```
  - Windows, Linux, Docker — соответствующие разделы README TorrServer.
- **Релизы TorrServer**: <https://github.com/YouROK/TorrServer/releases>
- По умолчанию API TorrServer: `http://localhost:8090` (проверка: `curl http://localhost:8090/echo`).
  Адреса серверов задаются в настройках плагина.

### IINA и macOS

- macOS 12+;
- [IINA](https://iina.io) 1.5+ (`/Applications/IINA.app`).

## Установка плагина

### 1. Из GitHub через IINA (рекомендуется)

IINA → «Настройки → Плагины → Установить с GitHub…» → указать:

```text
Belkunt/IINA-TorrServer-Plugin
```

### 2. Из релиза

Скачайте `com.oleg.iina-torrserver-<версия>.iinaplgz` со страницы
[Releases](https://github.com/Belkunt/IINA-TorrServer-Plugin/releases) и откройте двойным кликом
(или IINA → «Настройки → Плагины → Установить из файла…»).

### 3. Вручную

Скопируйте папку плагина в
`~/Library/Application Support/com.colliderli.iina/plugins/com.oleg.iina-torrserver.iinaplugin/`
и включите плагин в «Настройки → Плагины».

## Интеграция с Finder (обработчик `.torrent`, macOS)

Чтобы двойной клик по `.torrent` в Finder запускал цепочку «TorrServer.app → IINA → плагин»:

1. Скачайте готовый пакет `TorrServer-IINA-<версия>.zip` со страницы Releases (состав: `.iinaplgz`,
   приложение-обработчик `TorrServer.app`, `install.command`, `uninstall.command`, README) и запустите
   `install.command`, либо:
2. Соберите обработчик самостоятельно (нужен Xcode Command Line Tools):
   ```bash
   cd finder-handler && bash build.sh
   cp -R .build/TorrServer.app ~/Applications/
   ```
   и назначьте его обработчиком `.torrent`: Finder → правый клик по `.torrent` → «Свойства» →
   «Открыть в программе» → `TorrServer` → «Всегда».
   Для назначения из командной строки используйте `scripts/set_default_handler.swift`
   (сборка: `swiftc -O -o set_default_handler scripts/set_default_handler.swift`).

Без обработчика плагин также работает: `.torrent` можно перетащить в окно IINA, открыть через
«Открыть с помощью → IINA» или кнопкой «Открыть .torrent…» в окне TorrServer.

## Использование

- **Двойной клик по `.torrent`** в Finder → IINA показывает окно прогресса и запускает просмотр.
- **Меню IINA → Плагины → TorrServer → Открыть TorrServer…** — единое окно со всем управлением:
  плашки серверов (`адрес · версия` / «недоступен»), поиск и фильтр, список торрентов с кнопкой
  «Смотреть (N)» и удалением, разворачиваемый перечень файлов, «Открыть .torrent…»,
  «Веб-интерфейс», пиктограмма обновления, «Настройки».
- **«Настройки» в окне** (и «Настройки IINA → Плагины → TorrServer»):

| Настройка | По умолчанию | Описание |
|---|---|---|
| Серверы TorrServer | `http://localhost:8090` | адреса по одному в строке; первый — основной (на него загружаются новые `.torrent` и открывается «Веб-интерфейс») |
| `save_to_db` | вкл. | сохранять торренты в базе TorrServer (`save=true`) |
| `ask_on_multiple` | выкл. | спрашивать файл при нескольких видео в торренте |
| `open_on_start` | выкл. | «Загружать при запуске IINA»: открывать окно при старте IINA и после закрытия окна плеера |

## Обновления

Плагин поддерживает штатную проверку обновлений IINA: в `Info.json` заданы `ghRepo` и `ghVersion`.
IINA сравнивает `ghVersion` с `https://raw.githubusercontent.com/Belkunt/IINA-TorrServer-Plugin/main/Info.json`
и при наличии новой версии устанавливает `*.iinaplgz` из последнего GitHub Release
(«Настройки → Плагины» → проверка обновлений / кнопка «Обновить» у плагина).

Для выпуска новой версии: увеличьте `version` и `ghVersion` в `Info.json`, закоммитьте в `main`,
поставьте тег `vX.Y.Z` и отправьте его — GitHub Actions (`.github/workflows/release.yml`) соберёт
`.iinaplgz` и создаст Release.

## Сборка и состав репозитория

```text
Info.json                     манифест плагина IINA (entry, globalEntry, permissions, ghRepo/ghVersion)
src/core.js                   чистая логика (разбор источников, выбор файла, серверы, curl-аргументы)
src/index.js                  основной вход: mpv on_load, окно прогресса, перехват .torrent
src/global.js                 глобальный вход: меню, единое окно, список серверов, SSE-подписка
src/ui.html                   интерфейс окна (прогресс/основной режим)
pref.html, help.html          страницы настроек и справки плагина
finder-handler/               исходники TorrServer.app (обработчик .torrent для Finder)
scripts/                      set_default_handler.swift (назначение обработчика .torrent)
.github/workflows/release.yml сборка .iinaplgz и GitHub Release по тегу v*
```

Локальная упаковка плагина (нужна установленная IINA):

```bash
/Applications/IINA.app/Contents/MacOS/iina-plugin pack <папка-плагина>
```

## Ограничения

- Плагин написан под IINA Plugin API и работает только в IINA.
- Magnet-ссылки не перехватываются (только файлы `.torrent`).
- TorrServer MatriX.152 не предоставляет API подписки на события (SSE) — список обновляется
  вручную или после действий в окне; при появлении SSE-endpoint в `/swagger/doc.json` плагин
  подпишется автоматически.
- Приложение-обработчик `TorrServer.app` не обновляется средствами IINA — обновляется пакетом
  `TorrServer-IINA-*.zip`.

## Благодарности

- [TorrServer](https://github.com/YouROK/TorrServer) — потоковый торрент-сервер.
- [IINA](https://iina.io) — медиаплеер для macOS.
