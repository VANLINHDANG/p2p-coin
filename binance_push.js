// Lấy giá Binance và Bybit P2P USDT/VND rồi gửi lên Worker Cloudflare (POST /api/push).
// Chạy bởi GitHub Actions. Cần 2 secret trong repo: WORKER_URL, ALERT_KEY.
const WORKER = (process.env.WORKER_URL || '').replace(/\/+$/, '');
const KEY = process.env.ALERT_KEY || '';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124 Safari/537.36';

// ---- Binance: BUY = bạn mua USDT, SELL = bạn bán USDT
const num = v => (v === undefined || v === null || v === '' || !isFinite(Number(v))) ? undefined : Number(v);
async function binanceSide(tradeType, rows, asset = 'USDT') {
  const body = {
    fiat: 'VND', page: 1, rows, tradeType, asset,
    countries: [], proMerchantAds: false, shieldMerchantAds: false,
    publisherType: null, payTypes: [], classifies: ['mass', 'profession'],
  };
  const r = await fetch('https://p2p.binance.com/bapi/c2c/v2/friendly/c2c/adv/search', {
    method: 'POST',
    headers: {
      'content-type': 'application/json', 'user-agent': UA, 'accept': 'application/json',
      'origin': 'https://p2p.binance.com', 'referer': `https://p2p.binance.com/vi/trade/all-payments/${asset}?fiat=VND`,
    },
    body: JSON.stringify(body),
  });
  if (!r.ok) throw new Error(`Binance ${asset} ${tradeType}: HTTP ${r.status}`);
  const j = await r.json();
  return (j.data || []).map(a => ({
    p: Number(a.adv.price), a: Number(a.adv.surplusAmount),
    lo: Number(a.adv.minSingleTransAmount), hi: Number(a.adv.maxSingleTransAmount),
    n: a.advertiser.nickName,
    m: (a.adv.tradeMethods || []).map(t => t.tradeMethodName || t.identifier).filter(Boolean).slice(0, 3),
    // Độ uy tín người bán: số đơn 30 ngày, tỷ lệ hoàn thành (0-1), có phải thương nhân đã xác minh không
    o: num(a.advertiser.monthOrderCount), r: num(a.advertiser.monthFinishRate),
    v: a.advertiser.userType ? (a.advertiser.userType === 'merchant' || !!a.advertiser.proMerchant) : undefined,
  }));
}
async function binance(asset = 'USDT') {
  const side = async t => { try { return await binanceSide(t, 20, asset); } catch (e) { return await binanceSide(t, 10, asset); } };
  return { buy: await side('BUY'), sell: await side('SELL') };
}

// ---- Bybit: side "1" = bạn mua USDT, "0" = bạn bán USDT
async function bybitSide(side, size, token = 'USDT') {
  const body = { userId: '', tokenId: token, currencyId: 'VND', payment: [], side, size: String(size), page: '1', amount: '', authMaker: false, canTrade: false };
  const r = await fetch('https://api2.bybit.com/fiat/otc/item/online', {
    method: 'POST',
    headers: {
      'content-type': 'application/json;charset=UTF-8', 'user-agent': UA, 'accept': 'application/json',
      'origin': 'https://www.bybit.com', 'referer': 'https://www.bybit.com/', 'lang': 'vi-VN',
    },
    body: JSON.stringify(body),
  });
  if (!r.ok) throw new Error(`Bybit ${token} side=${side}: HTTP ${r.status}`);
  const j = await r.json();
  return ((j.result && j.result.items) || []).map(a => ({
    p: Number(a.price), a: Number(a.lastQuantity),
    lo: Number(a.minAmount), hi: Number(a.maxAmount), n: a.nickName, m: [],
    o: num(a.recentOrderNum), r: num(a.recentExecuteRate),   // Bybit: số đơn gần đây, tỷ lệ hoàn thành (%)
  }));
}
async function bybit(token = 'USDT') {
  const side = async s => { try { return await bybitSide(s, 20, token); } catch (e) { return await bybitSide(s, 10, token); } };
  return { buy: await side('1'), sell: await side('0') };
}

