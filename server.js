
const express = require("express");
const cors = require("cors");

const app = express();
app.use(cors());
app.use(express.json({ limit: "10kb" }));

const PORT = process.env.PORT || 3000;
const API_KEY = process.env.TWELVE_DATA_API_KEY;

const CONFIG = {
  riskPercent: 1,
  maxDailyLossUSD: 80,
  maxConsecutiveLosses: 3,
  maxOpenTrades: 1,
  safetyFactor: 0.90,
  tradeExecution: false
};

// Demo-only memory. Resets when the service restarts.
const state = {
  day: "",
  dailyRealizedLossUSD: 0,
  consecutiveLosses: 0,
  openTrade: null,
  nextTradeId: 1
};

function kenyaDay() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Africa/Nairobi",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).format(new Date());
}

function resetDayIfNeeded() {
  const today = kenyaDay();
  if (state.day !== today) {
    state.day = today;
    state.dailyRealizedLossUSD = 0;
    state.consecutiveLosses = 0;
  }
}

function riskStatus() {
  resetDayIfNeeded();
  return {
    dateKenya: state.day,
    dailyRealizedLossUSD: Number(
      state.dailyRealizedLossUSD.toFixed(2)
    ),
    maxDailyLossUSD: CONFIG.maxDailyLossUSD,
    consecutiveLosses: state.consecutiveLosses,
    maxConsecutiveLosses: CONFIG.maxConsecutiveLosses,
    openTrades: state.openTrade ? 1 : 0,
    maxOpenTrades: CONFIG.maxOpenTrades,
    tradeExecution: false,
    storage: "temporary memory only"
  };
}

function blockedReason() {
  resetDayIfNeeded();

  if (
    state.dailyRealizedLossUSD >= CONFIG.maxDailyLossUSD
  ) {
    return "Daily realized-loss limit reached";
  }

  if (
    state.consecutiveLosses >= CONFIG.maxConsecutiveLosses
  ) {
    return "Paused after three consecutive losses";
  }

  if (state.openTrade) {
    return "A simulated trade is already open";
  }

  return null;
}

app.get("/", (req, res) => {
  res.json({
    status: "online",
    app: "Gold Momentum Backend",
    tradeExecution: false
  });
});

app.get("/health", (req, res) => {
  res.json({ status: "healthy" });
});

async function fetchCandles() {
  if (!API_KEY) {
    const error = new Error("Market data API key not configured");
    error.status = 503;
    throw error;
  }

  const url = new URL(
    "https://api.twelvedata.com/time_series"
  );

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

app.get("/api/candles", async (req, res) => {
  try {
    const candles = await fetchCandles();

    res.json({
      symbol: "XAU/USD",
      interval: "5min",
      candles: candles.slice().reverse()
    });
  } catch (error) {
    res.status(error.status || 500).json({
      error: error.message || "Candle request failed"
    });
  }
});

function calculateEma(values, period) {
  const result = Array(values.length).fill(null);

  if (values.length < period) return result;

  let sum = 0;
  for (let i = 0; i < period; i++) {
    sum += values[i];
  }

  let ema = sum / period;
  result[period - 1] = ema;

  const k = 2 / (period + 1);

  for (let i = period; i < values.length; i++) {
    ema = values[i] * k + ema * (1 - k);
    result[i] = ema;
  }

  return result;
}

app.get("/api/signal", async (req, res) => {
  try {
    const allCandles = await fetchCandles();

    // Exclude the newest candle because it may still be forming.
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
    const p = i - 1;

    let signal = "WAIT";

    if (fast[p] <= slow[p] && fast[i] > slow[i]) {
      signal = "BUY";
    } else if (fast[p] >= slow[p] && fast[i] < slow[i]) {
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
      previousFastEMA: Number(fast[p].toFixed(5)),
      previousSlowEMA: Number(slow[p].toFixed(5)),
      tradeExecution: false,
      message: signal === "WAIT"
        ? "No new crossover on the last two completed candles"
        : "Demo signal only; verify before trading"
    });
  } catch (error) {
    res.status(error.status || 500).json({
      error: error.message || "Signal calculation failed"
    });
  }
});

