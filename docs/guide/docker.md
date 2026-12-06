[← Оглавление](README.md) · [Альтернатива Шагу 3 (`install.sh`)](install.md) · **Docker / Portainer / свой прокси**

# Запуск в Docker, Portainer и за своим обратным прокси (без Caddy)

Этот вариант подойдёт, если на сервере уже работают другие сайты, **Portainer**, **Nginx Proxy Manager**, **Traefik** или свой **Nginx**, а встроенный Caddy из однокомандного установщика не нужен.

Контейнер `ghcr.io/alexr4242/sync-cmd-public:latest` **уже чистый**: внутри нет ни Caddy, ни лишних сервисов — только сервер Sync.CMD (Fastify, SQLite, веб-панель, Remote MCP и Telegram-бот) на порту `8080`. Если передать `ADMIN_PASSWORD` через переменные окружения, сервер сам создаст пользователя `admin` при старте и сразу будет готов к работе.

---

## Способ 1. Через Portainer (Stacks)

1. Откройте в Portainer: **Stacks → Add stack** (вкладка **Web editor**).
2. Задайте имя стека, например `sync-cmd`.
3. Вставьте содержимое файла [docker-compose.yml](../../docker-compose.yml):

```yaml
services:
  sync-cmd:
    image: ghcr.io/alexr4242/sync-cmd-public:latest
    container_name: sync-cmd
    restart: unless-stopped
    ports:
      - "8080:8080"
    environment:
      ADMIN_PASSWORD: "change-me-strong-password"
      MAX_DATA_GB: "20"
      # PUBLISH_DOMAIN: "pub.example.ru"
    volumes:
      - sync_cmd_data:/data
    read_only: true
    tmpfs:
      - /tmp:rw,nosuid,size=256m
    security_opt:
      - no-new-privileges:true
    cap_drop:
      - ALL
    mem_limit: 1g
    logging:
      driver: json-file
      options:
        max-size: "10m"
        max-file: "3"

volumes:
  sync_cmd_data:
```

4. Замените `"change-me-strong-password"` на свой пароль (от `8` символов) и нажмите **Deploy the stack**.

> [!TIP]
> Если ваш обратный прокси (Nginx Proxy Manager или Traefik) крутится в том же Docker-хосте в отдельной внешней сети (например, `npm_default` или `proxy`), можно подключить `sync-cmd` к ней через блок `networks:` и убрать секцию `ports: ["8080:8080"]`, чтобы порт `8080` вообще не торчал наружу на хост.

---

## Способ 2. Обычный Docker Compose в терминале

```bash
mkdir -p /opt/sync-cmd && cd /opt/sync-cmd
curl -fsSLO https://raw.githubusercontent.com/AlexR4242/sync-cmd-public/main/docker-compose.yml
```

Откройте `docker-compose.yml`, задайте свой `ADMIN_PASSWORD` и запустите контейнер:

```bash
docker compose up -d
```

Проверка, что сервер поднялся:

```bash
curl -fsS http://127.0.0.1:8080/healthz
# Ожидаемый ответ: {"ok":true,"version":"0.9.1","configured":true}
```

> [!NOTE]
> В примере выше используется именованный том `sync_cmd_data:/data` — права на него Docker выставляет сам. Если вы хотите монтировать папку с хоста (`./data:/data`), учтите, что процесс внутри контейнера работает от пользователя `node` (`UID 1000`), поэтому заранее выдайте права: `mkdir -p ./data && chown -R 1000:1000 ./data`.

---

## Настройка обратного прокси

> [!IMPORTANT]
> Синхронизация и живое редактирование используют **WebSocket** (`/v1/vaults/:id/events` и `/v1/vaults/:id/live`), поэтому поддержка WebSocket в прокси должна быть включена.

### Nginx Proxy Manager (NPM)

