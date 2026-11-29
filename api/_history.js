const {
  commitWrites,
  toFirestoreFields,
  getProjectId,
  encodeSegment
} = require("./_firestore");

// ---------------------------------------------------------------------------
// WaitMate Phase 1 — Historical data collection for ML-based ETA prediction.
//
// Writes one immutable record per queue ticket the first time that ticket
// reaches a terminal state (seated / cancelled / no_show / expired). The
// record captures the join-time features the ML model will need (restaurant,
// party size, groups ahead, tables, day of week, time of day) together with
// the actual waiting time (the label), which is only known once the ticket
// leaves the queue.
//
// Design rules:
//   * Preserves every existing Firestore collection/field — only adds two new
//     collections (queue_history, queue_history_test).
//   * Idempotent: document id is `h_<ticket_id>`, so re-writing the same ticket
//     overwrites rather than duplicating (no duplicate records).
//   * Never stores PII (no phone numbers, no customer names — ticket_id and
//     restaurant_id are pseudonymous only).
//   * Test data is written to queue_history_test and flagged is_test=true so it
//     is clearly separated from real queue_history records.
//   * Timestamps are epoch milliseconds (UTC) plus an Asia/Kolkata (IST)
//     string; day-of-week / hour-of-day are derived in IST.
// ---------------------------------------------------------------------------

const HISTORY_COLLECTION = "queue_history";
const HISTORY_TEST_COLLECTION = "queue_history_test";

const TERMINAL_STATES = new Set(["seated", "cancelled", "no_show", "expired"]);

function isTerminalStatus(status) {
  return TERMINAL_STATES.has(String(status || "").toLowerCase());
}

function toIST(ms) {
  return new Date(ms).toLocaleString("en-IN", { timeZone: "Asia/Kolkata" }) + " IST";
}

// Return calendar components (weekday, hour, weekend flag) in Asia/Kolkata.
function istComponents(ms) {
  const d = new Date(ms);
  const parts = new Intl.DateTimeFormat("en-IN", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    weekday: "long",
    hour12: false
  }).formatToParts(d);
  const get = (type) => {
    const found = parts.find((p) => p.type === type);
    return found ? found.value : "";
  };
  const weekdays = [
    "Sunday",
    "Monday",
    "Tuesday",
    "Wednesday",
    "Thursday",
    "Friday",
    "Saturday"
  ];
  const dayOfWeek = get("weekday");
  const dayOfWeekIndex = weekdays.indexOf(dayOfWeek);
  const hourOfDay = Number(get("hour")) || 0;
  return {
    dayOfWeek: dayOfWeek || "",
    dayOfWeekIndex: dayOfWeekIndex >= 0 ? dayOfWeekIndex : 0,
    hourOfDay,
    isWeekend: dayOfWeekIndex === 0 || dayOfWeekIndex === 6
  };
}

function mealWindowForHour(hour) {
  if (hour >= 7 && hour < 11) return "Breakfast";
  if (hour >= 11 && hour < 15) return "Lunch";
  if (hour >= 15 && hour < 17) return "Snacks";
  if (hour >= 17 && hour < 22) return "Dinner";
  return "Late Night";
}

// A Firestore `set` write (create-or-overwrite) so re-recording the same
// ticket is idempotent and never creates duplicate rows.
function setDocWrite(collection, id, fields) {
  return {
    set: {
      name: `projects/${getProjectId()}/databases/(default)/documents/${encodeSegment(collection)}/${encodeSegment(id)}`,
      fields: toFirestoreFields(fields)
    }
  };
}

