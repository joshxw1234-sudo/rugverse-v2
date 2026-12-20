const express = require("express");
const session = require("express-session");
const crypto = require("crypto");
const path = require("path");

const app = express();
const PORT = process.env.PORT || 10000;
const FEE = 0.01;
const KLINE_MS = 60_000;
const MAX_K = 240;

app.use(express.json());
app.use(session({
  name: "rv2.sid",
  secret: "dev-secret-change-rugverse",
  resave: false,
  saveUninitialized: false,
  cookie: { maxAge: 30 * 864e5 }
}));

const users = new Map();
const coins = new Map();
const positions = new Map();
const trades = [];

const hash = p => crypto.createHash("sha256").update(p).digest("hex");
const rnd = (a, b) => a + Math.random() * (b - a);

function makeUser(username, password, balance) {
  return {
    id: crypto.randomUUID(),
    username,
    passwordHash: hash(password),
    balance,
    onlineSince: null
  };
}

const admin = makeUser("930904A", "devid345", 1_000_000_000);
admin.isAdmin = true;
users.set(admin.id, admin);

function pubUser(u) {
  return {
    id: u.id,
    username: u.username,
    balance: u.balance,
    isAdmin: !!u.isAdmin
  };
}

function bucket() {
  return Math.floor(Date.now() / KLINE_MS) * KLINE_MS;
}

function kline(open, time) {
  return { time, open, high: open, low: open, close: open, volume: 0 };
}

function seed(price) {
  const out = [];
  let p = price;
  const now = bucket();

  for (let i = MAX_K - 1; i >= 0; i--) {
    const t = now - i * KLINE_MS;
    const open = p;
    const close = open * rnd(0.985, 1.02);
    out.push({
      time: t,
      open,
      high: Math.max(open, close) * rnd(1, 1.005),
      low: Math.min(open, close) * rnd(0.995, 1),
      close,
      volume: rnd(2000, 7000)
    });
    p = close;
  }
  return out;
}

function makeCoin(name, symbol, price, supply, mode) {
  const id = crypto.randomUUID();
  const klines = seed(price);
  const last = klines[klines.length - 1];

  return {
    id,
    name,
    symbol,
    mode,
    price: last.close,
    supply,
    marketCap: last.close * supply,
    volume24h: 0,
    klines,
    phase: "pump",
    phaseUntil: Date.now() + 150_000,
    lowLiq: mode === "core" ? 0.5 : 0.95
  };
}

coins.set("HOODC", makeCoin("HOODCLASSICS", "HOODC", 10.64, 1e9, "core"));
coins.set("BLOB", makeCoin("BLOB", "BLOB", 10.11, 1e9, "core"));
coins.set("FNTOKEN", makeCoin("PirateToken", "FNTOKEN", 0.88, 1e9, "core"));

function ensureK(coin) {
  const b = bucket();
  const last = coin.klines[coin.klines.length - 1];

  if (!last || last.time !== b) {
    coin.klines.push(kline(coin.price, b));
    if (coin.klines.length > MAX_K) coin.klines.shift();
  }
}

function fill(coin, side, usd, user) {
  ensureK(coin);

  const old = coin.price;
  const lowLiq = coin.lowLiq ?? 0.95;
  let impact = Math.min(0.12, usd / 45000) / lowLiq;

  if (coin.mode === "core" && coin.phase === "dump") {
    impact *= 1.8;
  }

  const next = side === "buy"
    ? old * (1 + impact)
    : old * (1 - impact);

  const k = coin.klines[coin.klines.length - 1];
  k.high = Math.max(k.high, next);
  k.low = Math.min(k.low, next);
  k.close = next;
  k.volume += usd;

  coin.price = next;
  coin.marketCap = next * coin.supply;
  coin.volume24h += usd;

  const fee = usd * FEE;
  const net = usd - fee;
  const qty = net / old;

  trades.push({
    id: crypto.randomUUID(),
    coinId: coin.id,
    symbol: coin.symbol,
    side,
    usd,
    fee,
    price: old,
    qty,
    user: user?.username || "market",
    time: Date.now()
  });

  return { price: old, next, fee, net, qty };
}

function coreSide(coin) {
  if (coin.symbol === "HOODC") {
    return Math.random() < 0.64 ? "buy" : "sell";
  }

  if (coin.symbol === "BLOB") {
    return Math.random() < 0.64 ? "sell" : "buy";
  }

  if (coin.symbol === "FNTOKEN") {
    if (Date.now() > coin.phaseUntil) {
      if (coin.phase === "pump") {
        coin.phase = "dump";
        coin.phaseUntil = Date.now() + 1000;
      } else if (coin.phase === "dump") {
        coin.phase = "sideways";
        coin.phaseUntil = Date.now() + 240_000;
      } else {
        coin.phase = "pump";
        coin.phaseUntil = Date.now() + 180_000;
      }
    }

    if (coin.phase === "pump") return Math.random() < 0.78 ? "buy" : "sell";
    if (coin.phase === "dump") return Math.random() < 0.88 ? "sell" : "buy";
    return Math.random() > 0.5 ? "buy" : "sell";
  }

  return Math.random() > 0.5 ? "buy" : "sell";
}

