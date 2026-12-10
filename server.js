
const express = require("express");
const cors = require("cors");
const { Pool } = require("pg");

const app = express();

app.use(cors());
app.use(express.json({ limit: "10kb" }));

const PORT = process.env.PORT || 3000;
const API_KEY = process.env.TWELVE_DATA_API_KEY;
const DATABASE_URL = process.env.DATABASE_URL;
const SIMULATOR_API_KEY = process.env.SIMULATOR_API_KEY;

// =====================================
// DATABASE CONNECTION
// =====================================

if (!DATABASE_URL) {
  throw new Error("DATABASE_URL is not configured");
}

let dbUrl;

try {
  dbUrl = new URL(DATABASE_URL);

  if (!["postgres:", "postgresql:"].includes(dbUrl.protocol)) {
    throw new Error("Invalid database protocol");
  }

  if (!dbUrl.hostname || !dbUrl.username || !dbUrl.password) {
    throw new Error("Missing database connection details");
  }

  if (!dbUrl.pathname || dbUrl.pathname === "/") {
    throw new Error("Database name is missing");
  }

  console.log("DATABASE DIAGNOSTIC:", {
    protocol: dbUrl.protocol,
    hostname: dbUrl.hostname,
    username: decodeURIComponent(dbUrl.username),
    database: dbUrl.pathname
  });
} catch (error) {
  console.error("DATABASE URL FORMAT ERROR:", error.message);
  throw new Error("Invalid DATABASE_URL configuration");
}

const pool = new Pool({
  host: dbUrl.hostname,
  port: Number(dbUrl.port || 5432),
  user: decodeURIComponent(dbUrl.username),
  password: decodeURIComponent(dbUrl.password),
  database: decodeURIComponent(dbUrl.pathname.replace(/^\/+/, "")),
  ssl: { rejectUnauthorized: false },
  max: 5,
  connectionTimeoutMillis: 15000,
  idleTimeoutMillis: 30000
});

// =====================================
// TRADING SAFETY SETTINGS
// =====================================

const CONFIG = {
  riskPercent: 1,
  maxDailyLossUSD: 80,
  maxConsecutiveLosses: 3,
  maxOpenTrades: 1,
  safetyFactor: 0.90,
  tradeExecution: false
};

// =====================================
// KENYA DATE
// =====================================

function kenyaDay() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Africa/Nairobi",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).format(new Date());
}

// =====================================
// INITIALIZE DATABASE
// =====================================

