const express = require("express");
const session = require("express-session");
const crypto = require("crypto");
const path = require("path");

const app = express();
const PORT = process.env.PORT || 3000;

const ADMIN_USERNAME = "josh001";
const ADMIN_PASSWORD = "devid345";
const ADMIN_BALANCE = 1_000_000_000;
const START_BALANCE = 10_000;
const MAX_LEVERAGE = 100;
const MAINTENANCE_RATE = 0.005;
const SLOT_WIN_RATE = 0.60;

const users = new Map();
const coins = new Map();
const positions = new Map();
const trades = [];

function userKey(username) {
  return "local:" + String(username).trim().toLowerCase();
}

function hashPassword(password) {
  return crypto.createHash("sha256").update(password).digest("hex");
}

function verifyPassword(password, hash) {
  return hashPassword(password) === hash;
}

function createUser(username, password) {
  const key = userKey(username);
  if (users.has(key)) return null;

  const isAdmin =
    username === ADMIN_USERNAME && password === ADMIN_PASSWORD;

  const user = {
    username,
    passwordHash: hashPassword(password),
    balance: isAdmin ? ADMIN_BALANCE : START_BALANCE,
    isAdmin,
    createdAt: Date.now()
  };

  users.set(key, user);
  return user;
}

function getCurrentUser(req) {
  if (!req.session || !req.session.userKey) return null;
  return users.get(req.session.userKey) || null;
}

function requireLogin(req, res, next) {
  const user = getCurrentUser(req);
  if (!user) {
    return res.status(401).json({ ok: false, error: "請先登入" });
  }
  req.user = user;
  next();
}

function makeId() {
  return crypto.randomBytes(8).toString("hex");
}

function addTrade(trade) {
  trades.push(trade);
  if (trades.length > 500) trades.shift();
}

function scanLiquidations() {
  for (const [id, pos] of positions) {
    const coin = coins.get(pos.coinId);
    if (!coin) continue;

    const pnl = pos.side === "long"
      ? (coin.price - pos.entryPrice) * pos.amount
      : (pos.entryPrice - coin.price) * pos.amount;

    const equity = pos.margin + pnl;

    if (equity <= 0) {
      const user = users.get(pos.ownerKey);
      if (user) {
        user.balance += 0;
      }
      positions.delete(id);
      addTrade({
        type: "liquidation",
        positionId: id,
        coinId: pos.coinId,
        side: pos.side,
        amount: pos.amount,
        loss: pos.margin,
        time: Date.now()
      });
    }
  }
}

app.use(express.json());
app.set("trust proxy", 1);

app.use(session({
  name: "rugv2.sid",
  secret: "rugverse-v2-local-secret-change-me",
  resave: false,
  saveUninitialized: false,
  cookie: {
    secure: "auto",
    maxAge: 30 * 24 * 60 * 60 * 1000
  }
}));

app.post("/api/register", (req, res) => {
  const { username, password } = req.body || {};
  if (!username || !password) {
    return res.status(400).json({ ok: false, error: "需要帳號和密碼" });
  }

  const key = userKey(username);
  if (users.has(key)) {
    return res.status(400).json({ ok: false, error: "帳號已存在" });
  }

  const user = createUser(username, password);
  req.session.userKey = key;

  res.json({
    ok: true,
    user: {
      username: user.username,
      balance: user.balance,
      isAdmin: user.isAdmin
    }
  });
});

app.post("/api/login", (req, res) => {
  const { username, password } = req.body || {};
  const key = userKey(username);
  const user = users.get(key);

  if (!user || !verifyPassword(password, user.passwordHash)) {
    return res.status(401).json({ ok: false, error: "帳號或密碼錯誤" });
  }

  req.session.userKey = key;
  res.json({
    ok: true,
    user: {
      username: user.username,
      balance: user.balance,
      isAdmin: user.isAdmin
    }
  });
});

app.get("/api/me", requireLogin, (req, res) => {
  res.json({
    ok: true,
    user: {
      username: req.user.username,
      balance: req.user.balance,
      isAdmin: req.user.isAdmin
    }
  });
});

app.post("/api/logout", (req, res) => {
  req.session.destroy(() => {
    res.json({ ok: true });
  });
});

app.get("/api/coins", (req, res) => {
  scanLiquidations();
  const list = Array.from(coins.values()).map(c => ({
    id: c.id,
    name: c.name,
    symbol: c.symbol,
    price: c.price,
    creator: c.creator
  }));
  res.json({ ok: true, coins: list });
});

app.post("/api/coin/create", requireLogin, (req, res) => {
  if (!req.user.isAdmin) {
    return res.status(403).json({ ok: false, error: "只有管理員能建立幣" });
  }

  const { name, symbol, price } = req.body || {};
  const p = Number(price);

  if (!name || !symbol || !Number.isFinite(p) || p <= 0) {
    return res.status(400).json({ ok: false, error: "資料錯誤" });
  }

  const coin = {
    id: makeId(),
    name: String(name),
    symbol: String(symbol).toUpperCase(),
    price: p,
    creator: req.user.username,
    createdAt: Date.now()
  };

  coins.set(coin.id, coin);
  res.json({ ok: true, coin });
});

