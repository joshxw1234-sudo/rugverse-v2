const express = require("express");
const session = require("express-session");
const crypto = require("crypto");

const app = express();
const PORT = process.env.PORT || 10000;

const ADMIN_USERNAME = "josh001";
const ADMIN_PASSWORD = "devid345";
const ADMIN_BALANCE = 1_000_000_000;
const START_BALANCE = 10_000;
const MAX_LEVERAGE = 100;
const SLOT_WIN_RATE = 0.60;
const MAINTENANCE_RATE = 0.005;

const users = new Map();
const coins = new Map();
const positions = new Map();
const trades = [];

function hashPassword(pw) {
  return crypto.createHash("sha256").update(pw).digest("hex");
}

function userKey(username) {
  return "local:" + String(username).trim().toLowerCase();
}

function createUser(username, password) {
  const key = userKey(username);
  if (users.has(key)) return null;

  const isAdmin =
    username.trim() === ADMIN_USERNAME && password === ADMIN_PASSWORD;

  const user = {
    username: username.trim(),
    passwordHash: hashPassword(password),
    balance: isAdmin ? ADMIN_BALANCE : START_BALANCE,
    isAdmin,
    createdAt: Date.now()
  };

  users.set(key, user);
  return user;
}

function verifyPassword(user, password) {
  return user.passwordHash === hashPassword(password);
}

function getCoin(coinId) {
  return coins.get(coinId);
}

function pnlOf(pos, currentPrice) {
  if (pos.side === "long") {
    return (currentPrice - pos.entryPrice) * pos.amount;
  }
  return (pos.entryPrice - currentPrice) * pos.amount;
}

function equityOf(pos, currentPrice) {
  return pos.margin + pnlOf(pos, currentPrice);
}

function liquidateIfNeeded(pos) {
  const coin = getCoin(pos.coinId);
  if (!coin) return false;

  const equity = equityOf(pos, coin.price);
  const notional = pos.amount * coin.price;
  const maintenance = notional * MAINTENANCE_RATE;

  if (equity <= maintenance || equity <= 0) {
    const loss = pos.margin;
    const user = users.get(pos.ownerKey);

    if (user) {
      user.balance += Math.max(0, equity - loss);
    }

    trades.push({
      type: "liquidate",
      owner: pos.ownerKey,
      coinId: pos.coinId,
      margin: pos.margin,
      pnl: -loss,
      time: Date.now()
    });

    positions.delete(pos.id);
    return true;
  }

  return false;
}

function scanLiquidations() {
  for (const pos of Array.from(positions.values())) {
    liquidateIfNeeded(pos);
  }
}

app.use(express.json());
app.use(session({
  name: "rugv2.sid",
  secret: "rugverse-v2-dev-secret-change-me",
  resave: false,
  saveUninitialized: false,
  cookie: {
    maxAge: 30 * 24 * 60 * 60 * 1000,
    secure: "auto"
  }
}));

app.set("trust proxy", 1);

function requireLogin(req, res, next) {
  if (!req.session.userKey) {
    return res.status(401).json({ ok: false, error: "請先登入" });
  }
  next();
}

