const express = require("express");
const session = require("express-session");
const path = require("path");
const crypto = require("crypto");

const app = express();
const PORT = process.env.PORT || 10000;

app.set("trust proxy", 1);
app.use(express.json());
app.use(session({
  name: "rugv2.sid",
  secret: "dev-only-change-me",
  resave: false,
  saveUninitialized: false,
  cookie: { maxAge: 1000 * 60 * 60 * 24 }
}));

const FEE_RATE = 0.01;
const KLINE_MS = 60_000;
const MAX_K = 240;
const ONLINE_REQUIRED_MS = 30 * 60 * 1000;
const ONLINE_REWARD = 100;

const users = new Map();
const coins = new Map();
const positions = new Map();
const trades = [];
const onlineSince = new Map();

function sha256(s) {
  return crypto.createHash("sha256").update(s).digest("hex");
}

function uid() {
  return crypto.randomBytes(8).toString("hex");
}

function fmtNum(n) {
  return Number(n).toLocaleString("en-US", { maximumFractionDigits: 6 });
}

function makeKline(open, time) {
  return {
    time,
    open,
    high: open,
    low: open,
    close: open,
    volume: 0
  };
}

function seedKlines(coin, points = 120) {
  const now = Date.now();
  const arr = [];
  let p = coin.price;
  for (let i = points - 1; i >= 0; i--) {
    const t = now - i * KLINE_MS;
    const open = p;
    const drift = coin.mode === "core"
      ? (coin.symbol === "HOODC" ? 0.004 : coin.symbol === "BLOB" ? -0.004 : 0.001)
      : 0;
    const close = Math.max(0.000001, open * (1 + drift + (Math.random() - 0.5) * 0.01));
    arr.push({
      time: t,
      open,
      high: Math.max(open, close) * (1 + Math.random() * 0.004),
      low: Math.min(open, close) * (1 - Math.random() * 0.004),
      close,
      volume: coin.mode === "core" ? 2000 + Math.random() * 6000 : 0
    });
    p = close;
  }
  coin.price = arr[arr.length - 1].close;
  coin.klines = arr;
}

function createCoinBase(cfg) {
  const id = cfg.id || uid();
  const coin = {
    id,
    name: cfg.name,
    symbol: cfg.symbol,
    price: cfg.initialPrice,
    supply: cfg.supply,
    marketCap: cfg.initialPrice * cfg.supply,
    volume24h: 0,
    mode: cfg.mode || "passive",
    phase: cfg.phase || "live",
    phaseEndsAt: cfg.phaseEndsAt || 0,
    klines: [],
    createdAt: Date.now(),
    creator: cfg.creator || null
  };
  seedKlines(coin);
  coins.set(id, coin);
  return coin;
}

createCoinBase({
  id: "hoodc",
  name: "HOODC",
  symbol: "HOODC",
  initialPrice: 10.64,
  supply: 1_000_000_000,
  mode: "core"
});

createCoinBase({
  id: "blob",
  name: "BLOB",
  symbol: "BLOB",
  initialPrice: 10.11,
  supply: 1_000_000_000,
  mode: "core"
});

createCoinBase({
  id: "fntoken",
  name: "FNTOKEN",
  symbol: "FNTOKEN",
  initialPrice: 0.88,
  supply: 1_000_000_000,
  mode: "core",
  phase: "pump",
  phaseEndsAt: Date.now() + 180_000
});

function ensureUser(username) {
  if (users.has(username)) return users.get(username);
  const u = {
    username,
    password: sha256("devid345"),
    cash: username === "930904A" ? 1_000_000_000 : 10_000,
    createdAt: Date.now()
  };
  users.set(username, u);
  return u;
}

function updateLastKline(coin, price, usdVolume) {
  const now = Date.now();
  let k = coin.klines[coin.klines.length - 1];
  if (!k || now - k.time >= KLINE_MS) {
    k = makeKline(coin.price, now);
    coin.klines.push(k);
    if (coin.klines.length > MAX_K) coin.klines.shift();
  }
  k.close = price;
  k.high = Math.max(k.high, price);
  k.low = Math.min(k.low, price);
  k.volume += usdVolume;
}