// Build a canonical history record from a normalized queue entry. Does NOT
// touch Firestore — pure data transformation, easy to unit test.
function buildHistoryRecord(ticket, terminalStatus, terminalAtMs, opts = {}) {
  const joinedMs =
    Number(ticket.joined_at || ticket.created_at || Date.now()) || Date.now();
  const elapsedMins = Math.floor((terminalAtMs - joinedMs) / 60000);
  // For a seated ticket the backend already persists actual_wait_mins (computed
  // at seating time). For cancelled / no_show / expired the persisted value is
  // just the join-time placeholder (0), so the "actual wait" is the censored
  // elapsed time from join to the terminal state.
  let actualWait;
  if (terminalStatus === "seated" && ticket.actual_wait_mins != null && Number(ticket.actual_wait_mins) > 0) {
    actualWait = Math.max(1, Number(ticket.actual_wait_mins));
  } else {
    actualWait = Math.max(0, elapsedMins);
    if (terminalStatus === "seated") actualWait = Math.max(1, actualWait);
  }
  const comp = istComponents(joinedMs);
  const promised =
    Number(ticket.promised_wait_mins !== undefined
      ? ticket.promised_wait_mins
      : ticket.estimated_wait_mins) || 0;
  const availableTables = Math.max(0, Number(ticket.available_tables_at_join || 0));
  const totalTables = Math.max(1, Number(ticket.total_tables_at_join || 0));
  return {
    ticket_id: ticket.id,
    restaurant_id: ticket.restaurant_id || "",
    restaurant_name: ticket.restaurant_name || "",
    status: String(terminalStatus || "").toLowerCase(),
    joined_at_ms: joinedMs,
    joined_at_ist: toIST(joinedMs),
    terminal_at_ms: Number(terminalAtMs) || Date.now(),
    terminal_at_ist: toIST(Number(terminalAtMs) || Date.now()),
    actual_wait_mins: Math.max(0, Math.round(actualWait)),
    promised_wait_mins: Math.max(0, Math.round(promised)),
    estimated_wait_mins: Math.max(0, Math.round(promised)),
    party_size: Math.max(1, Number(ticket.party_size || 1)),
    parties_ahead_at_join: Math.max(0, Number(ticket.parties_ahead_at_join || 0)),
    available_tables_at_join: Math.max(0, availableTables),
    total_tables_at_join: Math.max(1, totalTables),
    occupied_tables_at_join: Math.max(0, totalTables - availableTables),
    channel: ticket.channel || "remote",
    source: ticket.source || "remote",
    day_of_week: comp.dayOfWeek,
    day_of_week_index: comp.dayOfWeekIndex,
    hour_of_day: comp.hourOfDay,
    is_weekend: comp.isWeekend,
    meal_window: mealWindowForHour(comp.hourOfDay),
    // Outcome classification for ML training: seated tickets are the primary
    // training examples (actual_wait_mins = true wait time). Cancelled /
    // no_show / expired are censored observations kept for separate analysis.
    outcome_type: String(terminalStatus || "").toLowerCase(),
    is_seated: String(terminalStatus || "").toLowerCase() === "seated",
    is_test: Boolean(opts.is_test),
    created_at: Date.now()
  };
}

// Persist a single history record for a terminal ticket. Idempotent (same
// ticket_id -> same document). Returns the record on success.
async function writeHistoryRecord(ticket, terminalStatus, terminalAtMs, opts = {}) {
  const record = buildHistoryRecord(ticket, terminalStatus, terminalAtMs, opts);
  const collection = opts.is_test ? HISTORY_TEST_COLLECTION : HISTORY_COLLECTION;
  const docId = `h_${record.ticket_id}`;
  await commitWrites([setDocWrite(collection, docId, record)]);
  return { ...record, id: docId };
}

// Convenience: write a history record when a ticket just moved to a terminal
// state. Safe to call multiple times for the same ticket (idempotent).
async function recordTerminalTransition(ticket, terminalStatus, terminalAtMs, opts = {}) {
  if (!isTerminalStatus(terminalStatus)) return null;
  return writeHistoryRecord(ticket, terminalStatus, terminalAtMs, opts);
}

module.exports = {
  HISTORY_COLLECTION,
  HISTORY_TEST_COLLECTION,
  TERMINAL_STATES,
  isTerminalStatus,
  buildHistoryRecord,
  writeHistoryRecord,
  recordTerminalTransition,
  setDocWrite
};
