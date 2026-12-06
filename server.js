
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
const PORT = process.env.PORT || 3000;
const PORT = process.env.PORT || 3000;

app.listen(PORT, "0.0.0.0", () => {
  console.log(`Server running on port ${PORT}`);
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

    if (!response.ok || data.status === "error" || !data.values) {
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