function fill(coin, side, usdAmount) {
  const oldPrice = coin.price;
  const impact = Math.min(0.08, usdAmount / 50000);
  const next = side === "buy"
    ? oldPrice * (1 + impact)
    : oldPrice * (1 - impact);

  coin.price = next;
  coin.marketCap = next * coin.supply;
  coin.volume24h += usdAmount;

  const trade = {
    id: uid(),
    coinId: coin.id,
    side,
    price: next,
    usd: usdAmount,
    time: Date.now()
  };
  trades.push(trade);
  if (trades.length > 1000) trades.shift();

  updateLastKline(coin, next, usdAmount);
  return trade;
}

function coreSide(coin) {
  if (coin.symbol === "HOODC") return Math.random() < 0.63 ? "buy" : "sell";
  if (coin.symbol === "BLOB") return Math.random() < 0.63 ? "sell" : "buy";

  if (coin.symbol === "FNTOKEN") {
    if (Date.now() > coin.phaseEndsAt) {
      if (coin.phase === "pump") {
        coin.phase = "dump";
        coin.phaseEndsAt = Date.now() + 1000;
      } else if (coin.phase === "dump") {
        coin.phase = "sideways";
        coin.phaseEndsAt = Date.now() + 240_000;
      } else {
        coin.phase = "pump";
        coin.phaseEndsAt = Date.now() + 180_000;
      }
    }
    if (coin.phase === "pump") return Math.random() < 0.76 ? "buy" : "sell";
    if (coin.phase === "dump") return Math.random() < 0.86 ? "sell" : "buy";
    return Math.random() < 0.5 ? "buy" : "sell";
  }
  return Math.random() < 0.5 ? "buy" : "sell";
}

function coreMarketTick() {
  for (const coin of coins.values()) {
    if (coin.mode !== "core") continue;
    const targetPerMin = 3000 + Math.random() * 5000;
    const amount = targetPerMin / 12;
    fill(coin, coreSide(coin), amount);
  }
 amount);
  }
}
setInterval(coreMarketTick, 5000);

function requireAuth(req, res, next) {
  if (!req.session.username) return res.status(401).json({ ok: false, error: "請先登入" });
  next();
}

app.post("/api/login", (req, res) => {
  const { username, password } = req.body || {};
  if (!username || !password) return res.status(400).json({ ok: false, error: "缺少帳密" });
  const u = ensureUser(username);
  if (u.password !== sha256(password)) return res.status(401).json({ ok: false, error: "帳密錯誤" });
  req.session.username = username;
  onlineSince.set(username, Date.now());
  res.json({ ok: true, user: { username: u.username, cash: u.cash } });
});

app.post("/api/logout", (req, res) => {
  req.session.destroy(() => res.json({ ok: true }));
});

app.get("/api/me", requireAuth, (req, res) => {
  const u = users.get(req.session.username);
  res.json({ ok: true, user: { username: u.username, cash: u.cash } });
});

app.post("/api/heartbeat", requireAuth, (req, res) => {
  const now = Date.now();
  if (!onlineSince.has(req.session.username)) onlineSince.set(req.session.username, now);
  res.json({ ok: true, onlineMs: now - onlineSince.get(req.session.username) });
});

app.post("/api/claim-online", requireAuth, (req, res) => {
  const u = users.get(req.session.username);
  const start = onlineSince.get(req.session.username) || Date.now();
  const ms = Date.now() - start;
  if (ms < ONLINE_REQUIRED_MS) {
    return res.status(400).json({ ok: false, error: "尚未滿 30 分鐘", onlineMs: ms });
  }
  u.cash += ONLINE_REWARD;
  onlineSince.set(req.session.username, Date.now());
  res.json({ ok: true, reward: ONLINE_REWARD, cash: u.cash });
});

app.get("/api/coins", (req, res) => {
  const list = [...coins.values()].map(c => ({
    id: c.id,
    name: c.name,
    symbol: c.symbol,
    price: c.price,
    marketCap: c.marketCap,
    volume24h: c.volume24h,
    mode: c.mode,
    phase: c.phase
  }));
  res.json({ ok: true, coins: list });
});

