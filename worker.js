/**
 * Cloudflare Worker: мониторинг «света» и LFP-батареи по данным JK-BMS.
 *
 * Маршруты:
 *   POST /ingest  — телеметрия от ESP32 (заголовок X-Secret)
 *                   -> в ответе {"pause": true|false} для ESP
 *   POST /tg      — webhook Telegram (команды только для CHAT_ID)
 *   GET  /health  — проверка живости
 *   cron           — watchdog раз в минуту
 *
 * Секреты (wrangler secret): BOT_TOKEN, INGEST_SECRET, CHAT_ID
 * CHAT_ID — Telegram ID через запятую; именно им доступны команды и алерты.
 * Состояние — только D1, KV не используется (воркер stateless).
 */

const TZ = 'Europe/Kyiv';
const CAPACITY_AH = 345;          // ёмкость банки, А·ч (для оценки заряда)
const MODE_HOLD_MS = 30_000;      // режим меняется, только если держится 30 с
const WATCHDOG_MS = 120_000;      // ESP молчит > 2 мин
const NO_RESPONSE_LIMIT_MS = 5 * 60_000; // дублируется защитой на ESP
const STALE_MS = 2 * 60_000;     // нет телеметрии дольше — данные устарели
const DEFAULT_PAUSE_MIN = 15;
const MAX_PAUSE_MIN = 60;

const MODE_LABEL = { battery: 'на батарее', charging: 'заряд', idle: 'простой' };
const MODE_ICON = { battery: '🔋', charging: '🔌', idle: '⚖️' };

// Все колонки state, кроме id — используются для GENERIC UPDATE.
const STATE_COLUMNS = [
  'last_seen', 'last_data', 'esp_online',
  'mode', 'mode_since', 'candidate', 'candidate_since',
  'soc', 'voltage', 'current', 'power', 'capacity_ah',
  'cell_min', 'cell_max', 'cell_delta',
  'cell_1', 'cell_2', 'cell_3', 'cell_4', 'cell_5', 'cell_6', 'cell_7', 'cell_8',
  'temp_battery', 'temp_mos', 'cycles',
  'paused', 'paused_since', 'pause_until', 'pause_ack', 'pause_pending',
  'resume_pending', 'pause_overdue',
  'low20', 'low10', 'temp_alert',
  'time_last_ts',
];

// --- Форматирование времени Europe/Kyiv -------------------------------------
const dateFmt = new Intl.DateTimeFormat('en-CA', {
  timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit',
});
const timeFmt = new Intl.DateTimeFormat('en-GB', {
  timeZone: TZ, hour: '2-digit', minute: '2-digit', hour12: false,
});
const timeSecFmt = new Intl.DateTimeFormat('en-GB', {
  timeZone: TZ, hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
});
const kyivDate = (ts) => dateFmt.format(new Date(ts));   // "2026-12-21"
const kyivTime = (ts) => timeFmt.format(new Date(ts));   // "14:05"
const kyivTimeSec = (ts) => timeSecFmt.format(new Date(ts));

function fmtDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '—';
  const min = Math.floor(ms / 60000);
  const h = Math.floor(min / 60);
  const m = min % 60;
  if (h) return `${h} ч ${m} мин`;
  if (min) return `${m} мин`;
  return `${Math.floor(ms / 1000)} с`;
}

function fmtHours(h) {
  if (!Number.isFinite(h) || h < 0) return '—';
  const totalMin = Math.round(h * 60);
  const d = Math.floor(totalMin / 1440);
  const hh = Math.floor((totalMin % 1440) / 60);
  const mm = totalMin % 60;
  if (d) return `${d} сут ${hh} ч`;
  if (hh) return `${hh} ч ${mm} мин`;
  return `${mm} мин`;
}

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const f = (v, digits = 1) => (isNum(v) ? Number(v).toFixed(digits) : '—');

