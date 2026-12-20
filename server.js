const express = require("express");
const session = require("express-session");
const crypto = require("crypto");

const app = express();
const PORT = process.env.PORT || 10000;

app.use(express.json());
app.use(session({
  name: "rugv2.sid",
  secret: "dev-only-not-secure-rugverse-v2",
  resave: false,
  saveUninitialized: false,
  cookie: { secure: "auto", maxAge: 30 * 24 * 3600 * 1000 }
}));

const users = new Map();
const coins = new Map();
const positions = new Map();
const trades = [];
const orders = new Map();
const comments = new Map();
const bets = [];

const KLINE_MS = 15000;
const MAX_KLINES = 240;

function now() { return Date.now(); }
function lastKline(coin) {
  return coin.klines[coin.klines.length - 1];
}

function hashPassword(pw) {
  return crypto.createHash("sha256").update(pw).digest("hex");
}

function fmtUsd(n) {
  return "$" + Number(n).toLocaleString("zh-TW", { maximumFractionDigits: 2 });
}

// ========== 種子 K 線 ==========
function seedKlines(coin) {
  const arr = [];
  let p = coin.price;
  const t0 = now() - 80 * KLINE_MS;

  for (let i = 0; i < 80; i++) {
    const open = p;
    const drift = (Math.random() - 0.48) * 0.02;
    const close = Math.max(0.000001, open * (1 + drift));
    const high = Math.max(open, close) * (1 + Math.random() * 0.012);
    const low = Math.min(open, close) * (1 - Math.random() * 0.012);
    const volume = 2000 + Math.random() * 18000;
    arr.push({ time: t0 + i * KLINE_MS, open, high, low, close, volume });
    p = close;
  }

  const open = p;
  arr.push({
    time: now(),
    open,
    high: open,
    low: open,
    close: open,
    volume: 0
  });

  coin.klines = arr;
  coin.price = open;
}

// ========== 三隻劇本幣 ==========
const SCRIPT_COINS = [
  {
    id: "coin_hoodc",
    symbol: "HOODC",
    name: "每日慢漲",
    startPrice: 10.64,
    mode: "daily_up",
    targetDaily: 0.22,
    volatility: 0.0035,
    supply: 1_000_000_000
  },
  {
    id: "coin_blob",
    symbol: "BLOB",
    name: "每日慢跌",
    startPrice: 10.11,
    mode: "daily_down",
    targetDaily: -0.23,
    volatility: 0.0035,
    supply: 1_000_000_000
  },
  {
    id: "coin_fntoken",
    symbol: "FNTOKEN",
    name: "狂拉洗盤",
    startPrice: 0.88,
    mode: "pump_cycle",
    volatility: 0.006,
    supply: 1_000_000_000,
    // 原型用 150 秒，方便看循環；正式幾小時改成 3*3600*1000
    pumpMs: 150_000,
    dumpMs: 1_000,
    sidewaysMs: 20_000,
    dumpRatio: 0.85
  }
];

function makeScriptCoin(cfg) {
  const coin = {
    ...cfg,
    price: cfg.startPrice,
    startPrice: cfg.startPrice,
    marketCap: cfg.startPrice * cfg.supply,
    volume24h: 0,
    klines: [],
    phase: "pump",
    phaseUntil: now() + cfg.pumpMs,
    createdAt: now()
  };
  seedKlines(coin);
  coins.set(coin.id, coin);
  return coin;
}

SCRIPT_COINS.forEach(makeScriptCoin);

// 額外一般幣
function addPlainCoin(symbol, name, price) {
  const id = "coin_" + symbol.toLowerCase();
  const supply = 500_000_000;
  const coin = {
    id, symbol, name,
    price,
    startPrice: price,
    supply,
    marketCap: price * supply,
    volume24h: 0,
    klines: [],
    createdAt: now()
  };
  seedKlines(coin);
  coins.set(id, coin);
}
addPlainCoin("MOON", "模擬月幣", 2.35);

