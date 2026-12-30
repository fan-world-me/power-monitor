-- D1-схема для воркера мониторинга света/батареи.
-- Применить: npx wrangler d1 execute power-state --file=schema.sql --remote

-- Одна строка с «памятью» воркера.Все поля TIME — unix-миллисекунды.
CREATE TABLE IF NOT EXISTS state (
  id              INTEGER PRIMARY KEY CHECK (id = 1),

  -- Связь с ESP
  last_seen       INTEGER NOT NULL DEFAULT 0,  -- последний /ingest (вкл. heartbeat)
  last_data       INTEGER NOT NULL DEFAULT 0,  -- последний /ingest с телеметрией
  esp_online      INTEGER NOT NULL DEFAULT 0,

  -- Подтверждённый режим и его «кандидат» (гистерезис 30 с)
  mode            TEXT,
  mode_since      INTEGER,
  candidate       TEXT,
  candidate_since INTEGER,

  -- Последние показания BMS
  soc             REAL,
  voltage         REAL,
  current         REAL,
  power           REAL,
  capacity_ah     REAL,     -- остаток, А·ч
  cell_min        REAL,
  cell_max        REAL,
  cell_delta      REAL,
  cell_1          REAL,
  cell_2          REAL,
  cell_3          REAL,
  cell_4          REAL,
  cell_5          REAL,
  cell_6          REAL,
  cell_7          REAL,
  cell_8          REAL,
  temp_battery    REAL,
  temp_mos        REAL,
  cycles          INTEGER,

  -- Пауза связи с BMS
  paused          INTEGER NOT NULL DEFAULT 0,  -- ESP сообщила, что BLE отключён
  paused_since    INTEGER,                     -- когда paused перешло в 1
  pause_until     INTEGER NOT NULL DEFAULT 0,  -- команда /pause,unix-ms
  pause_ack       INTEGER NOT NULL DEFAULT 0,  -- ESP подтвердила паузу
  pause_pending   INTEGER NOT NULL DEFAULT 0,  -- ждём подтверждения
  resume_pending  INTEGER NOT NULL DEFAULT 0,  -- ждём переподключения после /resume
  pause_overdue   INTEGER NOT NULL DEFAULT 0,  -- пауза истекла, а ESP всё ещё отключена

  -- Однократные алерты
  low20           INTEGER NOT NULL DEFAULT 0,
  low10           INTEGER NOT NULL DEFAULT 0,
  temp_alert      INTEGER NOT NULL DEFAULT 0,

  -- Накопление времени по режимам (для /today)
  time_last_ts    INTEGER,

  -- Запрос переподключения к BMS из /status
  reconnect_pending INTEGER NOT NULL DEFAULT 0
);

INSERT OR IGNORE INTO state (id) VALUES (1);

-- Лента событий (уведомления дублируются сюда для команды /events).
CREATE TABLE IF NOT EXISTS events (
  id   INTEGER PRIMARY KEY AUTOINCREMENT,
  ts   INTEGER NOT NULL,
  kind TEXT NOT NULL,
  text TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS events_ts_idx ON events(ts DESC, id DESC);

-- Время в каждом режиме по датам Europe/Kyiv (YYYY-MM-DD).
CREATE TABLE IF NOT EXISTS battery_time (
  date       TEXT PRIMARY KEY,
  battery_ms INTEGER NOT NULL DEFAULT 0,
  charging_ms INTEGER NOT NULL DEFAULT 0,
  idle_ms    INTEGER NOT NULL DEFAULT 0
);
