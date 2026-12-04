"use strict";

const crypto = require("crypto");

// ---------------------------------------------------------------------------
// WaitMate structured logging layer.
//
// Emits one JSON record per log line with timestamp, severity, event name,
// request/correlation id, route and non-sensitive context. Secrets are
// redacted. Logging failures are trapped so they can never crash a request.
//
// No paid monitoring service is used. `setErrorMonitor()` provides a clean
// integration point for an external error-monitoring service; it is a no-op
// until an implementer wires one in and verifies it.
// ---------------------------------------------------------------------------

const REDACTED = "[REDACTED]";

// Keys (substring match, case-insensitive) whose values are always redacted.
const SENSITIVE_KEYS = [
  "password", "passwd", "pwd", "session", "cookie", "authorization",
  "access_token", "share_token", "token", "private_key", "client_email",
  "service_account", "firebase", "gcloud", "api_key", "secret"
];

function isSensitiveKey(key) {
  const k = String(key || "").toLowerCase();
  return SENSITIVE_KEYS.some(s => k === s || k.includes(s));
}

function redactValue(key, value) {
  if (value === undefined || value === null) return value;
  if (typeof value === "string") return isSensitiveKey(key) ? REDACTED : value;
  if (Array.isArray(value)) return value.map((v, i) => redactValue(String(i), v));
  if (typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = redactValue(k, v);
    }
    return out;
  }
  return value;
}

// Redact sensitive fields from an object, never throwing.
function redact(obj) {
  try { return redactValue(null, obj); } catch (_) { return REDACTED; }
}

let correlationId = "";

function setCorrelationId(id) { correlationId = String(id || ""); }
function getCorrelationId() { return correlationId || null; }
function clearCorrelationId() { correlationId = ""; }

// Derive a route-like path from an incoming request URL for log records.
function extractRoute(request) {
  try {
    const url = request && (request.url || request.path || "");
    const u = String(url);
    let pathname = u;
    if (u.startsWith("http")) {
      pathname = new URL(u).pathname;
    }
    return pathname || null;
  } catch (_) { return null; }
}

function generateCorrelationId() {
  return `req_${Date.now().toString(36)}_${crypto.randomBytes(4).toString("hex")}`;
}

// Bind a logger to a single incoming request: extracts/assigns a correlation
// id and returns methods pre-bound to the request's route. Each serverless
// invocation is isolated, so the module-level correlation id is safe here.
function requestLogger(request) {
  const route = extractRoute(request);
  const headers = request && request.headers ? request.headers : {};
  const incoming = headers["x-request-id"] || headers["X-Request-Id"];
  const cid = incoming || generateCorrelationId();
  setCorrelationId(cid);
  return {
    correlationId: cid,
    route,
    info: (event, context) => info(event, route, context),
    warn: (event, context) => warn(event, route, context),
    error: (event, context, err) => error(event, route, context, err),
    debug: (event, context) => debug(event, route, context)
  };
}

function nowIso() { return new Date().toISOString(); }

const LOG_LEVELS = ["debug", "info", "warn", "error"];

function makeRecord(severity, event, route, context, err) {
  const record = {
    timestamp: nowIso(),
    severity,
    event: event || null,
    route: route || null,
    request_id: getCorrelationId()
  };
  if (context && typeof context === "object" && Object.keys(context).length) {
    record.context = redact(context);
  }
  if (err) {
    record.error = { message: String(err.message || err) };
    if (err.status) record.error.status = err.status;
    if (err.code) record.error.code = err.code;
    // Never emit the full stack trace to logs.
  }
  return record;
}

function emit(severity, event, route, context, err) {
  // Logging failures must never crash application requests.
  try {
    const line = JSON.stringify(makeRecord(severity, event, route, context, err));
    if (severity === "error" || severity === "warn") {
      console.error(line);
    } else {
      console.log(line);
    }
  } catch (_) {
    try {
      console.error(JSON.stringify({ timestamp: nowIso(), severity: "error", event: "logger_failure" }));
    } catch (__) { /* last resort: silence */ }
  }
}

function debug(event, route, context) { emit("debug", event, route, context); }
function info(event, route, context) { emit("info", event, route, context); }
function warn(event, route, context) { emit("warn", event, route, context); }
function error(event, route, context, err) { emit("error", event, route, context, err); }

// External error-monitoring integration point. Not operational unless an
// implementer wires in a monitor and verifies it.
let errorMonitor = null;
let errorBuffer = [];
const MAX_ERROR_BUFFER = 50;
function setErrorMonitor(monitor) { errorMonitor = monitor; }
function getErrorMonitor() { return errorMonitor; }
function captureException(err, context) {
  if (errorMonitor && typeof errorMonitor.captureException === "function") {
    try { errorMonitor.captureException(err, redact(context || {})); } catch (_) { /* never throw */ }
  }
  // Also retain in an internal bounded buffer so captured exceptions are
  // available for inspection/testing even when no external monitor is wired.
  try {
    errorBuffer.push({
      timestamp: nowIso(),
      message: String(err.message || err),
      status: err.status || null,
      code: err.code || null,
      context: redact(context || {})
    });
    if (errorBuffer.length > MAX_ERROR_BUFFER) errorBuffer.shift();
  } catch (_) { /* never throw */ }
  error("uncaught_exception", null, context, err);
}
function getErrorBuffer() { return errorBuffer.slice(); }
function clearErrorBuffer() { errorBuffer = []; }
function flushErrors() {
  const copy = errorBuffer.slice();
  errorBuffer = [];
  return copy;
}

module.exports = {
  debug, info, warn, error,
  setCorrelationId, getCorrelationId, clearCorrelationId,
  requestLogger,
  redact, LOG_LEVELS,
  setErrorMonitor, getErrorMonitor, captureException,
  getErrorBuffer, clearErrorBuffer, flushErrors
};
