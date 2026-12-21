[![Telegram](https://img.shields.io/badge/Telegram-@fan__world__me-2CA5E0?style=flat-square&logo=telegram)](https://t.me/fan_world_me) [![Discord](https://img.shields.io/badge/Discord-fan__world__me-5865F2?style=flat-square&logo=discord)](https://discord.com/users/1040301536036786248) [![GitHub](https://img.shields.io/badge/GitHub-fan--world--me-181717?style=flat-square&logo=github)](https://github.com/fan-world-me) [![Portfolio](https://img.shields.io/badge/Portfolio-fan--world--me.github.io-00e5ff?style=flat-square&logo=githubpages&logoColor=white)](https://fan-world-me.github.io/)

```
██████╗  ██████╗ ██╗    ██╗███████╗██████╗
██╔══██╗██╔═══██╗██║    ██║██╔════╝██╔══██╗
██████╔╝██║   ██║██║ █╗ ██║█████╗  ██████╔╝
██╔═══╝ ██║   ██║██║███╗██║██╔══╝  ██╔══██╗
██║     ╚██████╔╝╚███╔███╔╝███████╗██║  ██║
╚═╝      ╚═════╝  ╚══╝╚══╝ ╚══════╝╚═╝  ╚═╝
███╗   ███╗ ██████╗ ███╗   ██╗██╗████████╗ ██████╗ ██████╗
████╗ ████║██╔═══██╗████╗  ██║██║╚══██╔══╝██╔═══██╗██╔══██╗
██╔████╔██║██║   ██║██╔██╗ ██║██║   ██║   ██║   ██║██████╔╝
██║╚██╔╝██║██║   ██║██║╚██╗██║██║   ██║   ██║   ██║██╔══██╗
██║ ╚═╝ ██║╚██████╔╝██║ ╚████║██║   ██║   ╚██████╔╝██║  ██║
╚═╝     ╚═╝ ╚═════╝ ╚═╝  ╚═══╝╚═╝   ╚═╝    ╚═════╝ ╚═╝  ╚═╝
  Power & Battery Monitor — ESP32 + JK-BMS → Cloudflare Worker → Telegram
```

ESP32 reads a JK-BMS over BLE every 30 s, pushes telemetry to a Cloudflare Worker, which stores it in D1 and sends Telegram alerts when power goes out or comes back, SOC drops below 20 % / 10 %, or the battery overheats.

### 💭 More about this project

- 🔋 **Battery mode detection** — `battery` (current < −1 A) / `charging` (> +1 A) / `idle`, with 30 s hysteresis to avoid false notifications
- ⚡ **Outage & restore alerts** — instant Telegram message with SOC, voltage, current and a rough time estimate
- 🌡 **Threshold alerts** — SOC 20 %, SOC 10 %, battery temperature > 45 °C (all one-shot per cycle)
- ⏸ **JK App pause** — `/pause [min]` releases BLE on the ESP so the JK smartphone app can connect; `/resume` reconnects
- 📊 **Daily time tracking** — `/today` shows how long you were on battery, charging, or idle today (Europe/Kyiv)
- 📡 **Reverse command channel** — ESP is behind NAT; the Worker sends `{"pause": true/false}` in the `/ingest` response body
- 🛡️ **Safety watchdog** — if the Worker stops responding for > 5 min, the ESP restores BLE automatically; if the pause lasts > 60 min, same thing
- 📴 **ESP offline alert** — cron watchdog runs every minute and fires a Telegram message if the ESP goes silent for > 2 min
- 🕓 **Stateless Worker** — all state lives in a single D1 row; no KV, no external DB

---

### 🧰 Tech Stack

**Firmware** [![ESPHome](https://img.shields.io/badge/ESPHome-≥2026.1-03A9F4?style=flat-square&logo=esphome&logoColor=white)](#) [![ESP32](https://img.shields.io/badge/ESP32--WROOM--32U-esp--idf-E7352C?style=flat-square&logo=espressif&logoColor=white)](#) [![JK-BMS](https://img.shields.io/badge/JK--BMS-BLE_JK02__32S-FFB300?style=flat-square)](#)

**Backend** [![Cloudflare Workers](https://img.shields.io/badge/Cloudflare_Workers-JS-F38020?style=flat-square&logo=cloudflare&logoColor=white)](#) [![D1](https://img.shields.io/badge/D1-SQLite-F38020?style=flat-square&logo=cloudflare&logoColor=white)](#)

**Notifications** [![Telegram Bot API](https://img.shields.io/badge/Telegram_Bot_API-sendMessage-2CA5E0?style=flat-square&logo=telegram)](#)

---

### 🗂️ Project Structure

```
power-monitor/
├── jk-bms.yaml              — ESPHome firmware (BLE → HTTP POST /ingest every 30 s)
├── secrets.yaml.example     — secrets template for ESPHome (copy → secrets.yaml)
├── worker.js                — Cloudflare Worker: /ingest, /tg webhook, cron watchdog
├── wrangler.toml            — Worker config: D1 binding, cron trigger
├── schema.sql               — D1 tables: state, events, battery_time
├── .env.example             — env template for Cloudflare secrets + ESP config
├── build.ps1                — builds secrets.yaml from .env, compiles & flashes OTA
├── set-secrets.ps1          — wrangler secret put (never prints values)
├── set-webhook.ps1          — registers Telegram webhook (never prints token)
├── find-bms.py              — BLE scan: finds JK-BMS MAC, writes it to .env silently
└── LICENSE
```

---

### 🚀 How it works

```
[ESP32 wakes every 30 s]
        │
        ▼
[Reads JK-BMS via BLE]
        │
        ▼
[POST /ingest  X-Secret: ***]  ──►  [Cloudflare Worker]
                                           │
                                  ┌────────┴────────┐
                                  │   D1 state row  │
                                  │  update + batch │
                                  └────────┬────────┘
                                           │
                             ┌─────────────┴─────────────┐
                             │      Events emitted?       │
                             │  power lost / restored     │
                             │  SOC 20% / 10% / temp      │
                             │  ESP offline / online      │
                             └─────────────┬─────────────┘
                                           │
                                           ▼
                                  [Telegram sendMessage]
                                           │
                                           ▼
                             ◄── {"pause": true|false} ──
                             (command channel back to ESP)
```

---

### 🔑 Setup

#### 1. Telegram

1. Create a bot with `@BotFather`, copy the `BOT_TOKEN`.
2. Get your Telegram ID (`@userinfobot`). Multiple admins — comma-separated.

#### 2. Cloudflare / D1

```bash
npm install -g wrangler
npx wrangler login
npx wrangler d1 create power-state
```

Copy `database_id` from the output into `wrangler.toml`.

```bash
npx wrangler d1 execute power-state --file=schema.sql --remote
```

#### 3. Secrets — only in `.env`

Copy `.env.example` → `.env`, fill in all values. Neither `.env` nor `secrets.yaml` are tracked by git.

| Field | Purpose |
|---|---|
| `BOT_TOKEN`, `CHAT_ID`, `INGEST_SECRET`, `WORKER_URL` | Worker / Telegram |
| `WIFI_SSID`, `WIFI_PASSWORD` | ESP Wi-Fi |
| `BMS_MAC_ADDRESS` | JK-BMS Bluetooth MAC |
| `API_ENCRYPTION_KEY`, `OTA_PASSWORD`, `INGEST_URL` | ESPHome API / OTA |

If you don't know the BMS MAC:

```powershell
python find-bms.py     # scans BLE, writes MAC to .env without printing it
```

Then (values are never printed):

```powershell
.\set-secrets.ps1      # wrangler secret put BOT_TOKEN / CHAT_ID / INGEST_SECRET
.\set-webhook.ps1      # Telegram setWebhook → /tg
wrangler deploy
```

#### 4. ESP32

```powershell
python -m pip install esphome
.\build.ps1 -CompileOnly          # compile only
.\build.ps1                       # compile + OTA flash
.\build.ps1 -Device 192.168.4.1   # flash to ESP AP address
```

If OTA fails (partition too small), switch to UART flash:

```powershell
python -m esphome run jk-bms.yaml
```

If the BMS is older than hw 11.x, replace `protocol_version: JK02_32S` with `JK02_24S` in `jk-bms.yaml`.

---

### 🤖 Bot Commands

| Command | Description |
|---|---|
| `/status` | Mode, SOC, V/A/W, time estimate, cell voltages, temps, cycles, last seen, pause state |
| `/events` | Last 15 events |
| `/today` | Today's time on battery / charging / idle (Europe/Kyiv) |
| `/cells` | All 8 cell voltages + delta |
| `/pause [min]` | Pause BLE (1–60 min, default 15) so the JK app can connect |
| `/resume` | Resume BLE early |

During a pause the ESP sends only `{"paused": true}` heartbeats. Mode changes, SOC/temp alerts, and the "ESP offline" watchdog are all suppressed until BLE is restored.

---

### ⚠️ Known Limitation

**At ~0 A current there is no way to distinguish "grid is gone, full battery" from "grid is present, battery full, BMS idle".** This is noted in all relevant alert texts — track the SOC trend to be sure.

---

### 🛠️ Useful Commands

```bash
npx wrangler tail                                                           # live Worker logs
npx wrangler d1 execute power-state --remote --command="SELECT * FROM state;"
npx wrangler d1 execute power-state --remote --command="SELECT * FROM events ORDER BY ts DESC LIMIT 15;"
npx wrangler secret list
```

---

### 📊 Free Plan Usage

~2 880 POST `/ingest` + 1 440 cron invocations per day + bot commands — well within Cloudflare Workers free tier.

---

### 📄 License

[GPL-3.0](LICENSE) © [fan-world-me](https://github.com/fan-world-me)

---

Made with 🩵 in Ukraine 🇺🇦

[![Telegram](https://img.shields.io/badge/Telegram-@fan__world__me-2CA5E0?style=flat-square&logo=telegram)](https://t.me/fan_world_me) [![Discord](https://img.shields.io/badge/Discord-fan__world__me-5865F2?style=flat-square&logo=discord)](https://discord.com/users/1040301536036786248) [![Portfolio](https://img.shields.io/badge/Portfolio-fan--world--me.github.io-00e5ff?style=flat-square&logo=githubpages&logoColor=white)](https://fan-world-me.github.io/)