/** Грубая оценка времени: остаток А·ч / |ток| либо (345 - остаток) / ток. */
function estimate(s) {
  const a = s.current, ah = s.capacity_ah;
  if (!isNum(a) || !isNum(ah)) return null;
  if (s.mode === 'battery' && a < -0.1 && ah > 0) {
    return { time: fmtHours(ah / Math.abs(a)), label: 'до разряда по току BMS' };
  }
  if (s.mode === 'charging' && a > 0.1 && CAPACITY_AH > ah) {
    return { time: fmtHours((CAPACITY_AH - ah) / a), label: 'до полного заряда' };
  }
  return null;
}

// --- D1 ---------------------------------------------------------------------
async function readState(env) {
  const s = await env.DB.prepare('SELECT * FROM state WHERE id = 1').first();
  if (!s) throw new Error('D1 не инициализирована: примените schema.sql');
  return s;
}

function writeStateStmt(env, s) {
  const cols = STATE_COLUMNS;
  const values = cols.map((c) => {
    const v = s[c];
    if (typeof v === 'boolean') return v ? 1 : 0;
    if (typeof v === 'number' && !Number.isFinite(v)) return null;
    return v === undefined ? null : v;
  });
  return env.DB.prepare(
    `UPDATE state SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = 1`,
  ).bind(...values);
}

async function bmsIsLost(env) {
  const row = await env.DB.prepare(
    "SELECT kind FROM events WHERE kind IN ('bms_lost', 'bms_back') ORDER BY id DESC LIMIT 1",
  ).first();
  return row?.kind === 'bms_lost';
}

// Пишутся только в /events, в чат сами не приходят.
const SILENT_KINDS = new Set(['bms_lost', 'bms_back', 'mode']);

function emitter(env, ts, stmts, messages) {
  return (kind, text) => {
    stmts.push(
      env.DB.prepare('INSERT INTO events (ts, kind, text) VALUES (?, ?, ?)')
        .bind(ts, kind, text),
    );
    if (!SILENT_KINDS.has(kind)) messages.push(text);
  };
}

function addBatteryTimeStmt(env, date, mode, dt) {
  const col = mode === 'battery' ? 'battery_ms' : mode === 'charging' ? 'charging_ms' : 'idle_ms';
  return env.DB.prepare(
    `INSERT INTO battery_time (date, ${col}) VALUES (?, ?)
     ON CONFLICT(date) DO UPDATE SET ${col} = ${col} + excluded.${col}`,
  ).bind(date, dt);
}

// --- Telegram ---------------------------------------------------------------
const BUTTONS = {
  '📊 Статус': '/status',
  '🧩 Ячейки': '/cells',
  '📅 Сегодня': '/today',
  '📜 События': '/events',
  '⏸ Пауза 15 мин': '/pause',
  '▶️ Снять паузу': '/resume',
};
const KEYBOARD = {
  keyboard: [
    ['📊 Статус'],
    ['🧩 Ячейки', '📅 Сегодня'],
    ['📜 События'],
    ['⏸ Пауза 15 мин', '▶️ Снять паузу'],
  ],
  resize_keyboard: true,
  is_persistent: true,
};

function chatIds(env) {
  return String(env.CHAT_ID || '').split(',').map((x) => x.trim()).filter(Boolean);
}

async function sendTelegram(env, text, to) {
  if (!env.BOT_TOKEN) {
    console.error('BOT_TOKEN не задан');
    return;
  }
  const ids = to ? [String(to)] : chatIds(env);
  const safeText = String(text).slice(0, 4000);
  for (const chatId of ids) {
    try {
      const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: chatId,
          text: safeText,
          disable_web_page_preview: true,
          reply_markup: KEYBOARD,
        }),
      });
      if (!r.ok) console.error(`Telegram ${chatId}: HTTP ${r.status} ${await r.text()}`);
    } catch (e) {
      console.error(`Telegram ${chatId}: ${e.message}`);
    }
  }
}