app.get("/api/risk", (req, res) => {
  const balance = Number(req.query.balance);
  const entry = Number(req.query.entry);
  const stopLoss = Number(req.query.stopLoss);
  const contractSize = Number(req.query.contractSize || 100);
  const lotStep = Number(req.query.lotStep || 0.01);

  if (
    ![balance, entry, stopLoss, contractSize, lotStep]
      .every(Number.isFinite) ||
    balance <= 0 || entry <= 0 || stopLoss <= 0 ||
    contractSize <= 0 || lotStep <= 0 ||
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
    estimatedRiskPerStandardLotUSD: Number(
      riskPerLotUSD.toFixed(2)
    ),
    estimatedLotsBeforeRounding: Number(rawLots.toFixed(6)),
    lotStep,
    estimatedLotsRoundedDown: Number(roundedLots.toFixed(2)),
    tradeExecution: false,
    warning: "Estimate only. Verify broker specifications and costs."
  });
});

// Read-only simulator status.
app.get("/api/simulator/status", (req, res) => {
  res.json({
    ...riskStatus(),
    openTrade: state.openTrade,
    note: "Simulation only. No broker orders are sent."
  });
});

// Open a simulated trade.
// POST JSON: { "balance": 4000, "entry": 3780,
// "stopLoss": 3760, "contractSize": 100, "lotStep": 0.01 }
app.post("/api/simulator/open", (req, res) => {
  const reason = blockedReason();

  if (reason) {
    return res.status(409).json({
      accepted: false,
      reason,
      ...riskStatus(),
      tradeExecution: false
    });
  }

  const balance = Number(req.body.balance);
  const entry = Number(req.body.entry);
  const stopLoss = Number(req.body.stopLoss);
  const contractSize = Number(req.body.contractSize || 100);
  const lotStep = Number(req.body.lotStep || 0.01);

  if (
    ![balance, entry, stopLoss, contractSize, lotStep]
      .every(Number.isFinite) ||
    balance <= 0 || entry <= 0 || stopLoss <= 0 ||
    contractSize <= 0 || lotStep <= 0 ||
    entry === stopLoss
  ) {
    return res.status(400).json({
      error: "Invalid balance, prices, contractSize or lotStep."
    });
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
    CONFIG.maxDailyLossUSD - state.dailyRealizedLossUSD;

  if (lots < lotStep) {
    return res.status(400).json({
      accepted: false,
      reason: "Risk budget is too small for the requested lot step."
    });
  }

  if (plannedRisk > remainingDailyLoss) {
    return res.status(409).json({
      accepted: false,
      reason: "Planned risk exceeds the remaining daily loss allowance.",
      remainingDailyLossUSD: Number(
        remainingDailyLoss.toFixed(2)
      ),
      plannedRiskUSD: Number(plannedRisk.toFixed(2))
    });
  }

  state.openTrade = {
    id: state.nextTradeId++,
    balanceUSD: balance,
    entry,
    stopLoss,
    lots: Number(lots.toFixed(4)),
    plannedRiskUSD: Number(plannedRisk.toFixed(2)),
    openedAt: new Date().toISOString(),
    simulated: true
  };

  res.status(201).json({
    accepted: true,
    message: "Simulated trade opened. No order was sent.",
    openTrade: state.openTrade,
    ...riskStatus()
  });
});

// Close the simulated trade and record its P/L.
// POST JSON: { "profitLossUSD": -20 }
app.post("/api/simulator/close", (req, res) => {
  resetDayIfNeeded();

  if (!state.openTrade) {
    return res.status(409).json({
      accepted: false,
      reason: "There is no simulated trade open.",
      ...riskStatus()
    });
  }

  const profitLossUSD = Number(req.body.profitLossUSD);

  if (
    !Number.isFinite(profitLossUSD) ||
    Math.abs(profitLossUSD) > state.openTrade.plannedRiskUSD + 0.01
  ) {
    return res.status(400).json({
      accepted: false,
      error: "Enter a valid simulated P/L within the planned risk amount.",
      plannedRiskUSD: state.openTrade.plannedRiskUSD
    });
  }

  const closedTrade = {
    ...state.openTrade,
    profitLossUSD: Number(profitLossUSD.toFixed(2)),
    closedAt: new Date().toISOString()
  };

  if (profitLossUSD < 0) {
    state.dailyRealizedLossUSD += Math.abs(profitLossUSD);
    state.consecutiveLosses += 1;
  } else if (profitLossUSD > 0) {
    state.consecutiveLosses = 0;
  }

  state.openTrade = null;

  res.json({
    accepted: true,
    message: "Simulated result recorded. No real trade was placed.",
    closedTrade,
    ...riskStatus(),
    tradingPaused:
      state.dailyRealizedLossUSD >= CONFIG.maxDailyLossUSD ||
      state.consecutiveLosses >= CONFIG.maxConsecutiveLosses
  });
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`Gold Momentum Backend running on port ${PORT}`);
});