// ========== 使用者 ==========
function createUser(username, password, isAdmin = false) {
  const id = "u_" + crypto.randomBytes(6).toString("hex");
  const user = {
    id,
    username,
    passwordHash: hashPassword(password),
    balance: isAdmin ? 1_000_000_000 : 10_000,
    isAdmin,
    createdAt: now()
  };
  users.set(id, user);
  return user;
}

createUser("josh001", "devid345", true);

function publicUser(u) {
  return {
    id: u.id,
    username: u.username,
    balance: u.balance,
    isAdmin: !!u.isAdmin
  };
}

function requireLogin(req, res, next) {
  if (!req.session.userId) return res.status(401).json({ ok: false, error: "請先登入" });
  const user = users.get(req.session.userId);
  if (!user) return res.status(401).json({ ok: false, error: "使用者不存在" });
  req.user = user;
  next();
}

app.post("/api/register", (req, res) => {
  const username = String(req.body?.username || "").trim();
  const password = String(req.body?.password || "");
  if (username.length < 2) return res.status(400).json({ ok: false, error: "使用者名稱至少 2 字" });
  if (password.length < 4) return res.status(400).json({ ok: false, error: "密碼至少 4 字" });

  for (const u of users.values()) {
    if (u.username === username) return res.status(400).json({ ok: false, error: "名稱已被使用" });
  }

  const user = createUser(username, password);
  req.session.userId = user.id;
  res.json({ ok: true, user: publicUser(user) });
});

app.post("/api/login", (req, res) => {
  const username = String(req.body?.username || "").trim();
  const password = String(req.body?.password || "");
  const user = [...users.values()].find(u => u.username === username);
  if (!user || user.passwordHash !== hashPassword(password)) {
    return res.status(401).json({ ok: false, error: "帳號或密碼錯誤" });
  }
  req.session.userId = user.id;
  res.json({ ok: true, user: publicUser(user) });
});

app.post("/api/logout", (req, res) => {
  req.session.destroy(() => res.json({ ok: true }));
});

app.get("/api/me", (req, res) => {
  if (!req.session.userId) return res.json({ ok: false });
  const user = users.get(req.session.userId);
  if (!user) return res.json({ ok: false });
  res.json({ ok: true, user: publicUser(user) });
});

// ========== 行情引擎 ==========
function applyLastKline(coin, price) {
  coin.price = price;
  coin.marketCap = price * coin.supply;
  const k = lastKline(coin);
  if (k) {
    k.close = price;
    k.high = Math.max(k.high, price);
    k.low = Math.min(k.low, price);
  }
}

function driftScriptCoin(coin, dtMs) {
  const t = now();
  let p = coin.price;

  if (coin.mode === "daily_up" || coin.mode === "daily_down") {
    const ticksPerDay = 86400000 / dtMs;
    const perTick = Math.pow(1 + coin.targetDaily, 1 / ticksPerDay) - 1;
    p *= 1 + perTick;
    p *= 1 + (Math.random() - 0.5) * coin.volatility;
    applyLastKline(coin, Math.max(0.000001, p));
    return;
  }

  if (coin.mode === "pump_cycle") {
    if (t >= coin.phaseUntil) {
      if (coin.phase === "pump") {
        coin.phase = "dump";
        coin.phaseUntil = t + coin.dumpMs;
        p = coin.price * (1 - coin.dumpRatio);
        applyLastKline(coin, Math.max(0.000001, p));
        return;
      }
      if (coin.phase === "dump") {
        coin.phase = "sideways";
        coin.phaseUntil = t + coin.sidewaysMs;
        return;
      }
      if (coin.phase === "sideways") {
        coin.phase = "pump";
        coin.phaseUntil = t + coin.pumpMs;
        coin.startPrice = coin.price;
        return;
      }
    }

    if (coin.phase === "pump") {
      const perTick = 0.006 + Math.random() * 0.006;
      p *= 1 + perTick;
      p *= 1 + (Math.random() - 0.5) * coin.volatility * 0.4;
    } else if (coin.phase === "sideways") {
      p *= 1 + (Math.random() - 0.5) * 0.004;
    }

    applyLastKline(coin, Math.max(0.000001, p));
  } else {
    p *= 1 + (Math.random() - 0.5) * 0.004;
    applyLastKline(coin, Math.max(0.000001, p));
  }
}