const ok = () => new Response('ok');
const json = (obj, status = 200) => new Response(JSON.stringify(obj), {
  status,
  headers: { 'Content-Type': 'application/json; charset=utf-8' },
});

// --- Тексты уведомлений -----------------------------------------------------
function powerLostText(s) {
  const est = estimate(s);
  return `⚡ Свет пропал! Дом работает от батареи.\n` +
    `SOC ${f(s.soc, 0)}% · ${f(s.voltage, 1)} В · ${f(s.current, 1)} А · ${f(s.power, 0)} Вт` +
    (est ? `\nОсталось ~${est.time} (${est.label}).` : '') +
    `\nℹ️ Оценка грубая; по току BMS нельзя отличить «сети нет» от «сеть есть, батарея полная».`;
}

function powerBackText(s, newMode) {
  if (newMode === 'idle') {
    return `✅ Свет появился (ток ≈ 0 А — простой при полной батарее).\n` +
      `SOC ${f(s.soc, 0)}% · ${f(s.voltage, 1)} В · ${f(s.current, 1)} А\n` +
      `⚠️ По току BMS нельзя однозначно отличить «сеть есть» от «сети нет при полной батарее».`;
  }
  const est = estimate(s);
  return `✅ Свет появился, идёт заряд.\n` +
    `SOC ${f(s.soc, 0)}% · ${f(s.voltage, 1)} В · ${f(s.current, 1)} А · ${f(s.power, 0)} Вт` +
    (est ? `\nДо полного заряда ~${est.time}.` : '');
}

function statusText(s, now) {
  const lines = ['📊 Статус · Europe/Kyiv'];

  // Пауза
  if ((s.pause_until || 0) > now) {
    lines.push(`⏸ На паузе до ${kyivTime(s.pause_until)} (${kyivDate(s.pause_until)})`);
    lines.push(s.pause_ack
      ? '   ESP отпустила BMS — можно подключаться приложением JK'
      : '   жду подтверждения от ESP…');
  } else if (s.paused) {
    lines.push('⏸ ESP всё ещё отключена от BMS (пауза истекла, ждём переподключения)');
  }

  const stale = !!s.last_data && now - s.last_data > STALE_MS;
  if (stale) {
    lines.push(`⚠️ BMS не отвечает ${fmtDuration(now - s.last_data)}. Есть ли свет сейчас — неизвестно.`);
    lines.push(`Ниже старые данные на ${kyivTime(s.last_data)}:`);
  }

  if (stale) {
    if (s.mode) lines.push(`Режим был: ${MODE_ICON[s.mode]} ${MODE_LABEL[s.mode]}`);
  } else if (s.mode && s.mode_since) {
    lines.push(`Режим: ${MODE_ICON[s.mode]} ${MODE_LABEL[s.mode]} — ${fmtDuration(now - s.mode_since)} (с ${kyivTime(s.mode_since)})`);
  } else {
    lines.push('Режим: нет данных');
  }

  lines.push(`SOC ${f(s.soc, 0)}% · ${f(s.voltage, 1)} В · ${f(s.current, 1)} А · ${f(s.power, 0)} Вт`);
  lines.push(`Остаток ёмкости: ${f(s.capacity_ah, 1)} А·ч`);
  const est = stale ? null : estimate(s);
  if (est) lines.push(`Оценка: ~${est.time} (${est.label})`);

  lines.push(`Ячейки: min ${f(s.cell_min, 3)} / max ${f(s.cell_max, 3)} / Δ ${f(s.cell_delta, 3)} В`);
  lines.push(`Температура: батарея ${f(s.temp_battery)} °C, MOS ${f(s.temp_mos)} °C · циклов ${f(s.cycles, 0)}`);
  lines.push(`Данные: ${s.last_data ? fmtDuration(now - s.last_data) + ' назад' : 'нет'}`);
  lines.push(`ESP: ${s.esp_online ? 'на связи' : 'молчит'}` +
    (s.last_seen ? ` · последний пакет ${fmtDuration(now - s.last_seen)} назад` : ''));
  lines.push('ℹ️ При токе ~0 А нельзя отличить «сети нет» от «сеть есть, батарея полная».');
  return lines.join('\n');
}