1. В панели NPM откройте **Hosts → Proxy Hosts → Add Proxy Host**.
2. На вкладке **Details**:
   - **Domain Names:** ваш домен, например `sync.example.ru`
   - **Scheme:** `http`
   - **Forward Hostname / IP:** `sync-cmd` *(если NPM и `sync-cmd` в одной Docker-сети)* или внутренний/хостовый IP сервера
   - **Forward Port:** `8080`
   - **WebSockets Support:** **обязательно включить**
   - **Block Common Exploits:** можно оставить выключенным (если мешает длинным путям заметок в URL или `/mcp`)
3. На вкладке **SSL**:
   - **SSL Certificate:** Request a new SSL Certificate (Let's Encrypt)
   - Включите **Force SSL** и **HTTP/2 Support**.
4. Для **публикации заметок по ссылке** (опционально):
   - Раскомментируйте `PUBLISH_DOMAIN: "pub.example.ru"` в `docker-compose.yml` и пересоздайте контейнер.
   - Заведите в NPM **второй Proxy Host** для `pub.example.ru` на тот же `sync-cmd:8080` (с SSL и Force SSL). На этом домене сервер отдаёт только опубликованные страницы и никогда не открывает панель или API.

### Обычный Nginx

Минимальная рабочая конфигурация для `sync.example.ru` (и точно такая же для домена публикаций `pub.example.ru`):

```nginx
server {
    listen 443 ssl http2;
    server_name sync.example.ru;

    # ssl_certificate ...;
    # ssl_certificate_key ...;

    client_max_body_size 16m;

    location / {
        proxy_pass http://127.0.0.1:8080;
        proxy_http_version 1.1;

        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;

        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
        proxy_buffering off;
    }
}
```

### Traefik

Направьте HTTPS-роутер для `sync.example.ru` на сервис с внутренним портом `8080` — заголовки `X-Forwarded-*` и WebSocket работают в Traefik из коробки. Если нужна публикация заметок по ссылке, задайте `PUBLISH_DOMAIN` и добавьте второй роутер на тот же сервис/порт `8080`.

---

## Переменные окружения сервера

| Переменная | По умолчанию | Назначение |
|---|---|---|
| `ADMIN_PASSWORD` | — | Пароль пользователя `admin` (от 8 символов). Читается **только при первом запуске**, когда база пользователей пуста. После входа пароль можно поменять в панели или убрать переменную из compose. |
| `ADMIN_PASSWORD_RESET` | `0` | Если поставить `1` вместе с новым `ADMIN_PASSWORD`, при старте сбросит пароль `admin` и все активные сессии (полезно, если забыли пароль). После сброса уберите флаг обратно. |
| `MAX_DATA_GB` | `20` | Квота хранилища на диске (ГБ). При 80 % сервер предупредит, при 95 % остановит запись. |
| `PUBLISH_DOMAIN` | — | Домен для сайта публикаций (например, `pub.example.ru`). Если не задан — публикация по ссылке выключена. |
| `PORT` | `8080` | Порт HTTP-сервера внутри контейнера. |
| `DATA_DIR` | `/data` | Путь к SQLite-базе и чанкам внутри контейнера. |
| `LOG_LEVEL` | `info` | Уровень логов Fastify (`info`, `warn`, `error`, `debug`). |

---

## Обновление и бэкапы

- **Обновление в Portainer:** откройте стек → **Editor** → **Update the stack** с включённым **Re-pull image and redeploy** (или **Recreate → Re-pull image** на странице контейнера).
- **Обновление через CLI:**
  ```bash
  docker compose pull && docker compose up -d
  ```
- **Резервные копии:** встроенные зашифрованные бэкапы в **S3 / Cloudflare R2 / MinIO** настраиваются прямо в веб-панели (**Сервер и бэкапы**), а локально все данные лежат в томе `/data` (`sync_cmd_data`).

---

## Дальше

Когда веб-панель открылась по `https://sync.example.ru` и вы вошли под логином `admin`, переходите к подключению Obsidian:

[Шаг 4. Поставить плагин и подключить устройства →](plugin.md)

---

[← Шаг 3. Установка через `install.sh`](install.md) · [Оглавление](README.md) · [Шаг 4. Плагин и устройства →](plugin.md)
