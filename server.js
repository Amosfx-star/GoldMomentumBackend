

const express = require("express");
const cors = require("cors");

const app = express();

app.use(cors());
app.use(express.json());

app.get("/", (req, res) => {
  res.json({
    status: "online",
    app: "Gold Momentum Backend"
  });
});

app.get("/health", (req, res) => {
  res.json({ status: "healthy" });
});

app.get("/api/candles", async (req, res) => {
  try {
    const apiKey = process.env.TWELVE_DATA_API_KEY;

    if (!apiKey) {
      return res.status(503).json({
        error: "Market data API key not configured"
      });
    }

    const url = new URL(
      "https://api.twelvedata.com/time_series"
    );

    url.searchParams.set("symbol", "XAU/USD");
    url.searchParams.set("interval", "5min");
    url.searchParams.set("outputsize", "100");
    url.searchParams.set("apikey", apiKey);

    const response = await fetch(url);
    const data = await response.json();

    if (
      !response.ok ||
      data.status === "error" ||
      !data.values
    ) {
      return res.status(502).json({
        error: "Could not retrieve XAUUSD candles",
        details: data.message || "Market data unavailable"
      });
    }

    res.json({
      symbol: "XAU/USD",
      interval: "5min",
      candles: data.values
    });
  } catch (error) {
    res.status(500).json({
      error: "Market data request failed"
    });
  }
});

app.get("/api/signal", async (req, res) => {
  try {
    const apiKey = process.env.TWELVE_DATA_API_KEY;

    if (!apiKey) {
      return res.status(503).json({
        error: "Market data API key not configured"
      });
    }

    const url = new URL(
      "https://api.twelvedata.com/time_series"
    );

    url.searchParams.set("symbol", "XAU/USD");
    url.searchParams.set("interval", "5min");
    url.searchParams.set("outputsize", "100");
    url.searchParams.set("apikey", apiKey);

    const response = await fetch(url);
    const data = await response.json();

    if (!response.ok || !data.values || data.values.length < 30) {
      return res.status(502).json({
        error: "Insufficient candle data",
        details: data.message || "Data unavailable"
      });
    }

    const candles = data.values.slice().reverse();
    const closes = candles.map(c => Number(c.close));

    if (closes.some(c => !Number.isFinite(c))) {
      return res.status(502).json({
        error: "Invalid candle prices"
      });
    }

    function ema(values, period) {
      const k = 2 / (period + 1);
      let value = values[0];

      for (let i = 1; i < values.length; i++) {
        value = values[i] * k + value * (1 - k);
      }

      return value;
    }

    const fastNow = ema(closes.slice(-9), 9);
    const slowNow = ema(closes.slice(-21), 21);

    const previousCloses = closes.slice(0, -1);
    const fastPrevious = ema(previousCloses.slice(-9), 9);
    const slowPrevious = ema(previousCloses.slice(-21), 21);

    let signal = "WAIT";

    if (fastPrevious <= slowPrevious && fastNow > slowNow) {
      signal = "BUY";
    } else if (
      fastPrevious >= slowPrevious &&
      fastNow < slowNow
    ) {
      signal = "SELL";
    }

    res.json({
      symbol: "XAU/USD",
      timeframe: "M5",
      strategy: "EMA 9/21 crossover",
      signal,
      lastClose: closes[closes.length - 1],
      fastEMA: Number(fastNow.toFixed(3)),
      slowEMA: Number(slowNow.toFixed(3)),
      tradeExecution: false,
      message: signal === "WAIT"
        ? "No new EMA crossover detected"
        : "New crossover detected; verify before trading"
    });
  } catch (error) {
    res.status(500).json({
      error: "Signal calculation failed"
    });
  }
});

const PORT = process.env.PORT || 3000;

app.get("/api/risk", (req, res) => {
  const balance = Number(req.query.balance);
  const entry = Number(req.query.entry);
  const stopLoss = Number(req.query.stopLoss);
  const contractSize = Number(req.query.contractSize || 100);
  const riskPercent = 1;
  const safetyFactor = 0.90;

  if (
    !Number.isFinite(balance) ||
    !Number.isFinite(entry) ||
    !Number.isFinite(stopLoss) ||
    !Number.isFinite(contractSize) ||
    balance <= 0 ||
    entry <= 0 ||
    stopLoss <= 0 ||
    contractSize <= 0
  ) {
    return res.status(400).json({
      error: "Provide positive balance, entry, stopLoss and contractSize values."
    });
  }

  if (entry === stopLoss) {
    return res.status(400).json({
      error: "Entry and stop-loss prices must be different."
    });
  }

  const riskBudget = balance * riskPercent / 100;
  const stopDistance = Math.abs(entry - stopLoss);
  const riskPerLot = stopDistance * contractSize;
  const maxLotsBeforeBuffer = riskBudget / riskPerLot;
  const maxLotsAfterBuffer = maxLotsBeforeBuffer * safetyFactor;

  return res.json({
    symbol: "XAUUSD",
    balanceUSD: balance,
    riskPercent,
    riskBudgetUSD: Number(riskBudget.toFixed(2)),
    entry,
    stopLoss,
    stopDistance,
    assumedContractSize: contractSize,
    estimatedRiskPerStandardLotUSD: Number(riskPerLot.toFixed(2)),
    maxLotsBeforeBuffer: Number(maxLotsBeforeBuffer.toFixed(4)),
    maxLotsAfter10PercentBuffer: Number(maxLotsAfterBuffer.toFixed(4)),
    tradeExecution: false,
    warning: "Estimate only. Verify broker contract size, lot step, minimum volume, spread, commission and slippage before trading."
  });
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`Server running on port ${PORT}`);
});