// --- POST /ingest -----------------------------------------------------------
async function ingest(request, env, ctx) {
  if ((request.headers.get('X-Secret') || '') !== env.INGEST_SECRET) {
    return new Response('unauthorized', { status: 401 });
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return new Response('bad json', { status: 400 });
  }
  if (!body || typeof body !== 'object') return new Response('bad json', { status: 400 });

  const s = await readState(env);
  const now = Date.now();
  const stmts = [];
  const messages = [];
  const emit = emitter(env, now, stmts, messages);
  const prevMode = s.mode;

  const paused = body.paused === true;
  const hasCurrent = isNum(body.a);
  const hasTelemetry = hasCurrent || isNum(body.soc) || isNum(body.v) || isNum(body.ah);

  // 1) Живость ESP. Heartbeat во время паузы тоже считается.
  if (!s.esp_online) {
    s.esp_online = 1;
    if (s.last_seen) emit('esp', '📶 ESP снова на связи.');
  }
  s.last_seen = now;

  // 2) Снимок телеметрии. Пустой heartbeat не перезаписывает давние показания.
  if (hasTelemetry) {
    if (s.last_data && now - s.last_data > STALE_MS) {
      // после разрыва режим подтверждаем заново
      s.candidate = null;
      s.candidate_since = null;
      if (await bmsIsLost(env)) {
        emit('bms_back', `📶 BMS снова отвечает. Данных не было с ${kyivTime(s.last_data)} — ` +
          'если свет включали/выключали, то где-то в этом промежутке.');
      }
    }
    s.last_data = now;
    const pick = (key, keyBody) => {
      if (isNum(body[keyBody])) s[key] = body[keyBody];
    };
    pick('soc', 'soc');
    pick('voltage', 'v');
    pick('current', 'a');
    pick('power', 'w');
    pick('capacity_ah', 'ah');
    pick('cell_min', 'cmin');
    pick('cell_max', 'cmax');
    pick('cell_delta', 'cdelta');
    pick('temp_battery', 'tb');
    pick('temp_mos', 'tm');
    pick('cycles', 'cyc');
    for (let i = 1; i <= 8; i++) pick(`cell_${i}`, `c${i}`);
  }

  // 3) Состояние паузы: команда воркера + подтверждение от ESP.
  const commandPause = (s.pause_until || 0) > now;
  const wasAck = !!s.pause_ack;

  if (paused && !s.paused) s.paused_since = now;
  if (!paused) s.paused_since = null;
  s.paused = paused ? 1 : 0;

  if (paused && commandPause && !wasAck) {
    // ESP реально отпустила BMS — только теперь считаем паузу начавшейся.
    s.pause_ack = 1;
    s.pause_pending = 0;
    s.pause_overdue = 0;
    emit('pause', `⏸ Пауза подтверждена — ESP отпустила BMS. ` +
      `Подключайся приложением JK до ${kyivTime(s.pause_until)}.`);
  } else if (!paused) {
    if (s.resume_pending) {
      // /resume: ESP переподключилась
      s.pause_until = 0;
      s.pause_ack = 0;
      s.pause_pending = 0;
      s.resume_pending = 0;
      s.pause_overdue = 0;
      emit('pause', '▶️ Пауза снята, ESP снова читает BMS.');
    } else if (wasAck && commandPause) {
      // ESP вернулась раньше срока (например, собственная защита на 60 мин)
      s.pause_ack = 0;
      s.pause_pending = 1;
      s.pause_overdue = 0;
      emit('pause', '⚠️ ESP переподключилась к BMS раньше срока — пауза ещё активна, отключаю повторно.');
    } else if (wasAck) {
      // pause_until истёк естественным образом
      s.pause_until = 0;
      s.pause_ack = 0;
      s.pause_pending = 0;
      s.pause_overdue = 0;
      emit('pause', '✅ Пауза закончилась, ESP снова читает BMS.');
    }
  }

  const suppress = commandPause || paused;

  // 4) Режим с гистерезисом 30 с. Во время паузы логику замораживаем.
  if (!suppress && hasCurrent) {
    const raw = body.a < -1 ? 'battery' : body.a > 1 ? 'charging' : 'idle';
    if (!s.mode) {
      // Первый пакет: инициализируем без уведомления «свет пропал/появился».
      s.mode = raw;
      s.mode_since = now;
      s.candidate = raw;
      s.candidate_since = now;
      emit('info', `📡 Первые данные получены. Режим: ${MODE_ICON[raw]} ${MODE_LABEL[raw]}.`);
    } else if (s.candidate !== raw) {
      s.candidate = raw;
      s.candidate_since = now;
    } else if (!s.candidate_since) {
      s.candidate_since = now;
    } else if (now - s.candidate_since >= MODE_HOLD_MS && s.mode !== raw) {
      s.mode = raw;
      s.mode_since = s.candidate_since;
      if (raw === 'battery' && prevMode !== 'battery') {
        emit('power', powerLostText(s));
      } else if (raw !== 'battery' && prevMode === 'battery') {
        emit('power', powerBackText(s, raw));
      } else {
        emit('mode', `Режим: ${MODE_ICON[raw]} ${MODE_LABEL[raw]}.`);
      }
    }
  }
  if (suppress) {
    s.candidate = null;
    s.candidate_since = null;
  }

  // 5) Накопление времени по режимам (только на непрерывном потоке данных).
  if (!suppress && hasTelemetry && prevMode &&
      s.time_last_ts && now > s.time_last_ts && (now - s.time_last_ts) < 5 * 60_000) {
    stmts.push(addBatteryTimeStmt(env, kyivDate(s.time_last_ts), prevMode, now - s.time_last_ts));
  }
  s.time_last_ts = (suppress || !hasTelemetry) ? null : now;

  // 6) Однократные алерты (во время паузы не генерируются).
  if (!suppress) {
    if (isNum(s.soc) && s.soc > 25) {
      s.low20 = 0;
      s.low10 = 0;
    }
    if (s.mode === 'battery' && isNum(s.soc)) {
      if (s.soc <= 20 && !s.low20) {
        s.low20 = 1;
        const est = estimate(s);
        emit('alert', `🔋 Батарея 20% — стоит задуматься о генераторе.` +
          (est ? `\nОсталось ~${est.time} по току BMS.` : ''));
      }
      if (s.soc <= 10 && !s.low10) {
        s.low10 = 1;
        const est = estimate(s);
        emit('alert', `🚨 Батарея 10% — критично!` +
          (est ? `\nОсталось ~${est.time} по току BMS.` : ''));
      }
    }
    if (isNum(s.temp_battery)) {
      if (s.temp_battery > 45 && !s.temp_alert) {
        s.temp_alert = 1;
        emit('alert', `🌡 Батарея перегрелась: ${f(s.temp_battery)} °C (порог 45 °C).`);
      }
      if (s.temp_battery < 42) s.temp_alert = 0; // гистерезис
    }
  }

  stmts.push(writeStateStmt(env, s));
  await env.DB.batch(stmts);
  if (messages.length) {
    ctx.waitUntil(Promise.all(messages.map((m) => sendTelegram(env, m))));
  }

  // Разовый запрос переподключения (из /status). Забираем атомарно, чтобы не потерять.
  const pause = (s.pause_until || 0) > Date.now();
  const taken = await env.DB.prepare(
    'UPDATE state SET reconnect_pending = 0 WHERE id = 1 AND reconnect_pending = 1',
  ).run();

  // Ответ читает ESP: пауза активна ровно до pause_until.
  return json({ pause, reconnect: !pause && taken.meta.changes > 0 });
}

