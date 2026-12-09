
const express = require("express");
const cors = require("cors");

const app = express();
app.use(cors());
app.use(express.json());

const PORT = process.env.PORT || 3000;

// Demo/testing controls. No broker orders are sent.
const CONFIG = {
  riskPercent: 1,
  maxDailyLossUSD: 80,
  maxConsecutiveLosses: 3,
  maxOpenTrades: 1,
  safetyFactor: 0.90,
  tradeExecution: false
};

// Temporary memory only; resets when the server restarts.
const state = {
  dailyRealizedLossUSD: 0,
  consecutiveLosses: 0,
  openTrades: 0,
  day: new Date().toISOString().slice(0, 10)
};

function resetDayIfNeeded() {
  const today = new Date().toISOString().slice(0, 10);
  if (today !== state.day) {
    state.day = today;
    state.dailyRealizedLossUSD = 0;
    state.consecutiveLosses = 0;
  }
}

app.get("/", (req, res) => {
  res.json({ status: "online", app: "Gold Momentum Backend" });
});

app.get("/health", (req, res) => {
  res.json({ status: "healthy" });
});

app.get("/api/risk", (req, res) => {
  const balance = Number(req.query.balance);
  const entry = Number(req.query.entry);
  const stopLoss = Number(req.query.stopLoss);
  const contractSize = Number(req.query.contractSize || 100);
  const lotStep = Number(req.query.lotStep || 0.01);

  if (
    ![balance, entry, stopLoss, contractSize, lotStep].every(Number.isFinite) ||
    balance <= 0 || entry <= 0 || stopLoss <= 0 ||
    contractSize <= 0 || lotStep <= 0 || entry === stopLoss
  ) {
    return res.status(400).json({
      error: "Provide positive balance, entry, stopLoss, contractSize and lotStep values. Entry and stopLoss must differ."
    });
  }

  resetDayIfNeeded();

  const riskBudgetUSD = balance * CONFIG.riskPercent / 100;
  const stopDistance = Math.abs(entry - stopLoss);
  const riskPerLotUSD = stopDistance * contractSize;
  const rawLots = (riskBudgetUSD / riskPerLotUSD) * CONFIG.safetyFactor;
  const roundedLots = Math.floor((rawLots + 1e-10) / lotStep) * lotStep;
  const allowed =
    state.dailyRealizedLossUSD < CONFIG.maxDailyLossUSD &&
    state.consecutiveLosses < CONFIG.maxConsecutiveLosses &&
    state.openTrades < CONFIG.maxOpenTrades;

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
    estimatedLotsRoundedDown: Number(roundedLots.toFixed(2)),
    dailyRealizedLossUSD: state.dailyRealizedLossUSD,
    maxDailyLossUSD: CONFIG.maxDailyLossUSD,
    consecutiveLosses: state.consecutiveLosses,
    maxConsecutiveLosses: CONFIG.maxConsecutiveLosses,
    openTrades: state.openTrades,
    maxOpenTrades: CONFIG.maxOpenTrades,
    riskControlsAllowTrade: allowed && roundedLots > 0,
    tradeExecution: false,
    warning: "Estimate only. State is temporary and resets on restart. Verify broker contract size, volume step, spread, commissions and slippage. No orders are placed."
  });
});

// Read-only status for the current temporary risk-control state.
app.get("/api/risk-status", (req, res) => {
  resetDayIfNeeded();
  res.json({
    dailyRealizedLossUSD: state.dailyRealizedLossUSD,
    maxDailyLossUSD: CONFIG.maxDailyLossUSD,
    consecutiveLosses: state.consecutiveLosses,
    maxConsecutiveLosses: CONFIG.maxConsecutiveLosses,
    openTrades: state.openTrades,
    maxOpenTrades: CONFIG.maxOpenTrades,
    tradeExecution: false,
    note: "Temporary test state only. No trade-management or broker connection is implemented."
  });
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`Gold Momentum Backend running on port ${PORT}`);
});
