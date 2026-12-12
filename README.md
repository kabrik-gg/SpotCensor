# SpotCensor

Фоновая служба для Windows на Rust (`SpotCensor.exe`, иконка в трее, локальный HTTP API на `127.0.0.1:41957`) и расширение Spicetify (`extension/spotcensor.js`). Приложение подменяет зацензуренные треки в десктопном Spotify через локальные файлы и подтягивает синхронизированные тексты `.lrc` (с опциональными приложениями Lyrics Plus и 404Lyrics).

## Требования

- Windows x64
- Классический десктопный клиент Spotify с сайта `spotify.com` (версия из Microsoft Store не поддерживается)

## Установка

Скачайте `SpotCensor_Setup_*.exe` из раздела Releases и запустите его. Установщик поставит службу `SpotCensor.exe`, Spicetify и расширение `spotcensor.js`, а при выборе компонентов подключит Lyrics Plus и 404Lyrics.

## Сборка из исходников

Требуются установленные Rust и Cargo:

```powershell
cargo build --release
```

Собранный бинарник появится в `target\release\SpotCensor.exe`, расширение Spicetify находится в `extension/spotcensor.js`.

## Удаление

Удалите программу через стандартный раздел «Приложения и возможности» в Windows. Кэш треков, тексты и настройки хранятся в `%LOCALAPPDATA%\SpotCensor`.