app.get("/api/coins/:id", (req, res) => {
  const c = coins.get(req.params.id);
  if (!c) return res.status(404).json({ ok: false, error: "幣不存在" });
  res.json({
    ok: true,
    coin: {
      id: c.id,
      name: c.name,
      symbol: c.symbol,
      price: c.price,
      marketCap: c.marketCap,
      volume24h: c.volume24h,
      mode: c.mode,
      phase: c.phase,
      klines: c.klines.slice(-MAX_K)
    }
  });
});

app.get("/api/coins/:id/trades", (req, res) => {
  const list = trades.filter(t => t.coinId === req.params.id).slice(-30).reverse();
  res.json({ ok: true, trades: list });
});

app.post("/api/coins", requireAuth, (req, res) => {
  const { name, symbol, initialPrice, supply } = req.body || {};
  if (!name || !symbol || !Number(initialPrice) || !Number(supply)) {
    return res.status(400).json({ ok: false, error: "資料不完整" });
  }
  const coin = createCoinBase({
    name,
    symbol: String(symbol).toUpperCase(),
    initialPrice: Number(initialPrice),
    supply: Number(supply),
    mode: "passive",
    creator: req.session.username
  });
  res.json({ ok: true, coin: { id: coin.id } });
});

app.post("/api/trade", requireAuth, (req, res) => {
  const { coinId, side, usd } = req.body || {};
  const amount = Number(usd);
  const coin = coins.get(coinId);
  const u = users.get(req.session.username);
  if (!coin) return res.status(404).json({ ok: false, error: "幣不存在" });
  if (!Number.isFinite(amount) || amount <= 0) {
    return res.status(400).json({ ok: false, error: "金額錯誤" });
  }

  const fee = amount * FEE_RATE;
  const net = amount - fee;

  if (side === "buy") {
    if (u.cash < amount) return res.status(400).json({ ok: false, error: "餘額不足" });
    u.cash -= amount;
    const qty = net / coin.price;
    const key = `${u.username}:${coin.id}`;
    const pos = positions.get(key) || { qty: 0, avgPrice: 0 };
    pos.avgPrice = (pos.avgPrice * pos.qty + qty * coin.price) / (pos.qty + qty);
    pos.qty += qty;
    positions.set(key, pos);
    fill(coin, "buy", amount);
  } else if (side === "sell") {
    const key = `${u.username}:${coin.id}`;
    const pos = positions.get(key);
    if (!pos || pos.qty <= 0) return res.status(400).json({ ok: false, error: "沒有持倉" });
    const qty = net / coin.price;
    if (qty > pos.qty) return res.status(400).json({ ok: false, error: "持倉不足" });
    pos.qty -= qty;
    u.cash += net;
    if (pos.qty <= 1e-12) positions.delete(key);
    else positions.set(key, pos);
    fill(coin, "sell", amount);
  } else {
    return res.status(400).json({ ok: false, error: "side 錯誤" });
  }

  res.json({
    ok: true,
    price: coin.price,
    cash: u.cash,
    position: positions.get(`${u.username}:${coin.id}`) || null
  });
});

app.get("/api/positions", requireAuth, (req, res) => {
  const list = [];
  for (const [key, p] of positions.entries()) {
    if (!key.startsWith(req.session.username + ":")) continue;
    const coinId = key.split(":")[1];
    const c = coins.get(coinId);
    if (!c) continue;
    const value = p.qty * c.price;
    const pnl = (c.price - p.avgPrice) * p.qty;
    list.push({
      coinId,
      symbol: c.symbol,
      qty: p.qty,
      avgPrice: p.avgPrice,
      value,
      pnl,
      price: c.price
    });
  }
  const u = users.get(req.session.username);
  res.json({ ok: true, cash: u.cash, positions: list });
});

app.use(express.static(__dirname));
app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "index.html"));
});
app.get(/^\/(?!api).*/, (req, res) => {
  res.sendFile(path.join(__dirname, "index.html"));
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`RUGVERSE-V2 listening on ${PORT}`);
});
