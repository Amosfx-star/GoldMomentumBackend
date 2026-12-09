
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

// Retrieve XAUUSD 5-minute candles.
async function fetchCandles() {
  const apiKey = process.env.TWELVE_DATA_API_KEY;

  if (!apiKey) {
    const error = new Error(
      "Market data API key not configured"
    );
    error.status = 503;
    throw error;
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
    !Array.isArray(data.values) ||
    data.values.length < 30
  ) {
    const error = new Error(
      data.message || "Insufficient market candle data"
    );
    error.status = 502;
    throw error;
  }

  // Twelve Data normally returns newest candles first.
  // Reverse so calculations run oldest to newest.
  const candles = data.values.slice().reverse();

  for (const candle of candles) {
    const values = [
      Number(candle.open),
      Number(candle.high),
      Number(candle.low),
      Number(candle.close)
    ];

    if (
      values.some(value => !Number.isFinite(value)) ||
      values[1] < values[2]
    ) {
      const error = new Error("Invalid candle data");
      error.status = 502;
      throw error;
    }
  }

  return candles;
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
      error: error.message || "Market data request failed"
    });
  }
});

// Calculate EMA values using the complete supplied history.
function calculateEma(values, period) {
  if (values.length < period) {
    throw new Error("Insufficient data for EMA");
  }

  const multiplier = 2 / (period + 1);
  const result = new Array(values.length);

  // Seed the EMA with the first period's simple average.
  let sum = 0;

  for (let i = 0; i < period; i++) {
    sum += values[i];
  }

  let ema = sum / period;
  result[period - 1] = ema;

  for (let i = period; i < values.length; i++) {
    ema =
      values[i] * multiplier +
      ema * (1 - multiplier);

    result[i] = ema;
  }

  return result;
}

// Detect crossovers from completed candles only.
app.get("/api/signal", async (req, res) => {
  try {
    const allCandles = await fetchCandles();

    // Exclude the newest candle because it may still be forming.
    const candles = allCandles.slice(0, -1);

    if (candles.length < 30) {
      return res.status(502).json({
        error: "Not enough completed candles"
      });
    }

    const closes = candles.map(c => Number(c.close));

    const fastSeries = calculateEma(closes, 9);
    const slowSeries = calculateEma(closes, 21);

    const last = closes.length - 1;
    const previous = last - 1;

    const fastPrevious = fastSeries[previous];
    const slowPrevious = slowSeries[previous];
    const fastNow = fastSeries[last];
    const slowNow = slowSeries[last];

    let signal = "WAIT";

    if (
      fastPrevious <= slowPrevious &&
      fastNow > slowNow
    ) {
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
      lastCompletedCandle: candles[last].datetime,
      lastClose: closes[last],
      fastEMA: Number(fastNow.toFixed(5)),
      slowEMA: Number(slowNow.toFixed(5)),
      previousFastEMA: Number(fastPrevious.toFixed(5)),
      previousSlowEMA: Number(slowPrevious.toFixed(5)),
      tradeExecution: false,
      message:
        signal === "WAIT"
          ? "No new crossover on the last two completed candles"
          : "EMA crossover detected; verify before trading"
    });
  } catch (error) {
    res.status(error.status || 500).json({
      error: error.message || "Signal calculation failed"
    });
  }
});

// Risk calculator: 1% risk budget and 10% safety buffer.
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
      error:
        "Provide positive balance, entry, stopLoss and contractSize values."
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
  const maxLotsAfterBuffer =
    maxLotsBeforeBuffer * safetyFactor;

  return res.json({
    symbol: "XAUUSD",
    balanceUSD: balance,
    riskPercent,
    riskBudgetUSD: Number(riskBudget.toFixed(2)),
    entry,
    stopLoss,
    stopDistance,
    assumedContractSize: contractSize,
    estimatedRiskPerStandardLotUSD:
      Number(riskPerLot.toFixed(2)),
    maxLotsBeforeBuffer:
      Number(maxLotsBeforeBuffer.toFixed(4)),
    maxLotsAfter10PercentBuffer:
      Number(maxLotsAfterBuffer.toFixed(4)),
    tradeExecution: false,
    warning:
      "Estimate only. Verify broker contract size, lot step, minimum volume, spread, commission and slippage before trading."
  });
});

const PORT = process.env.PORT || 3000;

app.listen(PORT, "0.0.0.0", () => {
  console.log(`Server running on port ${PORT}`);
});
