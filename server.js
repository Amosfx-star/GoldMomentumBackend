
"use strict";

const express = require("express");
const cors = require("cors");
const { Pool } = require("pg");

const app = express();

app.use(cors());
app.use(express.json({ limit: "10kb" }));

const PORT = process.env.PORT || 3000;
const TWELVE_DATA_API_KEY = process.env.TWELVE_DATA_API_KEY;
const DATABASE_URL = process.env.DATABASE_URL;
const SIMULATOR_API_KEY = process.env.SIMULATOR_API_KEY;

// SAFETY: Real broker execution is permanently disabled.
const TRADE_EXECUTION = false;

const STRATEGY = {
  symbol: "XAU/USD",
  entryInterval: "5min",
  trendInterval: "1h",
  entryTimeframe: "M5",
  trendTimeframe: "H1",
  fastEMA: 9,
  slowEMA: 21,
  minConfirmations: 3,
  riskReward: 2,
  useEMAFilter: true,
  structureLookback: 20,
  patternLookback: 10,
  sessionTimezone: "Africa/Nairobi",
  pocBinSize: 0.50,
  m5History: 500
};

const RISK = {
  riskPercent: 1,
  maxDailyLossUSD: 80,
  maxConsecutiveLosses: 3,
  maxOpenTrades: 1,
  safetyFactor: 0.90,
  defaultBalanceUSD: 4000,
  contractSize: 100,
  lotStep: 0.01,
  minLot: 0.01
};

if (!DATABASE_URL) {
  throw new Error("DATABASE_URL is not configured");
}
if (!TWELVE_DATA_API_KEY) {
  throw new Error("TWELVE_DATA_API_KEY is not configured");
}
if (!SIMULATOR_API_KEY) {
  throw new Error("SIMULATOR_API_KEY is not configured");
}

// =====================================================
// SUPABASE POSTGRESQL
// =====================================================

const pool = new Pool({
  connectionString: DATABASE_URL,
  ssl: { rejectUnauthorized: false },
  max: 3,
  connectionTimeoutMillis: 15000,
  idleTimeoutMillis: 30000
});

pool.on("error", (err) => {
  console.error("PostgreSQL idle connection error:", err.message);
});

function kenyaDate() {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: STRATEGY.sessionTimezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(new Date());

  const get = (type) =>
    parts.find((p) => p.type === type).value;

  return `${get("year")}-${get("month")}-${get("day")}`;
}