app.post("/api/register", (req, res) => {
  const { username, password } = req.body || {};

  if (!username || !password) {
    return res.status(400).json({ ok: false, error: "需要帳號和密碼" });
  }

  if (String(username).trim().length < 2 || String(username).length > 20) {
    return res.status(400).json({ ok: false, error: "帳號需 2-20 字" });
  }

  if (String(password).length < 4) {
    return res.status(400).json({ ok: false, error: "密碼至少 4 字" });
  }

  const user = createUser(username, password);
  if (!user) {
    return res.status(409).json({ ok: false, error: "帳號已存在" });
  }

  req.session.userKey = userKey(username);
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

  if (!user || !verifyPassword(user, password)) {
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
  const user = users.get(req.session.userKey);
  if (!user) {
    req.session.destroy();
    return res.status(401).json({ ok: false, error: "找不到使用者" });
  }

  res.json({
    ok: true,
    user: {
      username: user.username,
      balance: user.balance,
      isAdmin: user.isAdmin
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
  res.json({
    ok: true,
    coins: Array.from(coins.values())
  });
});

app.post("/api/coin/create", requireLogin, (req, res) => {
  const user = users.get(req.session.userKey);
  const { name, symbol, price } = req.body || {};

  if (!user.isAdmin) {
    return res.status(403).json({ ok: false, error: "只有管理員能建幣" });
  }

  const startPrice = Number(price);
  if (!name || !symbol || !Number.isFinite(startPrice) || startPrice <= 0) {
    return res.status(400).json({ ok: false, error: "幣名、代號、有效價格" });
  }

  const id = "coin_" + crypto.randomBytes(6).toString("hex");
  coins.set(id, {
    id,
    name: String(name).trim(),
    symbol: String(symbol).trim().toUpperCase(),
    price: startPrice,
    createdAt: Date.now()
  });

  res.json({ ok: true, coin: coins.get(id) });
});

app.post("/api/trade", requireLogin, (req, res) => {
  const user = users.get(req.session.userKey);
  const { coinId, amount, side } = req.body || {};
  const coin = getCoin(coinId);
  const qty = Number(amount);

  if (!coin || !Number.isFinite(qty) || qty <= 0) {
    return res.status(400).json({ ok: false, error: "交易參數錯誤" });
  }

  const cost = qty * coin.price;
  if (side === "buy") {
    if (user.balance < cost) {
      return res.status(400).json({ ok: false, error: "餘額不足" });
    }
    user.balance -= cost;
  } else if (side === "sell") {
    user.balance += cost;
  } else {
    return res.status(400).json({ ok: false, error: "side 必須 buy/sell" });
  }

  trades.push({
    owner: userKey(user.username),
    coinId,
    side,
    amount: qty,
    price: coin.price,
    time: Date.now()
  });

  res.json({ ok: true, balance: user.balance });
});

app.post("/api/leverage/open", requireLogin, (req, res) => {
  scanLiquidations();
  const user = users.get(req.session.userKey);
  const { coinId, amount, leverage, side } = req.body || {};
  const coin = getCoin(coinId);
  const qty = Number(amount);
  const lev = Number(leverage);

  if (!coin || !Number.isFinite(qty) || qty <= 0) {
    return res.status(400).json({ ok: false, error: "參數錯誤" });
  }

  if (!Number.isInteger(lev) || lev < 1 || lev > MAX_LEVERAGE) {
    return res.status(400).json({ ok: false, error: `槓桿需 1-${MAX_LEVERAGE}` });
  }

  if (side !== "long" && side !== "short") {
    return res.status(400).json({ ok: false, error: "side 必須 long/short" });
  }

  const existing = Array.from(positions.values()).find(
    p => p.ownerKey === userKey(user.username) && p.coinId === coinId
  );

  if (existing) {
    return res.status(400).json({ ok: false, error: "已有此幣倉位，請先平倉" });
  }

  const notional = qty * coin.price;
  const margin = notional / lev;

  if (user.balance < margin) {
    return res.status(400).json({ ok: false, error: "保證金不足" });
  }

  user.balance -= margin;

  const pos = {
    id: "pos_" + crypto.randomBytes(8).toString("hex"),
    ownerKey: userKey(user.username),
    coinId,
    side,
    amount: qty,
    leverage: lev,
    entryPrice: coin.price,
    margin,
    createdAt: Date.now()
  };

  positions.set(pos.id, pos);
  res.json({ ok: true, position: pos, balance: user.balance });
});

app.post("/api/leverage/close", requireLogin, (req, res) => {
  const user = users.get(req.session.userKey);
  const { positionId } = req.body || {};
  const pos = positions.get(positionId);

  if (!pos || pos.ownerKey !== userKey(user.username)) {
    return res.status(404).json({ ok: false, error: "找不到倉位" });
  }

  const coin = getCoin(pos.coinId);
  if (!coin) {
    positions.delete(pos.id);
    return res.status(400).json({ ok: false, error: "幣不存在" });
  }

  const pnl = pnlOf(pos, coin.price);
  const equity = equityOf(pos, coin.price);

  if (equity <= 0) {
    user.balance += 0;
    positions.delete(pos.id);
    return res.json({
      ok: true,
      liquidated: true,
      finalPnl: -pos.margin,
      balance: user.balance
    });
  }

  const returned = Math.max(0, pos.margin + pnl);
  user.balance += returned;
  positions.delete(pos.id);

  res.json({
    ok: true,
    pnl,
    returned,
    balance: user.balance
  });
});

app.get("/api/positions", requireLogin, (req, res) => {
  scanLiquidations();
  const key = req.session.userKey;
  const list = Array.from(positions.values())
    .filter(p => p.ownerKey === key)
    .map(p => {
      const coin = getCoin(p.coinId);
      const price = coin ? coin.price : 0;
      return {
        ...p,
        currentPrice: price,
        pnl: pnlOf(p, price),
        equity: equityOf(p, price)
      };
    });

  res.json({ ok: true, positions: list });
});

app.post("/api/slot", requireLogin, (req, res) => {
  const user = users.get(req.session.userKey);
  const bet = Number((req.body || {}).bet);

  if (!Number.isFinite(bet) || bet <= 0) {
    return res.status(400).json({ ok: false, error: "下注金額錯誤" });
  }

  if (user.balance < bet) {
    return res.status(400).json({ ok: false, error: "餘額不足" });
  }

  user.balance -= bet;

  const win = Math.random() < SLOT_WIN_RATE;
  let multiplier = 0;

  if (win) {
    const roll = Math.random();
    if (roll < 0.05) multiplier = 10;
    else if (roll < 0.30) multiplier = 3;
    else multiplier = 1.8;
  }

  const payout = win ? bet * multiplier : 0;
  user.balance += payout;

  res.json({
    ok: true,
    win,
    multiplier,
    payout,
    balance: user.balance
  });
});

app.listen(PORT, () => {
  console.log(`RUGVERSE-V2 listening on ${PORT}`);
});