// ---- Các coin khác (USDC, BTC, ETH, BNB): lấy lần lượt từng đồng, cách nhau một chút để không dồn request.
// Mặc định cứ 2 phút lấy một lần (COIN_EVERY, tính theo số lần lặp 1 phút). COINS_OFF=1 để tắt.
const COINS_BN = (process.env.COINS_BN || 'USDC,BTC,ETH,BNB').split(',').map(x => x.trim()).filter(Boolean);
const COINS_BY = (process.env.COINS_BY || 'USDC,BTC,ETH').split(',').map(x => x.trim()).filter(Boolean);
const COIN_EVERY = Number(process.env.COIN_EVERY || 2);
const nap = ms => new Promise(r => setTimeout(r, ms));
async function motLanCoins() {
  const coins = {};
  const all = [...new Set([...COINS_BN, ...COINS_BY])];
  for (const c of all) {
    const o = {};
    if (COINS_BN.includes(c)) {
      try { o.bn = await binance(c); } catch (e) { console.error(`Binance ${c} LỖI: ${e.message}`); }
      await nap(400);
    }
    if (COINS_BY.includes(c)) {
      try { o.by = await bybit(c); } catch (e) { console.error(`Bybit ${c} LỖI: ${e.message}`); }
      await nap(400);
    }
    const cnt = x => x ? `${x.buy.length}/${x.sell.length} QC` : 'lỗi';
    console.log(`${c}: Binance ${COINS_BN.includes(c) ? cnt(o.bn) : '-'} · Bybit ${COINS_BY.includes(c) ? cnt(o.by) : '-'}`);
    if ((o.bn && (o.bn.buy.length || o.bn.sell.length)) || (o.by && (o.by.buy.length || o.by.sell.length))) coins[c] = o;
  }
  if (!Object.keys(coins).length) { console.log('Coin khác: chưa có dữ liệu'); return; }
  const r = await fetch(WORKER + '/api/push', {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-key': KEY }, body: JSON.stringify({ coins }),
  });
  console.log('Worker (coin) trả về:', r.status, (await r.text()).slice(0, 160));
}

async function motLan() {
  const [bn, by] = await Promise.allSettled([binance(), bybit()]);
  const payload = {};
  for (const [k, r, name] of [['bn', bn, 'Binance'], ['by', by, 'Bybit']]) {
    if (r.status === 'fulfilled') {
      payload[k] = r.value;
      console.log(`${name}: mua ${r.value.buy[0] && r.value.buy[0].p}, bán ${r.value.sell[0] && r.value.sell[0].p} (${r.value.buy.length}/${r.value.sell.length} QC)`);
    } else console.error(`${name} LỖI: ${r.reason && r.reason.message}`);
  }
  if (!Object.keys(payload).length) throw new Error('Không lấy được sàn nào');
  const r = await fetch(WORKER + '/api/push', {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-key': KEY }, body: JSON.stringify(payload),
  });
  const t = await r.text();
  console.log('Worker trả về:', r.status, t.slice(0, 160));
  if (!r.ok) throw new Error('Worker HTTP ' + r.status);
}

// Mỗi lần chạy của GitHub kéo dài RUN_SEC giây, cứ 60 giây lấy và gửi giá một lần (lịch chạy 5 phút một lần nên gần như liên tục).
const RUN_SEC = Number(process.env.RUN_SEC || 240);
const sleep = ms => new Promise(r => setTimeout(r, ms));
(async () => {
  if (!WORKER || !KEY) { console.error('Thiếu secret WORKER_URL hoặc ALERT_KEY'); process.exit(1); }
  const t0 = Date.now();
  let ok = 0, fail = 0;
  for (let i = 0; ; i++) {
    console.log(`--- lần ${i + 1} (${new Date().toISOString()})`);
    try { await motLan(); ok++; } catch (e) { fail++; console.error('LỖI:', e.message); }
    if (process.env.COINS_OFF !== '1' && i % COIN_EVERY === 0) { try { await motLanCoins(); } catch (e) { console.error('Coin khác LỖI:', e.message); } }
    const next = t0 + (i + 1) * 60000;
    if (next - t0 > RUN_SEC * 1000) break;
    await sleep(Math.max(0, next - Date.now()));
  }
  console.log(`Xong: ${ok} lần thành công, ${fail} lần lỗi`);
  if (!ok) process.exit(1);
})();