// --- POST /tg (команды) -----------------------------------------------------
const HELP = [
  'Команды (доступны только для ID из CHAT_ID):',
  '/status — режим, SOC, токи, ячейки, давность, пауза',
  '/events — последние 15 событий',
  '/today — время в каждом режиме сегодня (Europe/Kyiv)',
  '/cells — все 8 ячеек',
  '/pause [минуты] — пауза 1..60 (по умолчанию 15)',
  '/resume — снять паузу досрочно',
].join('\n');

async function telegram(request, env) {
  let upd;
  try {
    upd = await request.json();
  } catch {
    return new Response('bad json', { status: 400 });
  }
  const msg = upd.message || upd.edited_message;
  if (!msg || !msg.text) return ok();

  const chatId = String(msg.chat.id);
  // Команды и уведомления — только CHAT_ID. Остальных игнорируем молча.
  if (!chatIds(env).includes(chatId)) return ok();

  const text = msg.text.trim();
  const parts = (BUTTONS[text] || text).split(/\s+/);
  const cmd = (parts[0] || '').split('@')[0].toLowerCase();
  const args = parts.slice(1);
  let reply = '';

  try {
    const s = await readState(env);
    const now = Date.now();

    switch (cmd) {
      case '/start':
      case '/help':
        reply = HELP;
        break;

      case '/status':
        reply = statusText(s, now);
        if (s.last_data && now - s.last_data > STALE_MS &&
            !s.paused && (s.pause_until || 0) <= now) {
          if (s.last_seen && now - s.last_seen <= WATCHDOG_MS) {
            await env.DB.prepare('UPDATE state SET reconnect_pending = 1 WHERE id = 1').run();
            reply += '\n\n🔄 Переподключаюсь к BMS. Нажми «Статус» ещё раз примерно через минуту.';
          } else {
            reply += '\n\n📴 ESP молчит, переподключить BMS сейчас не получится.';
          }
        }
        break;

      case '/events': {
        const rows = await env.DB.prepare(
          'SELECT ts, text FROM events ORDER BY ts DESC, id DESC LIMIT 15',
        ).all();
        reply = rows.results.length
          ? rows.results.map((r) => `${kyivTimeSec(r.ts)}  ${r.text}`).join('\n')
          : 'Событий пока нет.';
        break;
      }

      case '/today': {
        const row = await env.DB.prepare(
          'SELECT battery_ms, charging_ms, idle_ms FROM battery_time WHERE date = ?',
        ).bind(kyivDate(now)).first();
        reply = `📅 Сегодня (${kyivDate(now)}, Europe/Kyiv)\n` +
          `🔋 На батарее: ${fmtDuration(row?.battery_ms || 0)}\n` +
          `🔌 В заряде: ${fmtDuration(row?.charging_ms || 0)}\n` +
          `⚖️ Простой: ${fmtDuration(row?.idle_ms || 0)}`;
        break;
      }

      case '/cells': {
        const cells = [];
        for (let i = 1; i <= 8; i++) {
          cells.push(`C${i}: ${f(s[`cell_${i}`], 3)} В`);
        }
        reply = `🧩 Ячейки (${kyivTime(s.last_data || now)})\n` + cells.join('\n') +
          `\nΔ = ${f(s.cell_delta, 3)} В`;
        break;
      }

      case '/pause': {
        let mins = parseInt(args[0], 10);
        if (!Number.isFinite(mins)) mins = DEFAULT_PAUSE_MIN;
        mins = Math.max(1, Math.min(MAX_PAUSE_MIN, mins));
        const until = now + mins * 60_000;
        await env.DB.prepare(
          `UPDATE state SET pause_until = ?, pause_ack = 0, pause_pending = 1,
           resume_pending = 0, pause_overdue = 0, time_last_ts = NULL WHERE id = 1`,
        ).bind(until).run();
        reply = `⏸ Пауза до ${kyivTime(until)} (${mins} мин).\n` +
          (s.paused
            ? 'ESP уже отпустила BMS — подключайся приложением JK.'
            : 'Жду подтверждения от ESP (до ~30 с), тогда напишу.');
        break;
      }

      case '/resume':
        await env.DB.prepare(
          `UPDATE state SET pause_until = 0, pause_ack = 0, pause_pending = 0,
           resume_pending = 1, pause_overdue = 0 WHERE id = 1`,
        ).run();
        reply = '▶️ Пауза снята. Жду, пока ESP снова подключится к BMS (до ~30 с).';
        break;

      default:
        reply = HELP;
    }
  } catch (e) {
    reply = `❌ Ошибка: ${e.message}`;
  }

  if (reply) await sendTelegram(env, reply, chatId);
  return ok();
}

