/**
 * server.js — NQ Rules Dashboard
 *
 * What this does:
 * - Serves your dashboard (index.html + style.css) on http://localhost:3000
 * - Accepts TradingView webhook POSTs at /webhook (JSON)
 * - Stores the latest state and exposes it at /state for the webpage
 *
 * Works with BOTH of these payload formats:
 * - "dailyProfile": "1a"
 * - "dailyProfile": { "code": "1a" }
 */

const express = require("express");
const path = require("path");

const app = express();
const PORT = process.env.PORT || 3000;

// ---- Middleware ----
app.use(express.json({ limit: "1mb" }));
app.use(express.urlencoded({ extended: true }));

// Serve static files in this folder (index.html, style.css, etc.)
app.use(express.static(__dirname));

// ---- Helpers ----
function nowNYString() {
  try {
    return new Date().toLocaleString("en-US", {
      timeZone: "America/New_York",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  } catch (e) {
    return new Date().toISOString();
  }
}

function normStr(v) {
  if (typeof v === "string") return v.trim();
  if (v === null || v === undefined) return "";
  return String(v).trim();
}

function lower(v) {
  return normStr(v).toLowerCase();
}

function asBool(v) {
  if (typeof v === "boolean") return v;
  const s = lower(v);
  if (s === "true" || s === "1" || s === "yes") return true;
  if (s === "false" || s === "0" || s === "no") return false;
  return undefined;
}

function safeDailyProfile(payload) {
  // Accept: payload.dailyProfile as string OR object {code:"1a"}
  if (typeof payload?.dailyProfile === "string") return payload.dailyProfile.trim();
  if (payload?.dailyProfile && typeof payload.dailyProfile.code === "string") return payload.dailyProfile.code.trim();
  return "";
}

function isBiasDefined(bias) {
  const b = lower(bias);
  return b === "bull" || b === "bear";
}

function isBiasAligned(b4h, b1h) {
  const a = lower(b4h);
  const b = lower(b1h);
  if (!isBiasDefined(a) || !isBiasDefined(b)) return false;
  return a === b;
}

function sweepLabel(level) {
  // level examples: AsiaLow, AsiaHigh, LondonLow, LondonHigh, none
  const lv = normStr(level);
  if (!lv || lower(lv) === "none") return "";
  // Make it pretty
  return lv
    .replace("AsiaLow", "Asia lows")
    .replace("AsiaHigh", "Asia highs")
    .replace("LondonLow", "London lows")
    .replace("LondonHigh", "London highs");
}

function computeSmtSupports(smtObj, alignedBias /* bull/bear */) {
  // Returns: "yes" | "warn" | "no" | "none"
  const bias = lower(alignedBias);

  const tfs = [
    { tf: "1H", v: lower(smtObj?.h1) },
    { tf: "15m", v: lower(smtObj?.m15) },
    { tf: "5m", v: lower(smtObj?.m5) },
  ];

  const votes = tfs
    .map(x => x.v)
    .filter(v => v === "bull" || v === "bear" || v === "none");

  const hasSignal = votes.some(v => v === "bull" || v === "bear");
  if (!hasSignal) return "none";

  const supports = votes.some(v => v === bias);
  const conflicts = votes.some(v => (v === "bull" || v === "bear") && v !== bias);

  if (supports && !conflicts) return "yes";
  if (supports && conflicts) return "warn";
  if (!supports && conflicts) return "no";
  return "none";
}

function waitingForText(checklist, payload) {
  // Friendly “what’s missing next?” text
  if (!checklist.bias4hDefined) return "Define 4H bias";
  if (!checklist.bias1hDefined) return "Define 1H bias";
  if (!checklist.biasAligned) return "Align 4H + 1H bias";
  if (!checklist.nyOpenWindow) return "Wait for NY open window (9:30–11:00 NY)";
  if (!checklist.sweepDone) return "Wait for Asia/London sweep";
  if (!checklist.bosDone) return "Confirm BOS close";
  if (!checklist.retraceDone) return "Wait for retrace to FVG/OB/EQ";
  if (checklist.smtSupports === "no") return "SMT conflicts — wait for SMT support";
  if (checklist.smtSupports === "warn") return "SMT mixed — proceed with caution";
  return "All conditions met";
}

// ---- In-memory state ----
let STATE = {
  receivedAtNY: null,

  // Raw/normalized top-level fields
  bias4h: "",
  bias1h: "",
  nyOpenWindow: false,
  dailyProfile: { code: "" },

  sweep: { status: "none", level: "none" },
  bos: { status: false, tf: "1" },
  entryZone: { touched: false, type: "FVG" },
  smt: { h1: "none", m15: "none", m5: "none" },

  status: {
    entryReady: false,
    directionToTrade: "neutral",
    waitingFor: "Waiting for data…",
  },

  checklist: {
    bias4hDefined: false,
    bias1hDefined: false,
    biasAligned: false,
    nyOpenWindow: false,
    sweepDone: false,
    bosDone: false,
    retraceDone: false,
    smtSupports: "none", // yes | warn | no | none
  },
};

// ---- Core: update state from payload ----
function applyPayload(payload) {
  const b4 = lower(payload?.bias4h);
  const b1 = lower(payload?.bias1h);

  const ny = asBool(payload?.nyOpenWindow);
  const dir = lower(payload?.status?.directionToTrade || payload?.directionToTrade);

  const dp = safeDailyProfile(payload);

  const sweepStatus = lower(payload?.sweep?.status);
  const sweepLevel = normStr(payload?.sweep?.level);

  const bosStatus = asBool(payload?.bos?.status);
  const bosTF = normStr(payload?.bos?.tf || payload?.bosTF);

  const retraceTouched = asBool(payload?.entryZone?.touched);
  const retraceType = normStr(payload?.entryZone?.type);

  const smt = {
    h1: lower(payload?.smt?.h1),
    m15: lower(payload?.smt?.m15),
    m5: lower(payload?.smt?.m5),
  };

  // Normalize into STATE
  STATE.receivedAtNY = nowNYString();
  STATE.bias4h = b4 || STATE.bias4h;
  STATE.bias1h = b1 || STATE.bias1h;

  if (typeof ny === "boolean") STATE.nyOpenWindow = ny;

  STATE.dailyProfile = { code: dp || STATE.dailyProfile.code || "" };

  STATE.sweep = {
    status: sweepStatus || STATE.sweep.status || "none",
    level: sweepLevel || STATE.sweep.level || "none",
  };

  STATE.bos = {
    status: typeof bosStatus === "boolean" ? bosStatus : (STATE.bos.status || false),
    tf: bosTF || STATE.bos.tf || "1",
  };

  STATE.entryZone = {
    touched: typeof retraceTouched === "boolean" ? retraceTouched : (STATE.entryZone.touched || false),
    type: retraceType || STATE.entryZone.type || "FVG",
  };

  STATE.smt = {
    h1: smt.h1 || STATE.smt.h1 || "none",
    m15: smt.m15 || STATE.smt.m15 || "none",
    m5: smt.m5 || STATE.smt.m5 || "none",
  };

  STATE.status.directionToTrade = dir || STATE.status.directionToTrade || "neutral";

  // ---- Checklist logic ----
  const bias4hDefined = isBiasDefined(STATE.bias4h);
  const bias1hDefined = isBiasDefined(STATE.bias1h);
  const biasAligned = isBiasAligned(STATE.bias4h, STATE.bias1h);

  const nyOpenWindow = !!STATE.nyOpenWindow;

  const sweepDone = lower(STATE.sweep.status) === "buy" || lower(STATE.sweep.status) === "sell";
  const bosDone = !!STATE.bos.status;
  const retraceDone = !!STATE.entryZone.touched;

  const smtSupports = biasAligned
    ? computeSmtSupports(STATE.smt, STATE.bias4h)
    : "none";

  STATE.checklist = {
    bias4hDefined,
    bias1hDefined,
    biasAligned,
    nyOpenWindow,
    sweepDone,
    bosDone,
    retraceDone,
    smtSupports, // yes|warn|no|none
  };

  // ---- Entry Ready + Waiting For ----
  // You can tune this rule anytime.
  const entryReady =
    biasAligned &&
    nyOpenWindow &&
    sweepDone &&
    bosDone &&
    retraceDone &&
    (smtSupports === "yes" || smtSupports === "warn" || smtSupports === "none"); // allow warn/none if you want

  // Set banner “waitingFor” text:
  let waitingFor = waitingForText(STATE.checklist, payload);

  // Extra detail: show sweep label when waiting or ready
  if (sweepDone) {
    const lbl = sweepLabel(STATE.sweep.level);
    if (lbl) waitingFor = `Swept ${lbl}`;
    else waitingFor = "Sweep completed";
  }

  STATE.status.entryReady = !!entryReady;
  STATE.status.waitingFor = waitingFor;
}

// ---- Routes ----

// Dashboard
app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "index.html"));
});