// 只有三隻核心幣自動成交；自創幣不進來
setInterval(() => {
  for (const id of ["HOODC", "BLOB", "FNTOKEN"]) {
    const c = coins.get(id);
    if (!c) continue;

    const targetPerMin = rnd(3000, 8000);
    const amount = (targetPerMin / 12) * rnd(0.6, 1.4);
    fill(c, coreSide(c), amount, { username: "market" });

    if (c.mode === "core" && Math.random() < 0.08) {
      fill(c, coreSide(c), amount * rnd(1.8, 3), { username: "market" });
    }
  }
}, 5000);

function login(req, res, next) {
  const u = users.get(req.session.userId);
  if (!u) return res.status(401).json({ ok: false, error: "請先登入" });
  req.user = u;
  next();
}

app.post("/api/register", (req, res) => {
  const { username, password } = req.body;
  if (!username || !password) {
    return res.status(400).json({ ok: false, error: "資料不完整" });
  }

  for (const u of users.values()) {
    if (u.username === username) {
      return res.status(400).json({ ok: false, error: "帳號已存在" });
    }
  }

  const u = makeUser(username, password, 10_000);
  users.set(u.id, u);
  req.session.userId = u.id;
  res.json({ ok: true, user: pubUser(u) });
});

app.post("/api/login", (req, res) => {
  const { username, password } = req.body;
  const u = [...users.values()].find(x => x.username === username);

  if (!u || u.passwordHash !== hash(password)) {
    return res.status(401).json({ ok: false, error: "帳號或密碼錯誤" });
  }

  u.onlineSince = Date.now();
  req.session.userId = u.id;
  res.json({ ok: true, user: pubUser(u) });
});

app.get("/api/me", login, (req, res) => {
  res.json({ ok: true, user: pubUser(req.user) });
});

app.get("/api/coins", login, (req, res) => {
  res.json({
    ok: true,
    coins: [...coins.values()].map(c => ({
      id: c.id,
      name: c.name,
      symbol: c.symbol,
      price: c.price,
      marketCap: c.marketCap,
      volume24h: c.volume24h,
      mode: c.mode,
      phase: c.phase
    }))
  });
});

app.get("/api/coins/:id", login, (req, res) => {
  const c = coins.get(req.params.id);
  if (!c) return res.status(404).json({ ok: false, error: "找不到幣" });
  ensureK(c);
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
      phase: c.phase
    },
    klines: c.klines
  });
});

app.post("/api/coin/create", login, (req, res) => {
  const { name, symbol, initialPrice, supply } = req.body;
  const p = Number(initialPrice);
  const s = Number(supply);

  if (!name || !symbol || !p || !s) {
    return res.status(400).json({ ok: false, error: "資料錯誤" });
  }

  const c = makeCoin(name, symbol.toUpperCase(), p, s, "passive");
  coins.set(c.id, c);
  res.json({ ok: true, coin: c });
});

app.post("/api/trade", login, (req, res) => {
  const { coinId, side, usd } = req.body;
  const c = coins.get(coinId);
  const amount = Number(usd);

  if (!c) return res.status(404).json({ ok: false, error: "找不到幣" });
  if (!["buy", "sell"].includes(side) || !Number.isFinite(amount) || amount <= 0) {
    return res.status(400).json({ ok: false, error: "交易錯誤" });
  }

  const u = req.user;

  if (side === "buy") {
    if (u.balance < amount) {
      return res.status(400).json({ ok: false, error: "餘額不足" });
    }

    u.balance -= amount;
    const f = fill(c, "buy", amount, u);

    let pos = positions.get(u.id + ":" + c.id);
    if (!pos) {
      pos = { qty: 0, avg: 0 };
      positions.set(u.id + ":" + c.id, pos);
    }

    const total = pos.qty + f.qty;
    pos.avg = (pos.avg * pos.qty + f.qty * f.price) / total;
    pos.qty = total;

    return res.json({ ok: true, fill: f, user: pubUser(u) });
  }

  const pos = positions.get(u.id + ":" + c.id);
  if (!pos || pos.qty <= 0) {
    return res.status(400).json({ ok: false, error: "沒有持倉" });
  }

  const qty = amount / c.price;
  if (qty > pos.qty) {
    return res.status(400).json({ ok: false, error: "持倉不足" });
  }

  const gross = qty * c.price;
  const f = fill(c, "sell", gross, u);

  pos.qty -= qty;
  u.balance += f.net;

  if (pos.qty <= 0) {
    positions.delete(u.id + ":" + c.id);
  }

  res.json({ ok: true, fill: f, user: pubUser(u) });
});

app.get("/api/positions", login, (req, res) => {
  const list = [];

  for (const [key, p] of positions) {
    if (!key.startsWith(req.user.id + ":")) continue;
    const cid = key.split(":")[1];
    const c = coins.get(cid);
    if (!c) continue;

    list.push({
      symbol: c.symbol,
      name: c.name,
      qty: p.qty,
      avg: p.avg,
      value: p.qty * c.price
    });
  }

  res.json({ ok: true, positions: list });
});

app.get("/api/trades/:id", login, (req, res) => {
  const list = trades
    .filter(t => t.coinId === req.params.id)
    .slice(-30)
    .reverse();
  res.json({ ok: true, trades: list });
});

// 靜態與根頁放在 API 之後
app.use(express之後
app.use(express.static(__dirname));

app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "index.html"));
});

app.get(/^\/(?!api).*/, (req, res) => {
  res.sendFile(path.join(__dirname, "index.html"));
});

app.listen(PORT, () => {
  console.log(`RUGVERSE-V2 listening on ${PORT}`);
});