app.post("/api/trade", requireLogin, (req, res) => {
  scanLiquidations();

  const { coinId, amount } = req.body || {};
  const coin = coins.get(coinId);
  const qty = Number(amount);

  if (!coin || !Number.isFinite(qty) || qty <= 0) {
    return res.status(400).json({ ok: false, error: "交易資料錯誤" });
  }

  const cost = qty * coin.price;
  if (req.user.balance < cost) {
    return res.status(400).json({ ok: false, error: "餘額不足" });
  }

  req.user.balance -= cost;
  addTrade({
    type: "buy",
    coinId,
    amount: qty,
    price: coin.price,
    cost,
    user: cost,
    user: req.user.username,
    time: Date.now()
  });

  res.json({
    ok: true,
    balance: req.user.balance,
    price: coin.price
  });
});

app.post("/api/leverage/open", requireLogin, (req, res) => {
  scanLiquidations();

  const { coinId, amount, leverage, side } = req.body || {};
  const coin = coins.get(coinId);
  const qty = Number(amount);
  const lev = Number(leverage);

  if (!coin || !Number.isFinite(qty) || qty <= 0) {
    return res.status(400).json({ ok: false, error: "資料錯誤" });
  }
  if (!["long", "short"].includes(side)) {
    return res.status(400).json({ ok: false, error: "方向錯誤" });
  }
  if (!Number.isInteger(lev) || lev < 1 || lev > MAX_LEVERAGE) {
    return res.status(400).json({ ok: false, error: "槓桿錯誤" });
  }

  for (const pos of positions.values()) {
    if (pos.ownerKey === req.session.userKey && pos.coinId === coinId) {
      return res.status(400).json({ ok: false, error: "已有持倉，先平倉" });
    }
  }

  const notional = qty * coin.price;
  const margin = notional / lev;

  if (req.user.balance < margin) {
    return res.status(400).json({ ok: false, error: "保證金不足" });
  }

  req.user.balance -= margin;

  const id = makeId();
  positions.set(id, {
    id,
    ownerKey: req.session.userKey,
    coinId,
    side,
    amount: qty,
    entryPrice: coin.price,
    margin,
    leverage: lev,
    openedAt: Date.now()
  });

  addTrade({
    type: "open",
    positionId: id,
    coinId,
    side,
    amount: qty,
    entryPrice: coin.price,
    margin,
    leverage: lev,
    time: Date.now()
  });

  res.json({ ok: true, positionId: id, balance: req.user.balance });
});

app.post("/api/leverage/close", requireLogin, (req, res) => {
  scanLiquidations();

  const { positionId } = req.body || {};
  const pos = positions.get(positionId);

  if (!pos || pos.ownerKey !== req.session.userKey) {
    return res.status(404).json({ ok: false, error: "找不到持倉" });
  }

  const coin = coins.get(pos.coinId);
  if (!coin) {
    positions.delete(positionId);
    return res.status(400).json({ ok: false, error: "幣不存在" });
  }

  const pnl = pos.side === "long"
    ? (coin.price - pos.entryPrice) * pos.amount
    : (pos.entryPrice - coin.price) * pos.amount;

  const equity = pos.margin + pnl;
  let returned;
  let liquidated = false;

  if (equity <= 0) {
    returned = 0;
    liquidated = true;
  } else {
    returned = pos.margin + pnl;
    if (returned < 0) returned = 0;
  }

  req.user.balance += returned;
  positions.delete(positionId);

  addTrade({
    type: liquidated ? "liquidation" : "close",
    positionId,
    coinId: pos.coinId,
    pnl,
    returned,
    liquidated,
    time: Date.now()
  });

  res.json({
    ok: true,
    pnl,
    returned,
    liquidated,
    balance: req.user.balance
  });
});

app.get("/api/positions", requireLogin, (req, res) => {
  scanLiquidations();

  const list = [];
  for (const pos of positions.values()) {
    if (pos.ownerKey !== req.session.userKey) continue;

    const coin = coins.get(pos.coinId);
    const pnl = coin
      ? (pos.side === "long"
        ? (coin.price - pos.entryPrice) * pos.amount
        : (pos.entryPrice - coin.price) * pos.amount)
      : 0;

    list.push({ ...pos, currentPrice: coin?.price, pnl });
  }

  res.json({ ok: true, positions: list });
});

app.post("/api/slot", requireLogin, (req, res) => {
  const bet = Number((req.body || {}).bet);
  if (!Number.isFinite(bet) || bet <= 0) {
    return res.status(400).json({ ok: false, error: "下注錯誤" });
  }
  if (req.user.balance < bet) {
    return res.status(400).json({ ok: false, error: "餘額不足" });
  }

  req.user.balance -= bet;

  let multiplier = 0;
  const win = Math.random() < SLOT_WIN_RATE;

  if (win) {
    const roll = Math.random();
    if (roll < 0.05) multiplier = 10;
    else if (roll < 0.30) multiplier = 3;
    else multiplier = 1.8;
  }

  const payout = Math.floor(bet * multiplier);
  req.user.balance += payout;

  addTrade({
    type: "slot",
    bet,
    multiplier,
    payout,
    win,
    time: Date.now()
  });

  res.json({
    ok: true,
    win,
    multiplier,
    payout,
    balance: req.user.balance
  });
});

app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "index.html"));
});

app.use(express.static(__dirname));

app.listen(PORT, () => {
  console.log(`RUGVERSE-V2 listening on ${PORT}`);
});