// TradingView webhook target
app.post("/webhook", (req, res) => {
  try {
    const payload = req.body;

    // Basic guard: must be an object
    if (!payload || typeof payload !== "object") {
      return res.status(400).json({ ok: false, error: "Invalid JSON payload" });
    }

    applyPayload(payload);

    return res.json({ ok: true });
  } catch (err) {
    console.error("WEBHOOK ERROR:", err);
    return res.status(500).json({ ok: false, error: String(err?.message || err) });
  }
});

// State for the webpage
app.get("/state", (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.json(STATE);
});

// Optional: quick manual test in your browser
// Open: http://localhost:3000/test
app.get("/test", (req, res) => {
  const sample = {
    bias4h: "bull",
    bias1h: "bull",
    nyOpenWindow: true,
    dailyProfile: { code: "1a" },
    sweep: { status: "buy", level: "LondonLow" },
    bos: { status: true, tf: "1" },
    entryZone: { touched: true, type: "FVG" },
    smt: { h1: "bull", m15: "bull", m5: "none" },
    status: { directionToTrade: "long" },
  };

  applyPayload(sample);
  res.redirect("/");
});

// ---- Start ----
app.listen(PORT, () => {
  console.log(`Server running at http://localhost:${PORT}`);
  console.log(`Webhook endpoint: http://localhost:${PORT}/webhook`);
});