async function initDB() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS bot_state (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      day DATE NOT NULL,
      daily_loss NUMERIC NOT NULL DEFAULT 0,
      consecutive_losses INTEGER NOT NULL DEFAULT 0,
      open_trade JSONB,
      next_trade_id INTEGER NOT NULL DEFAULT 1
    )
  `);

  await pool.query(`
    INSERT INTO bot_state
      (id, day, daily_loss, consecutive_losses,
       open_trade, next_trade_id)
    VALUES (1, $1, 0, 0, NULL, 1)
    ON CONFLICT (id) DO NOTHING
  `, [kenyaDate()]);

  console.log("Supabase database initialized");
}

async function getState(client = pool) {
  const result = await client.query(
    "SELECT * FROM bot_state WHERE id = 1"
  );

  if (!result.rows.length) {
    throw new Error("bot_state row is missing");
  }

  let state = result.rows[0];

  if (String(state.day).slice(0, 10) !== kenyaDate()) {
    await client.query(`
      UPDATE bot_state
      SET day = $1, daily_loss = 0, consecutive_losses = 0
      WHERE id = 1
    `, [kenyaDate()]);

    const refreshed = await client.query(
      "SELECT * FROM bot_state WHERE id = 1"
    );

    state = refreshed.rows[0];
  }

  return state;
}

async function withLockedState(callback) {
  const client = await pool.connect();

  try {
    await client.query("BEGIN");
    await client.query(
      "SELECT pg_advisory_xact_lock(76432001)"
    );

    const state = await getState(client);
    const result = await callback(client, state);

    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// =====================================================
// SIMULATOR AUTHENTICATION
// Header: x-simulator-key
// =====================================================

function requireSimulatorKey(req, res, next) {
  const supplied = req.get("x-simulator-key");

  if (
    typeof supplied !== "string" ||
    supplied.length !== SIMULATOR_API_KEY.length ||
    supplied !== SIMULATOR_API_KEY
  ) {
    return res.status(401).json({
      error: "Unauthorized: valid simulator key required",
      tradeExecution: TRADE_EXECUTION
    });
  }

  next();
}

// =====================================================
// TIME HELPERS
// =====================================================

function candleTimestamp(candle) {
  if (typeof candle.datetime !== "string") {
    return NaN;
  }

  const value = candle.datetime.trim();
  const hasZone = /(?:Z|[+-]\d{2}:\d{2})$/i.test(value);
  const normalized = value.includes("T")
    ? value
    : value.replace(" ", "T");

  return Date.parse(hasZone ? normalized : normalized + "Z");
}

function getKenyaSessionStart(now = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: STRATEGY.sessionTimezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(now);

  const get = (type) =>
    parts.find((p) => p.type === type).value;

  // Kenya is UTC+3 throughout the year.
  return Date.UTC(
    Number(get("year")),
    Number(get("month")) - 1,
    Number(get("day"))
  ) - 3 * 60 * 60 * 1000;
}

function completedCandles(candles, intervalMinutes) {
  const now = Date.now();

  return candles.filter((c) => {
    const timestamp = candleTimestamp(c);

    return Number.isFinite(timestamp) &&
      timestamp + intervalMinutes * 60000 <= now;
  });
}

// =====================================================
// VOLUME DIAGNOSTICS
// =====================================================

// Preserve the distinction between null, missing, zero,
// negative, empty and non-numeric provider values.
// No missing volume is ever fabricated.

function getVolumeStatus(value, fieldExists = true) {
  if (!fieldExists || value === undefined) {
    return "missing";
  }

  if (value === null) {
    return "null";
  }

  if (typeof value === "string" && value.trim() === "") {
    return "empty";
  }

  if (
    typeof value !== "number" &&
    typeof value !== "string"
  ) {
    return "invalid";
  }

  const number = Number(value);

  if (!Number.isFinite(number)) {
    return "invalid";
  }

  if (number < 0) {
    return "negative";
  }

  if (number === 0) {
    return "zero";
  }

  return "positive";
}

function summarizeVolume(candles) {
  const counts = {
    totalCandles: candles.length,
    positiveVolume: 0,
    nullVolume: 0,
    missingVolume: 0,
    emptyVolume: 0,
    zeroVolume: 0,
    negativeVolume: 0,
    invalidVolume: 0
  };

  for (const candle of candles) {
    switch (candle.volumeStatus) {
      case "positive":
        counts.positiveVolume++;
        break;
      case "null":
        counts.nullVolume++;
        break;
      case "missing":
        counts.missingVolume++;
        break;
      case "empty":
        counts.emptyVolume++;
        break;
      case "zero":
        counts.zeroVolume++;
        break;
      case "negative":
        counts.negativeVolume++;
        break;
      default:
        counts.invalidVolume++;
        break;
    }
  }

  counts.nullOrMissingVolume =
    counts.nullVolume + counts.missingVolume;

  counts.volumeUnusable =
    counts.totalCandles - counts.positiveVolume;

  counts.volumeUsableForPOC =
    counts.totalCandles > 0 &&
    counts.positiveVolume === counts.totalCandles;

  counts.note =
    "Positive provider values are not independently verified as actual traded volume.";

  return counts;
}

// Only allow safe, non-secret provider metadata into responses.
function getProviderMetadata(meta) {
  if (!meta || typeof meta !== "object") {
    return {
      available: false,
      reason: "Provider did not return metadata"
    };
  }

  const result = {};

  for (const key of [
    "symbol",
    "interval",
    "type",
    "exchange",
    "currency_base",
    "currency_quote",
    "name"
  ]) {
    if (
      typeof meta[key] === "string" ||
      typeof meta[key] === "number"
    ) {
      result[key] = meta[key];
    }
  }

  return {
    available: Object.keys(result).length > 0,
    ...result
  };
}

// =====================================================
// TWELVE DATA
// =====================================================

async function fetchCandles(interval, outputsize = 100) {
  const url = new URL(
    "https://api.twelvedata.com/time_series"
  );

  url.searchParams.set("symbol", STRATEGY.symbol);
  url.searchParams.set("interval", interval);
  url.searchParams.set("outputsize", String(outputsize));
  url.searchParams.set("apikey", TWELVE_DATA_API_KEY);
  url.searchParams.set("format", "JSON");
  url.searchParams.set("timezone", "UTC");
  url.searchParams.set("order", "ASC");

  const response = await fetch(url, {
    signal: AbortSignal.timeout(20000)
  });

  if (!response.ok) {
    throw new Error(`Twelve Data HTTP ${response.status}`);
  }

  const data = await response.json();

  if (
    data.status === "error" ||
    data.code ||
    !Array.isArray(data.values)
  ) {
    throw new Error(
      `Twelve Data error: ${data.message || "No candle values returned"}`
    );
  }

  const providerMetadata = getProviderMetadata(data.meta);

  const candles = data.values.map((c) => {
    const fieldExists =
      Object.prototype.hasOwnProperty.call(c, "volume");

    const volumeStatus = getVolumeStatus(
      c.volume,
      fieldExists
    );

    return {
      datetime: c.datetime,
      open: Number(c.open),
      high: Number(c.high),
      low: Number(c.low),
      close: Number(c.close),
      volume:
        volumeStatus === "positive"
          ? Number(c.volume)
          : null,
      volumeStatus
    };
  }).filter((c) =>
    typeof c.datetime === "string" &&
    Number.isFinite(candleTimestamp(c)) &&
    Number.isFinite(c.open) &&
    Number.isFinite(c.high) &&
    Number.isFinite(c.low) &&
    Number.isFinite(c.close) &&
    c.high >= c.low
  );

  candles.sort(
    (a, b) => candleTimestamp(a) - candleTimestamp(b)
  );

  // Attach metadata without adding a fake candle or changing
  // the array's normal JSON serialization.
  Object.defineProperty(candles, "providerMetadata", {
    value: providerMetadata,
    enumerable: false
  });

  if (candles.length < 30) {
    throw new Error("Not enough candles for indicator calculation");
  }

  return candles;
}

// =====================================================
// SESSION POC
//
// Estimated candle-volume profile only.
// Each candle's volume is assigned to its HLC3 price bin.
// This is NOT a true tick-level volume-at-price profile.
// =====================================================

function calculateSessionPOC(sessionCandles) {
  const sessionStart = getKenyaSessionStart();
  const binSize = STRATEGY.pocBinSize;

  const candles = sessionCandles.filter((c) => {
    const time = candleTimestamp(c);
    return Number.isFinite(time) && time >= sessionStart;
  });

  const volumeDiagnostics = summarizeVolume(candles);

  const unavailable = (reason, profileCount = 0) => ({
    available: false,
    method: "estimated_candle_volume_at_price",
    volumeType: "unverified",
    sessionTimezone: STRATEGY.sessionTimezone,
    sessionStartUTC: new Date(sessionStart).toISOString(),
    priceBinSize: binSize,
    poc: null,
    candlesUsed: 0,
    sessionCandlesAvailable: candles.length,
    profileCandlesEligible: profileCount,
    volumeDiagnostics,
    reason
  });

  if (candles.length < 12) {
    return unavailable(
      "Insufficient completed candles in the current session"
    );
  }

  const firstTime = candleTimestamp(candles[0]);

  if (
    !Number.isFinite(firstTime) ||
    firstTime > sessionStart + 5 * 60 * 1000
  ) {
    return unavailable(
      "Available history does not reach the start of the Kenya session"
    );
  }

  // Exclude the latest completed candle from the profile.
  const profileCandles = candles.slice(0, -1);

  const profileVolumeDiagnostics =
    summarizeVolume(profileCandles);

  // Strict fail-safe: every profile candle must have valid,
  // positive provider volume. Do not silently skip bad candles.
  if (
    profileCandles.some((c) =>
      c.volumeStatus !== "positive" ||
      !Number.isFinite(c.volume) ||
      c.volume <= 0
    )
  ) {
    return {
      ...unavailable(
        "Volume is missing, null, zero, negative or invalid in one or more profile candles",
        profileCandles.length
      ),
      profileVolumeDiagnostics
    };
  }

  const bins = new Map();

  for (const candle of profileCandles) {
    const typicalPrice =
      (candle.high + candle.low + candle.close) / 3;

    const bin =
      Math.round(typicalPrice / binSize) * binSize;

    bins.set(bin, (bins.get(bin) || 0) + candle.volume);
  }

  if (!bins.size) {
    return {
      ...unavailable(
        "No valid price-volume bins were produced",
        profileCandles.length
      ),
      profileVolumeDiagnostics
    };
  }

  let poc = null;
  let highestVolume = -Infinity;

  for (const [price, volume] of bins.entries()) {
    if (volume > highestVolume) {
      highestVolume = volume;
      poc = price;
    }
  }

  return {
    available: true,
    method: "estimated_candle_volume_at_price",
    volumeType: "provider volume; meaning not independently verified",
    sessionTimezone: STRATEGY.sessionTimezone,
    sessionStartUTC: new Date(sessionStart).toISOString(),
    priceBinSize: binSize,
    poc: Number(poc.toFixed(2)),
    estimatedVolumeAtPOC: highestVolume,
    candlesUsed: profileCandles.length,
    sessionCandlesAvailable: candles.length,
    profileVolumeDiagnostics,
    reason:
      "Approximation only: candle volume assigned to HLC3; not a true traded-volume profile."
  };
}

function getPOCConfirmation(sessionCandles, pocResult) {
  if (!pocResult.available || sessionCandles.length < 2) {
    return {
      bullishPOC: false,
      bearishPOC: false
    };
  }

  const last = sessionCandles[sessionCandles.length - 1];
  const previous = sessionCandles[sessionCandles.length - 2];
  const poc = pocResult.poc;

  return {
    bullishPOC:
      last.close > poc &&
      (last.low <= poc || previous.close <= poc),

    bearishPOC:
      last.close < poc &&
      (last.high >= poc || previous.close >= poc)
  };
}

// =====================================================
// INDICATORS
// =====================================================

function emaSeries(values, period) {
  if (values.length < period) return [];

  const result = [];
  const multiplier = 2 / (period + 1);

  let ema = values.slice(0, period)
    .reduce((sum, value) => sum + value, 0) / period;

  result[period - 1] = ema;

  for (let i = period; i < values.length; i++) {
    ema = values[i] * multiplier + ema * (1 - multiplier);
    result[i] = ema;
  }

  return result;
}

function lastValid(series) {
  for (let i = series.length - 1; i >= 0; i--) {
    if (Number.isFinite(series[i])) return series[i];
  }
  return null;
}

function getEMAs(candles) {
  const closes = candles.map((c) => c.close);
  const fast = emaSeries(closes, STRATEGY.fastEMA);
  const slow = emaSeries(closes, STRATEGY.slowEMA);

  return {
    fast: lastValid(fast),
    slow: lastValid(slow),
    previousFast: lastValid(fast.slice(0, -1)),
    previousSlow: lastValid(slow.slice(0, -1))
  };
}

function findRecentSwings(candles, lookback = 2) {
  const highs = [];
  const lows = [];

  for (
    let i = lookback;
    i < candles.length - lookback;
    i++
  ) {
    let isHigh = true;
    let isLow = true;

    for (
      let j = i - lookback;
      j <= i + lookback;
      j++
    ) {
      if (j === i) continue;
      if (candles[j].high >= candles[i].high) isHigh = false;
      if (candles[j].low <= candles[i].low) isLow = false;
    }

    if (isHigh) highs.push({ index: i, price: candles[i].high });
    if (isLow) lows.push({ index: i, price: candles[i].low });
  }

  return { highs, lows };
}

function detectStructure(candles) {
  const recent = candles.slice(-STRATEGY.structureLookback);
  const last = recent[recent.length - 1];
  const prior = recent.slice(0, -1);
  const swings = findRecentSwings(prior, 2);

  const previousHigh = swings.highs.at(-1)?.price;
  const previousLow = swings.lows.at(-1)?.price;

  const bullishBOS =
    previousHigh != null && last.close > previousHigh;

  const bearishBOS =
    previousLow != null && last.close < previousLow;

  const trendCloses = prior.slice(-5).map((c) => c.close);

  const wasFalling = trendCloses.length >= 4 &&
    trendCloses.every((v, i, a) => i === 0 || v <= a[i - 1]);

  const wasRising = trendCloses.length >= 4 &&
    trendCloses.every((v, i, a) => i === 0 || v >= a[i - 1]);

  return {
    bullishBOS,
    bearishBOS,
    bullishCHOCH: wasFalling && bullishBOS,
    bearishCHOCH: wasRising && bearishBOS,
    previousHigh: previousHigh ?? null,
    previousLow: previousLow ?? null
  };
}


function detectFVG(candles) {
  const result = {
    bullishFVG: false,
    bearishFVG: false,
    bullishZone: null,
    bearishZone: null
  };

  if (!Array.isArray(candles) || candles.length < 3) {
    return result;
  }

  // Examine only the most recent completed-candle patterns.
  const start = Math.max(
    2,
    candles.length - STRATEGY.patternLookback
  );

  for (let i = candles.length - 1; i >= start; i--) {
    const first = candles[i - 2];
    const middle = candles[i - 1];
    const third = candles[i];

    if (!first || !middle || !third) continue;

    // Bullish gap: first candle's high is below
    // the third candle's low.
    if (
      !result.bullishFVG &&
      first.high < third.low
    ) {
      result.bullishFVG = true;
      result.bullishZone = {
        low: first.high,
        high: third.low,
        candle: third.datetime
      };
    }

    // Bearish gap: first candle's low is above
    // the third candle's high.
    if (
      !result.bearishFVG &&
      first.low > third.high
    ) {
      result.bearishFVG = true;
      result.bearishZone = {
        low: third.high,
        high: first.low,
        candle: third.datetime
      };
    }

    if (result.bullishFVG && result.bearishFVG) {
      break;
    }
  }

  return result;
}

function detectOrderBlock(candles, structure) {
  let bullishOrderBlock = false;
  let bearishOrderBlock = false;
  let bullishZone = null;
  let bearishZone = null;

  const end = candles.length - 1;
  const start = Math.max(0, end - STRATEGY.patternLookback);

  for (let i = end - 1; i >= start; i--) {
    const candle = candles[i];

    if (
      !bullishOrderBlock &&
      structure.bullishBOS &&
      candle.close < candle.open
    ) {
      bullishOrderBlock = true;
      bullishZone = { low: candle.low, high: candle.high };
    }

    if (
      !bearishOrderBlock &&
      structure.bearishBOS &&
      candle.close > candle.open
    ) {
      bearishOrderBlock = true;
      bearishZone = { low: candle.low, high: candle.high };
    }

    if (bullishOrderBlock && bearishOrderBlock) break;
  }

  return {
    bullishOrderBlock,
    bearishOrderBlock,
    bullishZone,
    bearishZone
  };
}

function detectLiquiditySweep(candles) {
  const recent = candles.slice(-STRATEGY.patternLookback);
  const prior = recent.slice(0, -1);
  const last = recent[recent.length - 1];

  if (!last || prior.length < 3) {
    return { bullishSweep: false, bearishSweep: false };
  }

  const priorHigh = Math.max(...prior.map((c) => c.high));
  const priorLow = Math.min(...prior.map((c) => c.low));

  return {
    bullishSweep: last.low < priorLow && last.close > priorLow,
    bearishSweep: last.high > priorHigh && last.close < priorHigh
  };
}

function buildMarketStructure(candles, pocConfirmation = {}) {
  const structure = detectStructure(candles);
  const fvg = detectFVG(candles);
  const orderBlock = detectOrderBlock(candles, structure);
  const liquidity = detectLiquiditySweep(candles);

  const bullish = {
    BOS: structure.bullishBOS,
    CHOCH: structure.bullishCHOCH,
    FVG: fvg.bullishFVG,
    orderBlock: orderBlock.bullishOrderBlock,
    liquiditySweep: liquidity.bullishSweep,
    POC: pocConfirmation.bullishPOC === true
  };

  const bearish = {
    BOS: structure.bearishBOS,
    CHOCH: structure.bearishCHOCH,
    FVG: fvg.bearishFVG,
    orderBlock: orderBlock.bearishOrderBlock,
    liquiditySweep: liquidity.bearishSweep,
    POC: pocConfirmation.bearishPOC === true
  };

  return {
    bullish,
    bearish,
    bullishCount: Object.values(bullish).filter(Boolean).length,
    bearishCount: Object.values(bearish).filter(Boolean).length,
    structure,
    fvg,
    orderBlock,
    liquidity
  };
}

// =====================================================
// SIGNAL ENGINE: M5 + H1 + MINIMUM 3 CONFIRMATIONS
// =====================================================

async function calculateSignal() {
  const [rawM5, rawH1] = await Promise.all([
    fetchCandles(STRATEGY.entryInterval, STRATEGY.m5History),
    fetchCandles(STRATEGY.trendInterval, 100)
  ]);

  const m5 = completedCandles(rawM5, 5);
  const h1 = completedCandles(rawH1, 60);

  if (m5.length < 30 || h1.length < 30) {
    throw new Error("Not enough completed M5/H1 candles");
  }

  const m5EMA = getEMAs(m5);
  const h1EMA = getEMAs(h1);

  if (
    !Number.isFinite(m5EMA.fast) ||
    !Number.isFinite(m5EMA.slow) ||
    !Number.isFinite(h1EMA.fast) ||
    !Number.isFinite(h1EMA.slow)
  ) {
    throw new Error("EMA calculation failed");
  }

  const sessionStart = getKenyaSessionStart();

  const sessionCandles = m5.filter((c) => {
    const timestamp = candleTimestamp(c);
    return Number.isFinite(timestamp) && timestamp >= sessionStart;
  });

  const sessionPOC = calculateSessionPOC(sessionCandles);
  const pocConfirmation = getPOCConfirmation(
    sessionCandles,
    sessionPOC
  );
  const market = buildMarketStructure(m5, pocConfirmation);
  const last = m5[m5.length - 1];

  const h1Trend =
    h1EMA.fast > h1EMA.slow ? "BULLISH" :
    h1EMA.fast < h1EMA.slow ? "BEARISH" : "NEUTRAL";

  const emaBullish = m5EMA.fast > m5EMA.slow;
  const emaBearish = m5EMA.fast < m5EMA.slow;

  let signal = "WAIT";
  let reason = "No qualifying aligned setup";

  const bullishAllowed =
    market.bullishCount >= STRATEGY.minConfirmations &&
    h1Trend === "BULLISH" &&
    (!STRATEGY.useEMAFilter || emaBullish);

  const bearishAllowed =
    market.bearishCount >= STRATEGY.minConfirmations &&
    h1Trend === "BEARISH" &&
    (!STRATEGY.useEMAFilter || emaBearish);

  if (bullishAllowed && !bearishAllowed) {
    signal = "BUY";
    reason = "Bullish confirmations, H1 trend and EMA filter aligned";
  } else if (bearishAllowed && !bullishAllowed) {
    signal = "SELL";
    reason = "Bearish confirmations, H1 trend and EMA filter aligned";
  } else if (
    market.bullishCount >= STRATEGY.minConfirmations &&
    market.bearishCount >= STRATEGY.minConfirmations
  ) {
    reason = "Conflicting bullish and bearish confirmations";
  } else if (h1Trend === "NEUTRAL") {
    reason = "H1 trend is neutral";
  } else if (
    (market.bullishCount >= STRATEGY.minConfirmations && !emaBullish) ||
    (market.bearishCount >= STRATEGY.minConfirmations && !emaBearish)
  ) {
    reason = "EMA 9/21 filter does not agree";
  } else {
    reason = "Fewer than 3 aligned confirmations";
  }

  // POC is a possible confirmation only when valid data
  // exists. Other confirmations remain independently usable.
  const unavailableConfirmationTypes =
    sessionPOC.available ? [] : ["POC"];

  return {
    symbol: STRATEGY.symbol,
    timeframe: STRATEGY.entryTimeframe,
    strategy: "Market structure + session POC + H1 trend + EMA 9/21",
    signal,
    lastCompletedCandle: last.datetime,
    lastClose: last.close,
    fastEMA: m5EMA.fast,
    slowEMA: m5EMA.slow,
    previousFastEMA: m5EMA.previousFast,
    previousSlowEMA: m5EMA.previousSlow,
    higherTimeframe: STRATEGY.trendTimeframe,
    higherTimeframeTrend: h1Trend,
    higherTimeframeFastEMA: h1EMA.fast,
    higherTimeframeSlowEMA: h1EMA.slow,
    confirmations: {
      required: STRATEGY.minConfirmations,
      possibleTypes: 6,
      availableTypes: sessionPOC.available ? 6 : 5,
      unavailableTypes: unavailableConfirmationTypes,
      bullishCount: market.bullishCount,
      bearishCount: market.bearishCount,
      bullish: market.bullish,
      bearish: market.bearish
    },
    providerMetadata: {
      m5: rawM5.providerMetadata || {
        available: false
      },
      h1: rawH1.providerMetadata || {
        available: false
      }
    },
    volumeDiagnostics: {
      allFetchedM5: summarizeVolume(rawM5),
      completedM5: summarizeVolume(m5),
      currentSession: summarizeVolume(sessionCandles),
      allFetchedH1: summarizeVolume(rawH1),
      completedH1: summarizeVolume(h1)
    },
    sessionPOC,
    pocConfirmation,
    structureLevels: {
      previousSwingHigh: market.structure.previousHigh,
      previousSwingLow: market.structure.previousLow,
      bullishFVG: market.fvg.bullishFVG,
      bearishFVG: market.fvg.bearishFVG,
      bullishOrderBlock: market.orderBlock.bullishZone,
      bearishOrderBlock: market.orderBlock.bearishZone,
      bullishLiquiditySweep: market.liquidity.bullishSweep,
      bearishLiquiditySweep: market.liquidity.bearishSweep
    },
    riskReward: STRATEGY.riskReward,
    tradeExecution: TRADE_EXECUTION,
    message: reason,
    note:
      "Research signal only. POC is an estimated candle-volume approximation, not a validated trading edge. Missing volume is never fabricated."
  };
}

// =====================================================
// RISK CALCULATOR
// =====================================================

function calculateRisk({
  balance,
  entry,
  stopLoss,
  contractSize = RISK.contractSize,
  lotStep = RISK.lotStep
}) {
  const values = [balance, entry, stopLoss, contractSize, lotStep];

  if (!values.every((v) =>
    v !== undefined &&
    v !== null &&
    String(v).trim() !== "" &&
    Number.isFinite(Number(v))
  )) {
    throw new Error("All risk inputs must be valid numbers");
  }

  balance = Number(balance);
  entry = Number(entry);
  stopLoss = Number(stopLoss);
  contractSize = Number(contractSize);
  lotStep = Number(lotStep);

  if (
    balance <= 0 || entry <= 0 || stopLoss <= 0 ||
    contractSize <= 0 || lotStep <= 0 || entry === stopLoss
  ) {
    throw new Error("Invalid balance, prices, contract size, or lot step");
  }

  const riskBudgetUSD = balance * RISK.riskPercent / 100;
  const stopDistance = Math.abs(entry - stopLoss);

  const rawLots =
    (riskBudgetUSD * RISK.safetyFactor) /
    (stopDistance * contractSize);

  const lots = Math.floor((rawLots + 1e-10) / lotStep) * lotStep;
  const roundedLots = Number(lots.toFixed(4));

  return {
    symbol: "XAUUSD",
    balanceUSD: balance,
    riskPercent: RISK.riskPercent,
    riskBudgetUSD,
    safetyFactor: RISK.safetyFactor,
    entry,
    stopLoss,
    stopDistance,
    contractSize,
    lots: roundedLots,
    estimatedRiskUSD: roundedLots * stopDistance * contractSize,
    riskReward: STRATEGY.riskReward,
    takeProfit: entry > stopLoss
      ? entry + stopDistance * STRATEGY.riskReward
      : entry - stopDistance * STRATEGY.riskReward,
    tradeExecution: TRADE_EXECUTION,
    note: "Verify actual contract size, tick value and lot rules with your broker."
  };
}

// =====================================================
// PUBLIC ENDPOINTS
// =====================================================

app.get("/", (req, res) => {
  res.json({
    status: "online",
    app: "Gold Momentum Backend",
    tradeExecution: TRADE_EXECUTION
  });
});

app.get("/health", async (req, res) => {
  try {
    await pool.query("SELECT 1");

    res.json({
      status: "healthy",
      database: "connected",
      tradeExecution: TRADE_EXECUTION
    });
  } catch (err) {
    console.error("Health check failed:", err.message);

    res.status(503).json({
      status: "unhealthy",
      database: "disconnected",
      tradeExecution: TRADE_EXECUTION
    });
  }
});

app.get("/api/candles", async (req, res) => {
  try {
    const candles = await fetchCandles(
      STRATEGY.entryInterval,
      STRATEGY.m5History
    );

    const completed = completedCandles(candles, 5);

    res.json({
      symbol: STRATEGY.symbol,
      interval: STRATEGY.entryTimeframe,
      providerMetadata: candles.providerMetadata || {
        available: false
      },
      volumeNote:
        "Provider volume is passed through only when positive. Its meaning is not independently verified as actual traded volume.",
      volumeDiagnostics: {
        allFetched: summarizeVolume(candles),
        completedCandles: summarizeVolume(completed)
      },
      candles,
      tradeExecution: TRADE_EXECUTION
    });
  } catch (err) {
    console.error("Candle endpoint failed:", err.message);

    res.status(502).json({
      error: "Unable to retrieve candles",
      details: err.message,
      tradeExecution: TRADE_EXECUTION
    });
  }
});

app.get("/api/signal", async (req, res) => {
  try {
    res.json(await calculateSignal());
  } catch (err) {
    console.error("Signal calculation failed:", err.message);

    res.status(502).json({
      error: "Signal calculation failed",
      details: err.message,
      tradeExecution: TRADE_EXECUTION
    });
  }
});

app.get("/api/risk", (req, res) => {
  try {
    const result = calculateRisk({
      balance: req.query.balance,
      entry: req.query.entry,
      stopLoss: req.query.stopLoss,
      contractSize: req.query.contractSize || RISK.contractSize,
      lotStep: req.query.lotStep || RISK.lotStep
    });

    res.json(result);
  } catch (err) {
    res.status(400).json({
      error: err.message,
      tradeExecution: TRADE_EXECUTION
    });
  }
});

// =====================================================
// SIMULATOR STATUS
// =====================================================

app.get(
  "/api/simulator/status",
  requireSimulatorKey,
  async (req, res) => {
    try {
      const state = await getState();
      const dailyLoss = Number(state.daily_loss);

      res.json({
        dateKenya: kenyaDate(),
        dailyRealizedLossUSD: dailyLoss,
        maxDailyLossUSD: RISK.maxDailyLossUSD,
        consecutiveLosses: state.consecutive_losses,
        maxConsecutiveLosses: RISK.maxConsecutiveLosses,
        openTrades: state.open_trade ? 1 : 0,
        maxOpenTrades: RISK.maxOpenTrades,
        tradeExecution: TRADE_EXECUTION,
        storage: "Supabase PostgreSQL",
        openTrade: state.open_trade,
        paused:
          dailyLoss >= RISK.maxDailyLossUSD ||
          state.consecutive_losses >= RISK.maxConsecutiveLosses,
        note: "Simulation only. No broker orders are sent."
      });
    } catch (err) {
      console.error("Simulator status failed:", err.message);

      res.status(500).json({
        error: "Unable to read simulator status",
        tradeExecution: TRADE_EXECUTION
      });
    }
  }
);

// =====================================================
// OPEN SIMULATED TRADE
// POST /api/simulator/open
// =====================================================

app.post(
  "/api/simulator/open",
  requireSimulatorKey,
  async (req, res) => {
    try {
      const result = await withLockedState(async (client, state) => {
        const dailyLoss = Number(state.daily_loss);

        if (dailyLoss >= RISK.maxDailyLossUSD) {
          throw Object.assign(
            new Error("Maximum daily loss reached; simulator paused"),
            { status: 403 }
          );
        }

        if (state.consecutive_losses >= RISK.maxConsecutiveLosses) {
          throw Object.assign(
            new Error("Paused after three consecutive losses"),
            { status: 403 }
          );
        }

        if (state.open_trade) {
          throw Object.assign(
            new Error("A simulated trade is already open"),
            { status: 409 }
          );
        }

        const risk = calculateRisk(req.body);

        if (risk.lots < RISK.minLot) {
          throw Object.assign(
            new Error("Calculated lot size is below broker minimum"),
            { status: 400 }
          );
        }

const entry = Number(req.body.entry);
const stopLoss = Number(req.body.stopLoss);
const direction = String(req.body.direction || "").toUpperCase();

if (direction !== "BUY" && direction !== "SELL") {
  throw Object.assign(
    new Error("direction must be BUY or SELL"),
    { status: 400 }
  );
}

if (
  !Number.isFinite(entry) ||
  !Number.isFinite(stopLoss) ||
  entry <= 0 ||
  stopLoss <= 0
) {
  throw Object.assign(
    new Error("Entry and stop-loss must be positive prices"),
    { status: 400 }
  );
}

if (
  (direction === "BUY" && stopLoss >= entry) ||
  (direction === "SELL" && stopLoss <= entry)
) {
  throw Object.assign(
    new Error("Stop-loss is on the wrong side of the entry price"),
    { status: 400 }
  );
}

const tradeId = Number(state.next_trade_id);

        const openTrade = {
          id: tradeId,
          symbol: "XAUUSD",
          direction,
          balanceUSD: Number(req.body.balance),
          entry,
          stopLoss,
          takeProfit: risk.takeProfit,
          lots: risk.lots,
          plannedRiskUSD: risk.estimatedRiskUSD,
          openedAt: new Date().toISOString(),
          status: "OPEN",
          tradeExecution: TRADE_EXECUTION
        };

        await client.query(`
          UPDATE bot_state
          SET open_trade = $1::jsonb,
              next_trade_id = next_trade_id + 1
          WHERE id = 1
        `, [JSON.stringify(openTrade)]);

        return { trade: openTrade, risk };
      });

      res.status(201).json({
        message: "Simulated trade opened",
        ...result,
        tradeExecution: TRADE_EXECUTION
      });
    } catch (err) {
      res.status(err.status || 400).json({
        error: err.message,
        tradeExecution: TRADE_EXECUTION
      });
    }
  }
);

// =====================================================
// CLOSE SIMULATED TRADE
// POST /api/simulator/close
// =====================================================

app.post(
  "/api/simulator/close",
  requireSimulatorKey,
  async (req, res) => {
    try {
      const profitLossUSD = Number(req.body.profitLossUSD);

      if (
        req.body.profitLossUSD === undefined ||
        req.body.profitLossUSD === null ||
        String(req.body.profitLossUSD).trim() === "" ||
        !Number.isFinite(profitLossUSD)
      ) {
        return res.status(400).json({
          error: "profitLossUSD must be a valid number",
          tradeExecution: TRADE_EXECUTION
        });
      }

      const result = await withLockedState(async (client, state) => {
        if (!state.open_trade) {
          throw Object.assign(
            new Error("No simulated trade is currently open"),
            { status: 409 }
          );
        }

        const trade = state.open_trade;

        if (
          profitLossUSD <
          -(Number(trade.plannedRiskUSD) + 0.01)
        ) {
          throw Object.assign(
            new Error("Loss exceeds planned simulated risk"),
            { status: 400 }
          );
        }

        const lossToAdd = Math.max(0, -profitLossUSD);
        const newDailyLoss = Number(state.daily_loss) + lossToAdd;

        let consecutiveLosses = Number(state.consecutive_losses);

        if (profitLossUSD < 0) {
          consecutiveLosses += 1;
        } else if (profitLossUSD > 0) {
          consecutiveLosses = 0;
        }

        const closedTrade = {
          ...trade,
          status: "CLOSED",
          profitLossUSD,
          closedAt: new Date().toISOString()
        };

        await client.query(`
          UPDATE bot_state
          SET daily_loss = $1,
              consecutive_losses = $2,
              open_trade = NULL
          WHERE id = 1
        `, [newDailyLoss, consecutiveLosses]);

        return {
          closedTrade,
          dailyRealizedLossUSD: newDailyLoss,
          consecutiveLosses,
          paused:
            newDailyLoss >= RISK.maxDailyLossUSD ||
            consecutiveLosses >= RISK.maxConsecutiveLosses
        };
      });

      res.json({
        message: "Simulated trade closed",
        ...result,
        tradeExecution: TRADE_EXECUTION
      });
    } catch (err) {
      res.status(err.status || 400).json({
        error: err.message,
        tradeExecution: TRADE_EXECUTION
      });
    }
  }
);

// =====================================================
// START AFTER DATABASE INITIALIZATION
// =====================================================

async function start() {
  try {
    await initDB();

    const server = app.listen(PORT, "0.0.0.0", () => {
      console.log(`Gold Momentum Backend running on port ${PORT}`);
      console.log("Trade execution: DISABLED");
      console.log(
        "Strategy: M5 + H1 + EMA 9/21 + estimated session POC"
      );
      console.log("Volume diagnostics: ENABLED");
    });

    server.on("error", (err) => {
      console.error("HTTP server error:", err.message);
      process.exitCode = 1;
    });
  } catch (err) {
    console.error("Database initialization failed:", err.message);
    process.exitCode = 1;
  }
}

start();