async function initDB() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS bot_state (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      day TEXT NOT NULL,
      daily_loss NUMERIC NOT NULL DEFAULT 0,
      consecutive_losses INTEGER NOT NULL DEFAULT 0,
      open_trade JSONB,
      next_trade_id INTEGER NOT NULL DEFAULT 1
    )
  `);

  await pool.query(`
    INSERT INTO bot_state (
      id,
      day,
      daily_loss,
      consecutive_losses,
      open_trade,
      next_trade_id
    )
    VALUES (1, $1, 0, 0, NULL, 1)
    ON CONFLICT (id) DO NOTHING
  `, [kenyaDay()]);

  console.log("Supabase database initialized");
}

// =====================================
// DATABASE TRANSACTION
// =====================================

async function transaction(callback) {
  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    const result = await client.query(
      "SELECT * FROM bot_state WHERE id = 1 FOR UPDATE"
    );

    const state = result.rows[0];

    if (!state) {
      throw new Error("Bot state not initialized");
    }

    const today = kenyaDay();

    if (state.day !== today) {
      await client.query(`
        UPDATE bot_state
        SET day = $1,
            daily_loss = 0,
            consecutive_losses = 0
        WHERE id = 1
      `, [today]);

      state.day = today;
      state.daily_loss = 0;
      state.consecutive_losses = 0;
    }

    const output = await callback(client, state);

    await client.query("COMMIT");
    return output;
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch (rollbackError) {
      console.error("Rollback failed:", rollbackError.message);
    }

    throw error;
  } finally {
    client.release();
  }
}

// =====================================
// RISK STATUS
// =====================================

function riskStatus(state) {
  return {
    dateKenya: state.day,
    dailyRealizedLossUSD: Number(state.daily_loss),
    maxDailyLossUSD: CONFIG.maxDailyLossUSD,
    consecutiveLosses: state.consecutive_losses,
    maxConsecutiveLosses: CONFIG.maxConsecutiveLosses,
    openTrades: state.open_trade ? 1 : 0,
    maxOpenTrades: CONFIG.maxOpenTrades,
    tradeExecution: false,
    storage: "Supabase PostgreSQL"
  };
}

// =====================================
// SIMULATOR API SECURITY
// =====================================

function requireSimulatorKey(req, res, next) {
  if (!SIMULATOR_API_KEY) {
    return res.status(503).json({
      error: "Simulator security key is not configured",
      tradeExecution: false
    });
  }

  const providedKey = req.get("x-simulator-key");

  if (!providedKey || providedKey !== SIMULATOR_API_KEY) {
    return res.status(401).json({
      error: "Unauthorized: valid simulator key required",
      tradeExecution: false
    });
  }

  next();
}

// =====================================
// TRADE BLOCKING
// =====================================

function blockedReason(state) {
  if (Number(state.daily_loss) >= CONFIG.maxDailyLossUSD) {
    return "Daily realized-loss limit reached";
  }

  if (state.consecutive_losses >= CONFIG.maxConsecutiveLosses) {
    return "Paused after three consecutive losses";
  }

  if (state.open_trade) {
    return "A simulated trade is already open";
  }

  return null;
}

// =====================================
// HOME
// =====================================

app.get("/", (req, res) => {
  res.json({
    status: "online",
    app: "Gold Momentum Backend",
    tradeExecution: false
  });
});

// =====================================
// HEALTH CHECK
// =====================================

app.get("/health", async (req, res) => {
  try {
    await pool.query("SELECT 1");

    res.json({
      status: "healthy",
      database: "connected",
      tradeExecution: false
    });
  } catch (error) {
    console.error("Health check failed:", error.message);

    res.status(503).json({
      status: "unhealthy",
      database: "disconnected",
      tradeExecution: false
    });
  }
});

// =====================================
// FETCH XAUUSD CANDLES
// =====================================

async function fetchCandles() {
  if (!API_KEY) {
    const error = new Error("Market data API key not configured");
    error.status = 503;
    throw error;
  }

  const url = new URL("https://api.twelvedata.com/time_series");

  url.searchParams.set("symbol", "XAU/USD");
  url.searchParams.set("interval", "5min");
  url.searchParams.set("outputsize", "100");
  url.searchParams.set("apikey", API_KEY);

  const response = await fetch(url);
  const data = await response.json();

  if (
    !response.ok ||
    data.status === "error" ||
    !Array.isArray(data.values) ||
    data.values.length < 30
  ) {
    const error = new Error(
      data.message || "Market data unavailable"
    );
    error.status = 502;
    throw error;
  }

  return data.values.slice().reverse();
}

// =====================================
// CANDLES ENDPOINT
// =====================================

app.get("/api/candles", async (req, res) => {
  try {
    const candles = await fetchCandles();

    res.json({
      symbol: "XAU/USD",
      interval: "5min",
      candles: candles.slice().reverse()
    });
  } catch (error) {
    console.error("Candles error:", error.message);

    res.status(error.status || 500).json({
      error: error.message || "Candle request failed"
    });
  }
});

// =====================================
// EMA CALCULATION
// =====================================

function calculateEma(values, period) {
  const result = Array(values.length).fill(null);

  if (values.length < period) {
    return result;
  }

  let sum = 0;

  for (let i = 0; i < period; i++) {
    sum += values[i];
  }

  let ema = sum / period;
  result[period - 1] = ema;

  const multiplier = 2 / (period + 1);

  for (let i = period; i < values.length; i++) {
    ema = values[i] * multiplier + ema * (1 - multiplier);
    result[i] = ema;
  }

  return result;
}

// =====================================
// BUY / SELL SIGNAL
// =====================================

app.get("/api/signal", async (req, res) => {
  try {
    const allCandles = await fetchCandles();

    // Exclude the newest potentially forming candle.
    const candles = allCandles.slice(0, -1);
    const closes = candles.map(c => Number(c.close));

    if (
      closes.length < 22 ||
      closes.some(c => !Number.isFinite(c))
    ) {
      return res.status(502).json({
        error: "Insufficient valid completed candles"
      });
    }

    const fast = calculateEma(closes, 9);
    const slow = calculateEma(closes, 21);

    const i = closes.length - 1;
    const previous = i - 1;

    let signal = "WAIT";

    if (fast[previous] <= slow[previous] && fast[i] > slow[i]) {
      signal = "BUY";
    } else if (
      fast[previous] >= slow[previous] &&
      fast[i] < slow[i]
    ) {
      signal = "SELL";
    }

    res.json({
      symbol: "XAU/USD",
      timeframe: "M5",
      strategy: "EMA 9/21 crossover",
      signal,
      lastCompletedCandle: candles[i].datetime,
      lastClose: closes[i],
      fastEMA: Number(fast[i].toFixed(5)),
      slowEMA: Number(slow[i].toFixed(5)),
      previousFastEMA: Number(fast[previous].toFixed(5)),
      previousSlowEMA: Number(slow[previous].toFixed(5)),
      tradeExecution: false,
      message: signal === "WAIT"
        ? "No new crossover on the last two completed candles"
        : "Demo signal only; verify before trading"
    });
  } catch (error) {
    console.error("Signal error:", error.message);

    res.status(error.status || 500).json({
      error: error.message || "Signal calculation failed"
    });
  }
});

// =====================================
// RISK CALCULATOR
// =====================================

app.get("/api/risk", (req, res) => {
  const balance = Number(req.query.balance);
  const entry = Number(req.query.entry);
  const stopLoss = Number(req.query.stopLoss);
  const contractSize = Number(req.query.contractSize || 100);
  const lotStep = Number(req.query.lotStep || 0.01);

  if (
    ![balance, entry, stopLoss, contractSize, lotStep]
      .every(Number.isFinite) ||
    balance <= 0 ||
    entry <= 0 ||
    stopLoss <= 0 ||
    contractSize <= 0 ||
    lotStep <= 0 ||
    entry === stopLoss
  ) {
    return res.status(400).json({
      error: "Provide valid positive inputs; entry and stopLoss must differ."
    });
  }

  const riskBudgetUSD = balance * CONFIG.riskPercent / 100;
  const stopDistance = Math.abs(entry - stopLoss);
  const riskPerLotUSD = stopDistance * contractSize;

  const rawLots =
    riskBudgetUSD / riskPerLotUSD * CONFIG.safetyFactor;

  const roundedLots =
    Math.floor((rawLots + 1e-10) / lotStep) * lotStep;

  res.json({
    symbol: "XAUUSD",
    balanceUSD: balance,
    riskPercent: CONFIG.riskPercent,
    riskBudgetUSD: Number(riskBudgetUSD.toFixed(2)),
    entry,
    stopLoss,
    stopDistance,
    assumedContractSize: contractSize,
    estimatedRiskPerStandardLotUSD: Number(riskPerLotUSD.toFixed(2)),
    estimatedLotsBeforeRounding: Number(rawLots.toFixed(6)),
    lotStep,
    estimatedLotsRoundedDown: Number(roundedLots.toFixed(4)),
    tradeExecution: false,
    warning: "Estimate only. Verify broker specifications and costs."
  });
});

// =====================================
// SIMULATOR STATUS — PROTECTED
// =====================================

app.get(
  "/api/simulator/status",
  requireSimulatorKey,
  async (req, res) => {
    try {
      const result = await transaction(async (client, state) => ({
        ...riskStatus(state),
        openTrade: state.open_trade,
        note: "Simulation only. No broker orders are sent."
      }));

      res.json(result);
    } catch (error) {
      console.error("Simulator status error:", error.message);

      res.status(500).json({
        error: "Could not read simulator status",
        tradeExecution: false
      });
    }
  }
);

// =====================================
// OPEN SIMULATED TRADE — PROTECTED
// =====================================

app.post(
  "/api/simulator/open",
  requireSimulatorKey,
  async (req, res) => {
    try {
      const result = await transaction(async (client, state) => {
        const reason = blockedReason(state);

        if (reason) {
          return {
            status: 409,
            body: {
              accepted: false,
              reason,
              ...riskStatus(state),
              tradeExecution: false
            }
          };
        }

        const balance = Number(req.body.balance);
        const entry = Number(req.body.entry);
        const stopLoss = Number(req.body.stopLoss);
        const contractSize = Number(req.body.contractSize || 100);
        const lotStep = Number(req.body.lotStep || 0.01);

        if (
          ![balance, entry, stopLoss, contractSize, lotStep]
            .every(Number.isFinite) ||
          balance <= 0 ||
          entry <= 0 ||
          stopLoss <= 0 ||
          contractSize <= 0 ||
          lotStep <= 0 ||
          entry === stopLoss
        ) {
          return {
            status: 400,
            body: {
              accepted: false,
              error: "Invalid balance, prices, contractSize or lotStep."
            }
          };
        }

        const riskBudget = balance * CONFIG.riskPercent / 100;
        const stopDistance = Math.abs(entry - stopLoss);
        const riskPerLot = stopDistance * contractSize;

        const rawLots =
          riskBudget / riskPerLot * CONFIG.safetyFactor;

        const lots =
          Math.floor((rawLots + 1e-10) / lotStep) * lotStep;

        const plannedRisk = lots * riskPerLot;

        const remainingDailyLoss =
          CONFIG.maxDailyLossUSD - Number(state.daily_loss);

        if (lots < lotStep) {
          return {
            status: 400,
            body: {
              accepted: false,
              reason: "Risk budget is too small for the requested lot step."
            }
          };
        }

        if (plannedRisk > remainingDailyLoss) {
          return {
            status: 409,
            body: {
              accepted: false,
              reason: "Planned risk exceeds the remaining daily loss allowance.",
              remainingDailyLossUSD: Number(remainingDailyLoss.toFixed(2)),
              plannedRiskUSD: Number(plannedRisk.toFixed(2))
            }
          };
        }

        const openTrade = {
          id: state.next_trade_id,
          balanceUSD: balance,
          entry,
          stopLoss,
          lots: Number(lots.toFixed(4)),
          plannedRiskUSD: Number(plannedRisk.toFixed(2)),
          openedAt: new Date().toISOString(),
          simulated: true
        };

        await client.query(`
          UPDATE bot_state
          SET open_trade = $1::jsonb,
              next_trade_id = next_trade_id + 1
          WHERE id = 1
        `, [JSON.stringify(openTrade)]);

        state.open_trade = openTrade;
        state.next_trade_id += 1;

        return {
          status: 201,
          body: {
            accepted: true,
            message: "Simulated trade opened. No order was sent.",
            openTrade,
            ...riskStatus(state)
          }
        };
      });

      res.status(result.status || 200).json(result.body || result);
    } catch (error) {
      console.error("Simulator open error:", error.message);

      res.status(500).json({
        accepted: false,
        error: "Could not open simulated trade",
        tradeExecution: false
      });
    }
  }
);

// =====================================
// CLOSE SIMULATED TRADE — PROTECTED
// =====================================

app.post(
  "/api/simulator/close",
  requireSimulatorKey,
  async (req, res) => {
    try {
      const result = await transaction(async (client, state) => {
        if (!state.open_trade) {
          return {
            status: 409,
            body: {
              accepted: false,
              reason: "There is no simulated trade open.",
              ...riskStatus(state)
            }
          };
        }

        const profitLossUSD = Number(req.body.profitLossUSD);
        const plannedRiskUSD = Number(state.open_trade.plannedRiskUSD);

        if (
          !Number.isFinite(profitLossUSD) ||
          (
            profitLossUSD < 0 &&
            Math.abs(profitLossUSD) > plannedRiskUSD + 0.01
          )
        ) {
          return {
            status: 400,
            body: {
              accepted: false,
              error: "Invalid simulated P/L. A loss cannot exceed the planned risk.",
              plannedRiskUSD
            }
          };
        }

        const closedTrade = {
          ...state.open_trade,
          profitLossUSD: Number(profitLossUSD.toFixed(2)),
          closedAt: new Date().toISOString()
        };

        let dailyLoss = Number(state.daily_loss);
        let consecutiveLosses = state.consecutive_losses;

        if (profitLossUSD < 0) {
          dailyLoss += Math.abs(profitLossUSD);
          consecutiveLosses += 1;
        } else if (profitLossUSD > 0) {
          consecutiveLosses = 0;
        }

        await client.query(`
          UPDATE bot_state
          SET daily_loss = $1,
              consecutive_losses = $2,
              open_trade = NULL
          WHERE id = 1
        `, [dailyLoss, consecutiveLosses]);

        state.daily_loss = dailyLoss;
        state.consecutive_losses = consecutiveLosses;
        state.open_trade = null;

        return {
          status: 200,
          body: {
            accepted: true,
            message: "Simulated result recorded. No real trade was placed.",
            closedTrade,
            ...riskStatus(state),
            tradingPaused:
              dailyLoss >= CONFIG.maxDailyLossUSD ||
              consecutiveLosses >= CONFIG.maxConsecutiveLosses
          }
        };
      });

      res.status(result.status || 200).json(result.body || result);
    } catch (error) {
      console.error("Simulator close error:", error.message);

      res.status(500).json({
        accepted: false,
        error: "Could not close simulated trade",
        tradeExecution: false
      });
    }
  }
);

// =====================================
// START SERVER AFTER DATABASE INIT
// =====================================

initDB()
  .then(() => {
    app.listen(PORT, "0.0.0.0", () => {
      console.log("Gold Momentum Backend running on port " + PORT);
      console.log("Trade execution: DISABLED");
    });
  })
  .catch(error => {
    console.error("Database initialization failed:", error.message);
    process.exit(1);
  });