setInterval(() => {
  for (const c of coins.values()) {
    if (c.mode) driftScriptCoin(c, 2000);
  }
}, 2000);

// 每 15 秒開新 K
setInterval(() => {
  for (const coin of coins.values()) {
    const k = lastKline(coin);
    if (!k || now() - k.time >= KLINE_MS) {
      coin.klines.push({
        time: now(),
        open: coin.price,
        high: coin.price,
        low: coin.price,
        close: coin.price,
        volume: 0
      });
      if (coin.klines.length > MAX_KLINES) coin.klines.shift();
    }
  }
}, 5000);

// ========== 模擬成交 ==========
function pushTrade(t) {
  trades.push(t);
  if (trades.length > 500) trades.shift();
}

function scriptedTrade() {
  const list = [...coins.values()].filter(c => c.mode);
  if (!list.length) return;

  const coin = list[Math.floor(Math.random() * list.length)];
  const side = Math.random() > 0.45 ? "buy" : "sell";
  const amountUsd = 80 + Math.random() * 1200;
  const impact = Math.min(0.08, amountUsd / 50000);

  let next = coin.price;
  next *= side === "buy" ? 1 + impact : 1 - impact;
  next = Math.max(0.000001, next);

  const k = lastKline(coin);
  if (k) {
    k.close = next;
    k.high = Math.max(k.high, next);
    k.low = Math.min(k.low, next);
    k.volume += amountUsd;
  }

  coin.price = next;
  coin.marketCap = next * coin.supply;
  coin.volume24h += amountUsd;

  pushTrade({
    coinId: coin.id,
    user: "bot_" + crypto.randomBytes(3).toString("hex"),
    side,
    usd: amountUsd,
    price: coin.price,
    time: now()
  });
}

setInterval(() => {
  const n = 1 + Math.floor(Math.random() * 2);
  for (let i = 0; i < n; i++) scriptedTrade();
}, 7000);

// ========== 幣列表 / 詳情 ==========
function publicCoin(c) {
  return {
    id: c.id,
    symbol: c.symbol,
    name: c.name,
    price: c.price,
    marketCap: c.marketCap,
    volume24h: c.volume24h,
    supply: c.supply,
    mode: c.mode || null,
    phase: c.phase || null
  };
}

app.get("/api/coins", (req, res) => {
  res.json({ ok: true, coins: [...coins.values()].map(publicCoin) });
});

app.get("/api/coins/:id", (req, res) => {
  const coin = coins.get(req.params.id);
  if (!coin) return res.status(404).json({ ok: false, error: "找不到幣" });
  res.json({
    ok: true,
    coin: publicCoin(coin),
    klines: coin.klines
  });
});

app.post("/api/coin/create", requireLogin, (req, res) => {
  const name = String(req.body?.name || "").trim();
  const symbol = String(req.body?.symbol || "").trim().toUpperCase();
  const initialPrice = Number(req.body?.initialPrice);
  const supply = Number(req.body?.supply);

  if (!name || !symbol) return res.status(400).json({ ok: false, error: "請填幣名和代號" });
  if (!Number.isFinite(initialPrice) || initialPrice <= 0) return res.status(400).json({ ok: false, error: "初始價格不正確" });
  if (!Number.isFinite(supply) || supply <= 0) return res.status(400).json({ ok: false, error: "供應量不正確" });

  const id = "coin_" + crypto.randomBytes(5).toString("hex");
  const coin = {
    id, symbol, name,
    price: initialPrice,
    startPrice: initialPrice,
    supply,
    marketCap: initialPrice * supply,
    volume24h: 0,
    klines: [],
    createdAt: now(),
    creator: req.user.username
  };
  seedKlines(coin);
  coins.set(id, coin);
  res.json({ ok: true, coin: publicCoin(coin) });
});