// --- Cron: watchdog раз в минуту --------------------------------------------
async function watchdog(env) {
  const s = await readState(env);
  const now = Date.now();
  const stmts = [];
  const messages = [];
  const emit = emitter(env, now, stmts, messages);

  // Пауза «защищает» от watchdog, пока команда активна или ESP недавно отключилась.
  const pauseGuard = (s.pause_until || 0) > now ||
    (s.paused && s.paused_since && (now - s.paused_since) < 70 * 60_000);

  if (s.last_seen && now - s.last_seen > WATCHDOG_MS && s.esp_online && !pauseGuard) {
    s.esp_online = 0;
    emit('esp', '📴 ESP молчит больше 2 минут. Проверь Wi-Fi, питание и воркер.');
  } else if (s.last_seen && now - s.last_seen <= WATCHDOG_MS && !s.esp_online && !pauseGuard) {
    s.esp_online = 1;
    emit('esp', '📶 ESP снова на связи.');
  }

  // ESP на связи, но BMS по BLE не отдаёт данные.
  if (!pauseGuard && s.last_data && now - s.last_data > STALE_MS &&
      s.last_seen && now - s.last_seen <= WATCHDOG_MS && !(await bmsIsLost(env))) {
    const recentPause = await env.DB.prepare(
      "SELECT 1 FROM events WHERE kind = 'pause' AND ts > ? LIMIT 1",
    ).bind(now - STALE_MS).first();
    if (!recentPause) {
      emit('bms_lost', `⚠️ Потеряна связь с BMS (последние данные в ${kyivTime(s.last_data)}). ` +
        'Пока она не вернётся, уведомлений о свете не будет.');
    }
  }

  // Пауза по команде истекла >5 мин назад, а ESP так и не вернулась.
  if (s.pause_until && s.pause_until < now - NO_RESPONSE_LIMIT_MS &&
      s.paused && !s.pause_overdue) {
    s.pause_overdue = 1;
    emit('pause', '⚠️ Пауза истекла, но ESP всё ещё не подключена к BMS. Проверь устройство.');
  }

  stmts.push(writeStateStmt(env, s));
  await env.DB.batch(stmts);
  for (const m of messages) await sendTelegram(env, m);
}

export default {
  async fetch(request, env, ctx) {
    const path = new URL(request.url).pathname;
    if (path === '/ingest') {
      if (request.method !== 'POST') return new Response('method not allowed', { status: 405 });
      return ingest(request, env, ctx);
    }
    if (path === '/tg') {
      if (request.method !== 'POST') return new Response('method not allowed', { status: 405 });
      return telegram(request, env);
    }
    if (path === '/health') return json({ ok: true, time_zone: TZ });
    return new Response('not found', { status: 404 });
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(watchdog(env));
  },
};