// ========== 現貨交易 ==========
app.post("/api/trade", requireLogin, (req, res) => {
  const coin = coins.get(req.body?.coinId);
  const side = req.body?.side;
  const usd = Number(req.body?.usd);

  if (!coin) return res.status(404).json({ ok: false, error: "找不到幣" });
  if (side !== "buy" && side !== "sell") return res.status(400).json({ ok: false, error: "方向錯誤" });
  if (!Number.isFinite(usd) || usd <= 0) return res.status(400).json({ ok: false, error: "金額錯誤" });

  const user = req.user;
  let pos = positions.get(user.id + ":" + coin.id);
  if (!pos) {
    pos = { qty: 0, avgPrice: 0 };
    positions.set(user.id + ":" + coin.id, pos);
  }

  const impact = Math.min(0.08, usd / 50000);
  let nextPrice = coin.price;
  nextPrice *= side === "buy" ? 1 + impact : 1 - impact;
  nextPrice = Math.max(0.000001, nextPrice);

  let qty;
  let proceeds = 0;
  let realized = 0;

  if (side === "buy") {
    if (user.balance < usd) return res.status(400).json({ ok: false, error: "餘額不足" });
    qty = usd / coin.price;
    const newQty = pos.qty + qty;
    pos.avgPrice = (pos.avgPrice * pos.qty + usd) / newQty;
    pos.qty = newQty;
    user.balance -= usd;
  } else {
    qty = usd / coin.price;
    if (pos.qty < qty) qty = pos.qty;
    proceeds = qty * coin.price;
    realized = (coin.price - pos.avgPrice) * qty;
    pos.qty -= qty;
    if (pos.qty <= 0.0000001) {
      pos.qty = 0;
      pos.avgPrice = 0;
    }
    user.balance += proceeds;
  }

  coin.price = nextPrice;
  coin.marketCap = nextPrice * coin.supply;
  coin.volume24h += usd;

  const k = lastKline(coin);
  if (k) {
    k.close = nextPrice;
    k.high = Math.max(k.high, nextPrice);
    k.low = Math.min(k.low, nextPrice);
    k.volume += usd;
  }

  pushTrade({
    coinId: coin.id,
    user: user.username,
    side,
    usd,
    qty,
    price: nextPrice,
    time: now()
  });

  res.json({
    ok: true,
    user: publicUser(user),
    position: pos,
    coin: publicCoin(coin),
    realized
  });
});

app.get("/api/positions", requireLogin, (req, res) => {
  const list = [];
  for (const [key, pos] of positions) {
    if (!key.startsWith(req.user.id + ":")) continue;
    const coinId = key.split(":")[1];
    const coin = coins.get(coinId);
    if (!coin || pos.qty <= 0) continue;
    const value = pos.qty * coin.price;
    const pnl = (coin.price - pos.avgPrice) * pos.qty;
    list.push({
      coinId,
      symbol: coin.symbol,
      name: coin.name,
      qty: pos.qty,
      avgPrice: pos.avgPrice,
      price: coin.price,
      value,
      pnl,
      pnlPct: pos.avgPrice > 0 ? (coin.price / pos.avgPrice - 1) * 100 : 0
    });
  }
  res.json({ ok: true, positions: list });
});

// ========== Hopium 猜漲跌 ==========
app.post("/api/hopium/bet", requireLogin, (req, res) => {
  const direction = req.body?.direction;
  const usd = Number(req.body?.usd);
  if (direction !== "up" && direction !== "down") return res.status(400).json({ ok: false, error: "方向錯誤" });
  if (!Number.isFinite(usd) || usd <= 0) return res.status(400).json({ ok: false, error: "金額錯誤" });
  if (req.user.balance < usd) return res.status(400).json({ ok: false, error: "餘額不足" });

  req.user.balance -= usd;
  const win = Math.random() < 0.22;
  let payout = 0;
  if (win) {
    payout = usd * 4;
    req.user.balance += payout;
  }

  const bet = {
    user: req.user.username,
    direction,
    usd,
    win,
    payout,
    time: now()
  };
  bets.push(bet);

  res.json({
    ok: true,
    win,
    payout,
    user: publicUser(req.user)
  });
});

// ========== 聊天 ==========
const BOT_NAMES = ["阿豪", "市場觀察員", "散戶小王", "老韭菜", "九日粉", "低位接盤", "熱血交易員", "匿名玩家", "貓咪交易", "止損專家"];
const BOT_TEXTS = ["這隻最近量有起來", "我剛進場，別砸我", "看這根 K，有機會拉", "先觀察，不急", "剛買了一點，模擬盤而已", "這走勢有點刺激", "別 FOMO，記得止損", "我覺得還會再震一下"];

function seedComments(coin) {
  const list = [];
  for (let i = 0; i < 12; i++) {
    list.push({
      user: BOT_NAMES[Math.floor(Math.random() * BOT_NAMES.length)],
      text: BOT_TEXTS[Math.floor(Math.random() * BOT_TEXTS.length)],
      time: now() - Math.floor(Math.random() * 3 * 24 * 3600 * 1000),
      likes: Math.floor(Math.random() * 80)
    });
  }
  comments.set(coin.id, list);
}

for (const coin of coins.values()) seedComments(coin);

app.get("/api/coins/:id/comments", (req, res) => {
  const list = comments.get(req.params.id) || [];
  res.json({ ok: true, comments: list.slice(-50).reverse() });
});

app.post("/api/coins/:id/comment", requireLogin, (req, res) => {
  const coin = coins.get(req.params.id);
  if (!coin) return res.status(404).json({ ok: false, error: "找不到幣" });
  const text = String(req.body?.text || "").trim().slice(0, 500);
  if (!text) return res.status(400).json({ ok: false, error: "留言不能空白" });

  if (!comments.has(coin.id)) comments.set(coin.id, []);
  const item = { user: req.user.username, text, time: now(), likes: 0 };
  comments.get(coin.id).push(item);
  res.json({ ok: true, comment: item });
});

setInterval(() => {
  const hot = [...coins.values()].filter(c => ["HOODC", "BLOB", "FNTOKEN"].includes(c.symbol));
  if (!hot.length) return;
  const coin = hot[Math.floor(Math.random() * hot.length)];
  if (!comments.has(coin.id)) comments.set(coin.id, []);
  comments.get(coin.id).push({
    user: BOT_NAMES[Math.floor(Math.random() * BOT_NAMES.length)],
    text: BOT_TEXTS[Math.floor(Math.random() * BOT_TEXTS.length)],
    time: now(),
    likes: Math.floor(Math.random() * 30)
  });
}, 12000);

// ========== 池 / 頂級持倉 ==========
function poolInfo(coin) {
  const tokenInPool = 13480;
  const baseInPool = coin.price * tokenInPool;
  return {
    tokenInPool,
    baseInPool,
    totalLiquidity: baseInPool * 2,
    currentPrice: coin.price
  };
}

function topHolders(coin) {
  return [
    { name: "PDH", handle: "@pdh", qty: coin.supply * 0.9999, value: coin.price * coin.supply * 0.9999 },
    { name: "散戶大戶", handle: "@whale01", qty: 2396, value: coin.price * 2396 },
    { name: "Luan", handle: "@luan", qty: 1763, value: coin.price * 1763 }
  ];
}

app.get("/api/coins/:id/pool", (req, res) => {
  const coin = coins.get(req.params.id);
  if (!coin) return res.status(404).json({ ok: false, error: "找不到幣" });
  res.json({ ok: true, pool: poolInfo(coin), holders: topHolders(coin) });
});

// ========== 排行榜 ==========
app.get("/api/leaderboard", (req, res) => {
  const list = [...users.values()].map(u => {
    let value = u.balance;
    for (const [key, pos] of positions) {
      if (!key.startsWith(u.id + ":")) continue;
      const coinId = key.split(":")[1];
      const coin = coins.get(coinId);
      if (coin) value += pos.qty * coin.price;
    }
    return { username: u.username, value, isAdmin: !!u.isAdmin };
  }).sort((a, b) => b.value - a.value).slice(0, 20);

  res.json({ ok: true, leaderboard: list });
});

app.get("/api/coins/:id/trades", (req, res) => {
  const list = trades.filter(t => t.coinId === req.params.id).slice(-30).reverse();
  res.json({ ok: true, trades: list });
});

app.listen(PORT, () => {
  console.log("RUGVERSE-V2 listening on", PORT);
});
