// 校园零食铺 · Cloudflare Worker + D1
// 全栈后端：注册登录、店铺、套餐抢购、订单、邀请码门禁，数据持久化在 D1（永久免费额度内）

const enc = new TextEncoder();

function hex(buf) {
  return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
}
function randomHex(n) {
  return hex(crypto.getRandomValues(new Uint8Array(n)));
}
function b64url(str) {
  const bytes = enc.encode(str);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function unb64url(s) {
  s = s.replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  const bin = atob(s);
  const bytes = Uint8Array.from(bin, c => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}
async function hmac(secret, msg) {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', key, enc.encode(msg)));
}
async function phash(password) {
  const salt = randomHex(8);
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: enc.encode(salt), iterations: 12000, hash: 'SHA-256' }, key, 256);
  return salt + '$' + hex(bits);
}
async function verifyPass(password, stored) {
  try {
    const [salt, h] = stored.split('$');
    const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
    const bits = await crypto.subtle.deriveBits(
      { name: 'PBKDF2', salt: enc.encode(salt), iterations: 12000, hash: 'SHA-256' }, key, 256);
    return hex(bits) === h;
  } catch { return false; }
}

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...headers }
  });
}
function jload(s, def) {
  try { return JSON.parse(s); } catch { return def; }
}
function uid(prefix = '') { return prefix + randomHex(6); }

function parseCookies(header) {
  const out = {};
  for (const part of (header || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
function cookie(name, value, maxAge) {
  return `${name}=${encodeURIComponent(value)}; Max-Age=${maxAge}; Path=/; HttpOnly; SameSite=Lax; Secure`;
}

export async function onRequest({ request, env, ctx }) {
    const url = new URL(request.url);
    const path = url.pathname;
    try {
      if (path.startsWith('/api/')) {
        // 邀请码门禁：verify / status / device login / _debug 之外都要先验证
        if (path !== '/api/invite/verify' && path !== '/api/invite/status' && path !== '/api/device/login' && path !== '/api/_debug') {
          if (!(await hasInvite(request, env))) {
            return json({ ok: false, err: '需要邀请码才能访问', needInvite: true }, 403);
          }
        }
        return await handleApi(request, env, path);
      }
      // 静态资源（Workers Static Assets）
      if (env.ASSETS) return await env.ASSETS.fetch(request);
      return json({ err: 'not found' }, 404);
    } catch (e) {
      return json({ ok: false, err: '服务端错误: ' + (e && e.message ? e.message : String(e)) }, 500);
    }
}

// ---------- 邀请码 ----------
async function hasInvite(request, env) {
  const tok = parseCookies(request.headers.get('Cookie'))['snack_invite'] || '';
  try {
    const raw = unb64url(tok);
    const [salt, ts, sig] = raw.split('|');
    if (salt !== 'invite-gate-v1' || Number(ts) < Date.now() / 1000 - 30 * 86400) return false;
    const expect = await hmac(env.SECRET_KEY, salt + '|' + ts);
    return sig === expect;
  } catch { return false; }
}
async function makeInviteToken(env) {
  const ts = String(Math.floor(Date.now() / 1000));
  const raw = 'invite-gate-v1|' + ts;
  return b64url(raw + '|' + await hmac(env.SECRET_KEY, raw));
}

// ---------- 登录 token ----------
async function makeToken(env, userId) {
  const raw = userId + '|' + Math.floor(Date.now() / 1000);
  return b64url(raw + '|' + await hmac(env.SECRET_KEY, raw));
}
async function parseToken(env, token) {
  try {
    const [userId, ts, sig] = unb64url(token).split('|');
    if (!userId || !ts || !sig) return null;
    const expect = await hmac(env.SECRET_KEY, userId + '|' + ts);
    return sig === expect ? userId : null;
  } catch { return null; }
}

async function currentUser(request, env) {
  let tok = request.headers.get('X-Snack-Token') || '';
  const auth = request.headers.get('Authorization') || '';
  if (!tok && auth.startsWith('Bearer ') && !auth.startsWith('Bearer sit_')) tok = auth.slice(7).trim();
  if (!tok) tok = parseCookies(request.headers.get('Cookie'))['snack_token'] || '';
  if (!tok) return null;
  const userId = await parseToken(env, tok);
  if (!userId) return null;
  return await dbFirst(env, 'SELECT * FROM users WHERE id=?', [userId]);
}

// ---------- D1 小工具 ----------
async function dbFirst(env, sql, params = []) {
  const r = await env.DB.prepare(sql).bind(...params).first();
  return r || null;
}
async function dbAll(env, sql, params = []) {
  const r = await env.DB.prepare(sql).bind(...params).all();
  return r.results || [];
}
async function dbRun(env, sql, params = []) {
  return await env.DB.prepare(sql).bind(...params).run();
}

function userOut(u) {
  return { id: u.id, username: u.username, nickname: u.nickname, isAdmin: !!u.is_admin };
}
function shopOut(r) {
  const d = jload(r.data, {}); d.id = r.id; d.ownerId = r.owner_id; return d;
}
function bundleOut(r) {
  const d = jload(r.data, {}); d.id = r.id; return d;
}
function orderOut(r) {
  const d = jload(r.data, {}); d.id = r.id; d.buyerId = r.buyer_id; return d;
}
function messageOut(r) {
  return { id: r.id, shopId: r.shop_id, userId: r.user_id, nickname: r.nickname,
    text: r.text, created: r.created };
}
function postOut(r) {
  return { id: r.id, userId: r.user_id, nickname: r.nickname, text: r.text,
    likes: jload(r.likes, []), created: r.created };
}
function commentOut(r) {
  return { id: r.id, targetType: r.target_type, targetId: r.target_id,
    userId: r.user_id, nickname: r.nickname, rating: r.rating, text: r.text, created: r.created };
}
function notifOut(r) {
  return { id: r.id, type: r.type, title: r.title, text: r.text,
    isRead: !!r.is_read, created: r.created };
}
async function notify(env, userId, title, text, type = 'system') {
  if (!userId) return;
  await dbRun(env, 'INSERT INTO notifications(id,user_id,type,title,text,is_read,created) VALUES(?,?,?,?,?,0,?)',
    [uid('n_'), userId, type, title, text, Date.now() / 1000]);
}
async function requireUser(request, env) {
  const u = await currentUser(request, env);
  if (!u) return { err: json({ ok: false, err: '请先登录' }, 401) };
  return { user: u };
}

// ---------- 路由 ----------
async function handleApi(request, env, path) {
  const method = request.method;
  let b = {};
  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
    try { b = await request.json(); } catch { b = {}; }
  }

  // 邀请码状态
  if (path === '/api/invite/status' && method === 'GET') {
    return json({ ok: true, invited: await hasInvite(request, env) });
  }
  if (path === '/api/invite/verify' && method === 'POST') {
    const code = String(b.code || '').trim().toUpperCase();
    const codes = String(env.INVITE_CODES || '').split(',').map(s => s.trim().toUpperCase()).filter(Boolean);
    if (!code || !codes.includes(code)) return json({ ok: false, err: '邀请码不正确' });
    return json({ ok: true }, 200, { 'Set-Cookie': cookie('snack_invite', await makeInviteToken(env), 30 * 86400) });
  }
  if (path === '/api/_debug') {
    return json({ headers: Object.fromEntries(request.headers), cookies: parseCookies(request.headers.get('Cookie')) });
  }

  // 设备免登：用设备密钥换取登录态（绑定过的 Mac 无需邀请码/密码）
  if (path === '/api/device/login' && method === 'POST') {
    const key = String(b.key || '').trim();
    if (!key) return json({ ok: false, err: '缺少设备密钥' });
    const dev = await dbFirst(env, 'SELECT * FROM devices WHERE token=?', [key]);
    if (!dev) return json({ ok: false, err: '设备未绑定或已解绑' });
    const u = await dbFirst(env, 'SELECT * FROM users WHERE id=?', [dev.user_id]);
    if (!u) return json({ ok: false, err: '绑定账号不存在' });
    await dbRun(env, 'UPDATE devices SET last_seen=? WHERE token=?', [Date.now() / 1000, key]);
    const tok = await makeToken(env, u.id);
    return json({ ok: true, token: tok, user: userOut(u) }, 200,
      { 'Set-Cookie': cookie('snack_invite', await makeInviteToken(env), 30 * 86400) });
  }

  // 注册
  if (path === '/api/register' && method === 'POST') {
    const username = String(b.username || '').trim().toLowerCase();
    const password = String(b.password || '');
    const nickname = String(b.nickname || '').trim() || username;
    if (username.length < 2 || username.length > 20) return json({ ok: false, err: '账号需 2-20 个字符' });
    if (password.length < 4) return json({ ok: false, err: '密码至少 4 位' });
    if (await dbFirst(env, 'SELECT id FROM users WHERE username=?', [username])) return json({ ok: false, err: '这个账号已被注册' });
    const isAdmin = b.adminKey && String(b.adminKey) === '8888' ? 1 : 0;
    const userId = uid('u_');
    await dbRun(env, `INSERT INTO users(id,username,pass_hash,nickname,is_admin,member_of,cart,created)
      VALUES(?,?,?,?,?,?,?,?)`, [userId, username, await phash(password), nickname, isAdmin, '{}', '{}', Date.now()/1000]);
    const tok = await makeToken(env, userId);
    return json({ ok: true, token: tok, user: { id: userId, username, nickname, isAdmin: !!isAdmin } },
      200, { 'Set-Cookie': cookie('snack_token', tok, 30 * 86400) });
  }
  // 登录
  if (path === '/api/login' && method === 'POST') {
    const username = String(b.username || '').trim().toLowerCase();
    const password = String(b.password || '');
    const row = await dbFirst(env, 'SELECT * FROM users WHERE username=?', [username]);
    if (!row || !(await verifyPass(password, row.pass_hash))) return json({ ok: false, err: '账号或密码不对' });
    const tok = await makeToken(env, row.id);
    return json({ ok: true, token: tok, user: userOut(row) }, 200,
      { 'Set-Cookie': cookie('snack_token', tok, 30 * 86400) });
  }

  const auth = await requireUser(request, env);
  if (auth.err) return auth.err;
  const u = auth.user;

  if (path === '/api/logout' && method === 'POST') return json({ ok: true });
  if (path === '/api/me' && method === 'GET') return json({ ok: true, user: userOut(u) });

  if (path === '/api/bootstrap' && method === 'GET') {
    const shops = (await dbAll(env, 'SELECT * FROM shops')).map(shopOut);
    const bundles = (await dbAll(env, 'SELECT * FROM bundles')).map(bundleOut);
    const orders = (await dbAll(env, 'SELECT * FROM orders')).map(orderOut);
    // 附加每家店已上传的收款码类型（不含图片数据，响应体积可控）
    const qrRows = await dbAll(env, 'SELECT shop_id, type FROM shop_qrcodes');
    const qrMap = {};
    for (const r of qrRows) { (qrMap[r.shop_id] = qrMap[r.shop_id] || []).push(r.type); }
    for (const s of shops) s.qrTypes = qrMap[s.id] || [];
    return json({ ok: true, user: userOut(u), shops, bundles, orders,
      members: jload(u.member_of, {}), cart: jload(u.cart, {}),
      coupons: jload(u.coupons, {}), serverTime: Date.now()/1000 });
  }

  // 优惠券：¥1 券（仅限高辣条主店 s_c37b424a84d8，满 10 元可用，每人限领 1 张）
  if (path === '/api/coupons/claim' && method === 'POST') {
    const SPAN = 's_c37b424a84d8';
    const cp = jload(u.coupons, {});
    if (cp[SPAN] && cp[SPAN].claimed && !cp[SPAN].used) return json({ ok: true, already: true, coupon: cp[SPAN] });
    cp[SPAN] = { claimed: true, used: false, at: Date.now()/1000 };
    await dbRun(env, 'UPDATE users SET coupons=? WHERE id=?', [JSON.stringify(cp), u.id]);
    return json({ ok: true, coupon: cp[SPAN] });
  }

  // 店铺
  if (path === '/api/shops' && method === 'POST') {
    const name = String(b.name || '').trim(), loc = String(b.location || '').trim();
    const products = b.products || [];
    if (!name || !loc || !Array.isArray(products) || !products.length)
      return json({ ok: false, err: '请填店名、位置并至少上架 1 个商品' });
    const clean = [];
    for (const p of products) {
      const price = parseFloat(p.price);
      const pname = String(p.name || '').trim();
      if (pname && !isNaN(price) && price >= 0)
        clean.push({ id: uid('p_'), name: pname, price, emoji: String(b.emoji || '🌶️'), stock: null });
    }
    if (!clean.length) return json({ ok: false, err: '商品信息不完整' });
    const sid = uid('s_');
    const data = { name, owner: String(b.owner || u.nickname), location: loc,
      contact: String(b.contact || ''), emoji: String(b.emoji || '🌶️'), products: clean,
      member: { on: false, discount: 0.9 } };
    await dbRun(env, 'INSERT INTO shops(id,owner_id,data,created) VALUES(?,?,?,?)',
      [sid, u.id, JSON.stringify(data), Date.now()/1000]);
    return json({ ok: true, id: sid });
  }

  let m = path.match(/^\/api\/shops\/([^/]+)$/);
  if (m) {
    const sid = m[1];
    const row = await dbFirst(env, 'SELECT * FROM shops WHERE id=?', [sid]);
    if (!row) return json({ ok: false, err: '店铺不存在' }, 404);
    if (row.owner_id !== u.id && !u.is_admin) return json({ ok: false, err: '只能修改自己的店铺' }, 403);
    if (method === 'PUT') {
      const data = jload(row.data, {});
      for (const k of ['name','owner','location','contact','emoji','products','member','schoolOnly']) if (k in b) data[k] = b[k];
      await dbRun(env, 'UPDATE shops SET data=? WHERE id=?', [JSON.stringify(data), sid]);
      return json({ ok: true });
    }
    if (method === 'DELETE') {
      await dbRun(env, 'DELETE FROM shops WHERE id=?', [sid]);
      await dbRun(env, 'DELETE FROM bundles WHERE shop_id=?', [sid]);
      await dbRun(env, 'DELETE FROM shop_qrcodes WHERE shop_id=?', [sid]);
      return json({ ok: true });
    }
  }

  // ===== 店铺收款码 =====
  // 上传（店主/管理员）：type=wx|ali，data=base64 dataURL
  if (path === '/api/qr' && method === 'POST') {
    const sid = String(b.shopId || ''), type = String(b.type || ''), data = String(b.data || '');
    if (!['wx', 'ali'].includes(type)) return json({ ok: false, err: '收款码类型不对' });
    if (!data.startsWith('data:image/')) return json({ ok: false, err: '请上传图片' });
    if (data.length > 1.5 * 1024 * 1024) return json({ ok: false, err: '图片太大，请压缩后再传（上限约 1MB）' });
    const row = await dbFirst(env, 'SELECT * FROM shops WHERE id=?', [sid]);
    if (!row) return json({ ok: false, err: '店铺不存在' }, 404);
    if (row.owner_id !== u.id && !u.is_admin) return json({ ok: false, err: '只能上传自己店铺的收款码' }, 403);
    await dbRun(env, `INSERT INTO shop_qrcodes(shop_id,type,data,created) VALUES(?,?,?,?)
      ON CONFLICT(shop_id,type) DO UPDATE SET data=excluded.data, created=excluded.created`,
      [sid, type, data, Date.now() / 1000]);
    return json({ ok: true });
  }
  // 读取某店某类收款码（登录用户结账时用）
  m = path.match(/^\/api\/qr\/([^/]+)\/(wx|ali)$/);
  if (m && method === 'GET') {
    const row = await dbFirst(env, 'SELECT data FROM shop_qrcodes WHERE shop_id=? AND type=?', [m[1], m[2]]);
    if (!row) return json({ ok: false, err: '这家店还没上传收款码' }, 404);
    // 直接返回图片二进制，供 <img src> 使用；?json=1 时返回 JSON（兼容旧调用）
    const raw = String(row.data || '');
    if (new URL(request.url).searchParams.get('json') === '1') return json({ ok: true, data: raw });
    const mm = raw.match(/^data:(image\/[a-zA-Z0-9+.-]+);base64,(.*)$/s);
    if (!mm) return json({ ok: false, err: '收款码格式异常' }, 500);
    const bin = atob(mm[2]);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new Response(bytes, { status: 200, headers: {
      'Content-Type': mm[1], 'Cache-Control': 'public, max-age=3600'
    } });
  }
  // 删除收款码（店主/管理员）
  m = path.match(/^\/api\/qr\/([^/]+)\/(wx|ali)$/);
  if (m && method === 'DELETE') {
    const row = await dbFirst(env, 'SELECT * FROM shops WHERE id=?', [m[1]]);
    if (!row) return json({ ok: false, err: '店铺不存在' }, 404);
    if (row.owner_id !== u.id && !u.is_admin) return json({ ok: false, err: '只能删除自己店铺的收款码' }, 403);
    await dbRun(env, 'DELETE FROM shop_qrcodes WHERE shop_id=? AND type=?', [m[1], m[2]]);
    return json({ ok: true });
  }

  // 商品库存（乐观锁，保证原子性）
  m = path.match(/^\/api\/shops\/([^/]+)\/products\/([^/]+)\/stock$/);
  if (m && method === 'POST') {
    const [sid, pid] = [m[1], m[2]];
    const delta = parseInt(b.delta || 0, 10);
    const row = await dbFirst(env, 'SELECT * FROM shops WHERE id=?', [sid]);
    if (!row) return json({ ok: false, err: '商品不存在' }, 404);
    const data = jload(row.data, {});
    const idx = (data.products || []).findIndex(p => p.id === pid);
    if (idx < 0) return json({ ok: false, err: '商品不存在' }, 404);
    const prod = data.products[idx];
    let stock = 0;
    if (prod.stock !== null && prod.stock !== undefined) {
      stock = Number(prod.stock) + delta;
      if (stock < 0) return json({ ok: false, err: '已抢光，手慢无！' });
      data.products[idx].stock = stock;
    }
    const res = await dbRun(env, 'UPDATE shops SET data=? WHERE id=? AND data=?',
      [JSON.stringify(data), sid, row.data]);
    if (res.changes === 0) return json({ ok: false, err: '操作冲突，请重试' });
    return json({ ok: true, stock });
  }

  // 套餐
  if (path === '/api/bundles' && method === 'POST') {
    const sid = String(b.shopId || '');
    const shop = await dbFirst(env, 'SELECT * FROM shops WHERE id=?', [sid]);
    if (!shop) return json({ ok: false, err: '店铺不存在' }, 404);
    if (shop.owner_id !== u.id && !u.is_admin) return json({ ok: false, err: '只能在自己店里创建套餐' }, 403);
    const name = String(b.name || '').trim();
    const price = parseFloat(b.price), total = parseInt(b.total), mins = parseInt(b.mins || 30);
    const items = b.items || [];
    if (!name || !Array.isArray(items) || !items.length || isNaN(price) || !total || total < 1)
      return json({ ok: false, err: '套餐信息不完整' });
    const data = { name, shopId: sid, emoji: String(b.emoji || '🔥'), items, desc: String(b.desc || ''),
      price, stock: total, total, mins, endAt: Date.now() + mins * 60000 };
    const bid = uid('b_');
    await dbRun(env, 'INSERT INTO bundles(id,shop_id,data,created) VALUES(?,?,?,?)',
      [bid, sid, JSON.stringify(data), Date.now()/1000]);
    return json({ ok: true, id: bid });
  }

  m = path.match(/^\/api\/bundles\/([^/]+)$/);
  if (m) {
    const bid = m[1];
    const row = await dbFirst(env, 'SELECT * FROM bundles WHERE id=?', [bid]);
    if (!row) return json({ ok: method === 'DELETE' }, method === 'DELETE' ? 200 : 404);
    const shop = await dbFirst(env, 'SELECT * FROM shops WHERE id=?', [row.shop_id]);
    if (!shop || (shop.owner_id !== u.id && !u.is_admin)) return json({ ok: false, err: '无权操作' }, 403);
    if (method === 'PUT') {
      const data = jload(row.data, {});
      if (b.reset) {
        data.stock = data.total || 0;
        data.endAt = Date.now() + (data.mins || 30) * 60000;
      } else {
        for (const k of ['name','price','stock','total','mins','endAt','emoji','desc','items']) if (k in b) data[k] = b[k];
      }
      await dbRun(env, 'UPDATE bundles SET data=? WHERE id=?', [JSON.stringify(data), bid]);
      return json({ ok: true });
    }
    if (method === 'DELETE') {
      await dbRun(env, 'DELETE FROM bundles WHERE id=?', [bid]);
      return json({ ok: true });
    }
  }

  // 抢购（单条 SQL 原子扣减，防超卖）
  m = path.match(/^\/api\/bundles\/([^/]+)\/grab$/);
  if (m && method === 'POST') {
    const bid = m[1];
    const row = await dbFirst(env, 'SELECT data FROM bundles WHERE id=?', [bid]);
    if (!row) return json({ ok: false, err: '套餐不存在' });
    const d = jload(row.data, {});
    if (Number(d.endAt) <= Date.now()) return json({ ok: false, err: '本场已结束' });
    const stock = Number(d.stock) || 0;
    if (stock <= 0) return json({ ok: false, err: '已抢光，手慢无！' });
    d.stock = stock - 1;
    const res = await dbRun(env,
      `UPDATE bundles SET data=? WHERE id=? AND data=?`, [JSON.stringify(d), bid, row.data]);
    if (res.changes === 0) return json({ ok: false, err: '手慢了，再试一次' });
    return json({ ok: true, stock: d.stock });
  }

  // 购物车
  if (path === '/api/cart' && method === 'POST') {
    const cart = b.cart && typeof b.cart === 'object' && !Array.isArray(b.cart) ? b.cart : {};
    await dbRun(env, 'UPDATE users SET cart=? WHERE id=?', [JSON.stringify(cart), u.id]);
    return json({ ok: true });
  }
  if (path === '/api/cart/clear' && method === 'POST') {
    await dbRun(env, "UPDATE users SET cart='{}' WHERE id=?", [u.id]);
    return json({ ok: true });
  }

  // 会员
  m = path.match(/^\/api\/members\/([^/]+)$/);
  if (m && method === 'POST') {
    const members = jload(u.member_of, {}); members[m[1]] = true;
    await dbRun(env, 'UPDATE users SET member_of=? WHERE id=?', [JSON.stringify(members), u.id]);
    return json({ ok: true });
  }

  // 订单
  if (path === '/api/orders' && method === 'POST') {
    const SPAN = 's_c37b424a84d8';
    const cp = jload(u.coupons, {});
    let couponUsed = false;
    const shopIds0 = Array.isArray(b.shopIds) ? b.shopIds : [];
    // 高辣条单笔订单满 10 元且持有未使用的券 → 自动核销减 1 元
    // 满减门槛按原价 rawTotal 判定（前端传的是抵扣后金额）
    const gate = parseFloat(b.rawTotal) || parseFloat(b.total) || 0;
    if (shopIds0.length === 1 && shopIds0[0] === SPAN && cp[SPAN] && cp[SPAN].claimed && !cp[SPAN].used
        && gate >= 10) {
      couponUsed = true;
      cp[SPAN].used = true; cp[SPAN].usedAt = Date.now()/1000;
      await dbRun(env, 'UPDATE users SET coupons=? WHERE id=?', [JSON.stringify(cp), u.id]);
    }
    const data = { items: String(b.items || ''), total: parseFloat(b.total) || 0,
      shopIds: shopIds0,
      time: b.time || new Date().toLocaleString('zh-CN', { hour12: false }).replace(/\//g, '/'),
      type: String(b.type || 'paid'),
      couponUsed };
    const oid = uid('o_');
    await dbRun(env, 'INSERT INTO orders(id,buyer_id,data,created) VALUES(?,?,?,?)',
      [oid, u.id, JSON.stringify(data), Date.now()/1000]);
    // 给订单涉及店铺的店主发「新订单」通知
    const shopIds = data.shopIds;
    if (shopIds.length) {
      const ownerRows = await dbAll(env,
        `SELECT DISTINCT owner_id FROM shops WHERE id IN (${shopIds.map(() => '?').join(',')})`, shopIds);
      const payLabel = data.type === 'school' ? '到校付款' : '已付款';
      const brief = String(data.items || '').slice(0, 40);
      for (const r of ownerRows) {
        await notify(env, r.owner_id, '🔔 新订单',
          u.nickname + ' 下单了（' + payLabel + '）：' + brief + '，共 ¥' + data.total, 'order');
      }
    }
    return json({ ok: true, id: oid });
  }

  // 删除单条订单：买家本人 / 订单涉及店铺的店主 / 平台管理员
  if (path.startsWith('/api/orders/') && method === 'DELETE') {
    const oid = path.slice('/api/orders/'.length);
    const row = await dbFirst(env, 'SELECT * FROM orders WHERE id=?', [oid]);
    if (!row) return json({ ok: false, err: '订单不存在' }, 404);
    const d = jload(row.data, {});
    const shopIds = Array.isArray(d.shopIds) ? d.shopIds : [];
    const ownedShops = shopIds.length
      ? (await dbAll(env, `SELECT id FROM shops WHERE id IN (${shopIds.map(() => '?').join(',')}) AND owner_id=?`, [...shopIds, u.id]))
      : [];
    const isBuyer = row.buyer_id === u.id;
    if (!isBuyer && !u.is_admin && !ownedShops.length)
      return json({ ok: false, err: '没有权限删除此订单' }, 403);
    await dbRun(env, 'DELETE FROM orders WHERE id=?', [oid]);
    // 不是买家自己删的（店主/管理员删的），发系统消息
    if (!isBuyer && row.buyer_id) {
      const reason = String(b.reason || '').trim() || '订单已被取消';
      await notify(env, row.buyer_id, '订单被删除',
        '你的订单（' + String(d.items || '').slice(0, 40) + '）已被删除，原因：' + reason, 'order');
      // 同时直接发到订单涉及的店铺聊天群，群里所有人都能看到
      const sysText = '📢 系统通知：订单「' + String(d.items || '').slice(0, 40) + '」已被删除，原因：' + reason;
      for (const sid of shopIds) {
        await dbRun(env, 'INSERT INTO messages(id,shop_id,user_id,nickname,text,created) VALUES(?,?,?,?,?,?)',
          [uid('m_'), sid, 'system', '📢 系统通知', sysText, Date.now() / 1000]);
      }
    }
    return json({ ok: true });
  }

  // ===== 社交：店铺聊天群 =====
  if (path.startsWith('/api/messages/') && method === 'GET') {
    const shopId = path.slice('/api/messages/'.length);
    if (!(await dbFirst(env, 'SELECT id FROM shops WHERE id=?', [shopId])))
      return json({ ok: false, err: '店铺不存在' }, 404);
    const rows = await dbAll(env, 'SELECT * FROM messages WHERE shop_id=? ORDER BY created DESC LIMIT 100', [shopId]);
    return json({ ok: true, messages: rows.reverse().map(messageOut) });
  }
  if (path === '/api/messages' && method === 'POST') {
    const shopId = String(b.shopId || ''), text = String(b.text || '').trim();
    if (!shopId || !text) return json({ ok: false, err: '消息不能为空' });
    if (!(await dbFirst(env, 'SELECT id FROM shops WHERE id=?', [shopId])))
      return json({ ok: false, err: '店铺不存在' }, 404);
    if (text.length > 500) return json({ ok: false, err: '消息太长（最多 500 字）' });
    const mid = uid('m_');
    await dbRun(env, 'INSERT INTO messages(id,shop_id,user_id,nickname,text,created) VALUES(?,?,?,?,?,?)',
      [mid, shopId, u.id, u.nickname, text, Date.now() / 1000]);
    return json({ ok: true, message: { id: mid, shopId, userId: u.id, nickname: u.nickname, text, created: Date.now() / 1000 } });
  }

  // ===== 动态广场 =====
  if (path === '/api/posts' && method === 'GET') {
    const rows = await dbAll(env, 'SELECT * FROM posts ORDER BY created DESC LIMIT 100');
    return json({ ok: true, posts: rows.map(postOut) });
  }
  if (path === '/api/posts' && method === 'POST') {
    const text = String(b.text || '').trim();
    if (!text) return json({ ok: false, err: '动态内容不能为空' });
    if (text.length > 500) return json({ ok: false, err: '动态太长（最多 500 字）' });
    const pid = uid('p_');
    await dbRun(env, 'INSERT INTO posts(id,user_id,nickname,text,likes,created) VALUES(?,?,?,?,?,?)',
      [pid, u.id, u.nickname, text, '[]', Date.now() / 1000]);
    return json({ ok: true, post: { id: pid, userId: u.id, nickname: u.nickname, text, likes: [], created: Date.now() / 1000 } });
  }
  if (path === '/api/posts/like' && method === 'POST') {
    const pid = String(b.id || '');
    const row = await dbFirst(env, 'SELECT * FROM posts WHERE id=?', [pid]);
    if (!row) return json({ ok: false, err: '动态不存在' }, 404);
    const likes = jload(row.likes, []);
    const i = likes.indexOf(u.id);
    if (i >= 0) likes.splice(i, 1); else likes.push(u.id);
    await dbRun(env, 'UPDATE posts SET likes=? WHERE id=?', [JSON.stringify(likes), pid]);
    return json({ ok: true, likes, liked: i < 0 });
  }
  if (path.startsWith('/api/posts/') && method === 'DELETE') {
    const pid = path.slice('/api/posts/'.length);
    const row = await dbFirst(env, 'SELECT * FROM posts WHERE id=?', [pid]);
    if (!row) return json({ ok: false, err: '动态不存在' }, 404);
    if (row.user_id !== u.id && !u.is_admin) return json({ ok: false, err: '只能删除自己的动态' }, 403);
    await dbRun(env, 'DELETE FROM posts WHERE id=?', [pid]);
    return json({ ok: true });
  }

  // ===== 评价 =====
  if (path.startsWith('/api/comments/del/') && method === 'DELETE') {
    const cid = path.slice('/api/comments/del/'.length);
    const row = await dbFirst(env, 'SELECT * FROM comments WHERE id=?', [cid]);
    if (!row) return json({ ok: false, err: '评价不存在' }, 404);
    if (row.user_id !== u.id && !u.is_admin) return json({ ok: false, err: '只能删除自己的评价' }, 403);
    await dbRun(env, 'DELETE FROM comments WHERE id=?', [cid]);
    return json({ ok: true });
  }
  if (path.startsWith('/api/comments/')) {
    const parts = path.slice('/api/comments/'.length).split('/');
    const targetType = parts[0], targetId = parts[1] || '';
    if (method === 'GET') {
      const rows = await dbAll(env, 'SELECT * FROM comments WHERE target_type=? AND target_id=? ORDER BY created DESC', [targetType, targetId]);
      return json({ ok: true, comments: rows.map(commentOut) });
    }
    if (method === 'POST' && targetId) {
      const text = String(b.text || '').trim();
      const rating = Math.max(1, Math.min(5, parseInt(b.rating) || 5));
      if (!text) return json({ ok: false, err: '评价内容不能为空' });
      if (text.length > 300) return json({ ok: false, err: '评价太长（最多 300 字）' });
      const cid = uid('c_');
      await dbRun(env, 'INSERT INTO comments(id,target_type,target_id,user_id,nickname,rating,text,created) VALUES(?,?,?,?,?,?,?,?)',
        [cid, targetType, targetId, u.id, u.nickname, rating, text, Date.now() / 1000]);
      return json({ ok: true, comment: { id: cid, targetType, targetId, userId: u.id, nickname: u.nickname, rating, text, created: Date.now() / 1000 } });
    }
  }

  // ===== 好友 / 关注 =====
  if (path === '/api/friends' && method === 'GET') {
    const rows = await dbAll(env, "SELECT * FROM follows WHERE user_id=? AND type='friend'", [u.id]);
    const users = [];
    for (const r of rows) {
      const f = await dbFirst(env, 'SELECT id,username,nickname FROM users WHERE id=?', [r.target_id]);
      if (f) users.push({ id: f.id, username: f.username, nickname: f.nickname });
    }
    const followers = await dbAll(env, "SELECT user_id FROM follows WHERE target_id=? AND type='friend'", [u.id]);
    return json({ ok: true, friends: users, followerCount: followers.length });
  }
  if (path === '/api/friends/add' && method === 'POST') {
    const target = String(b.username || '').trim().toLowerCase();
    const f = await dbFirst(env, 'SELECT id,username,nickname FROM users WHERE username=?', [target]);
    if (!f) return json({ ok: false, err: '找不到这个用户' });
    if (f.id === u.id) return json({ ok: false, err: '不能加自己为好友' });
    await dbRun(env, 'INSERT OR IGNORE INTO follows(user_id,target_id,type,created) VALUES(?,?,?,?)',
      [u.id, f.id, 'friend', Date.now() / 1000]);
    await notify(env, f.id, '新的好友', u.nickname + ' 加了你为好友', 'friend');
    return json({ ok: true, friend: { id: f.id, username: f.username, nickname: f.nickname } });
  }
  if (path === '/api/friends/remove' && method === 'POST') {
    await dbRun(env, "DELETE FROM follows WHERE user_id=? AND target_id=? AND type='friend'", [u.id, String(b.id || '')]);
    return json({ ok: true });
  }
  if (path === '/api/follows/shops' && method === 'GET') {
    const rows = await dbAll(env, "SELECT target_id FROM follows WHERE user_id=? AND type='follow'", [u.id]);
    return json({ ok: true, shopIds: rows.map(r => r.target_id) });
  }
  if (path === '/api/follows/toggle' && method === 'POST') {
    const sid = String(b.shopId || '');
    const exists = await dbFirst(env, "SELECT target_id FROM follows WHERE user_id=? AND target_id=? AND type='follow'", [u.id, sid]);
    if (exists) await dbRun(env, "DELETE FROM follows WHERE user_id=? AND target_id=? AND type='follow'", [u.id, sid]);
    else await dbRun(env, 'INSERT INTO follows(user_id,target_id,type,created) VALUES(?,?,?,?)', [u.id, sid, 'follow', Date.now() / 1000]);
    return json({ ok: true, followed: !exists });
  }

  // ===== 系统消息 =====
  if (path === '/api/notifications' && method === 'GET') {
    const rows = await dbAll(env, 'SELECT * FROM notifications WHERE user_id=? ORDER BY created DESC LIMIT 100', [u.id]);
    return json({ ok: true, notifications: rows.map(notifOut) });
  }
  if (path === '/api/notifications/read' && method === 'POST') {
    if (b.id) await dbRun(env, 'UPDATE notifications SET is_read=1 WHERE id=? AND user_id=?', [String(b.id), u.id]);
    else await dbRun(env, 'UPDATE notifications SET is_read=1 WHERE user_id=?', [u.id]);
    return json({ ok: true });
  }
  if (path.startsWith('/api/notifications/del/') && method === 'DELETE') {
    await dbRun(env, 'DELETE FROM notifications WHERE id=? AND user_id=?', [path.slice('/api/notifications/del/'.length), u.id]);
    return json({ ok: true });
  }

  // 管理端
  if (path === '/api/admin/stats' && method === 'GET') {
    if (!u.is_admin) return json({ ok: false, err: '需要管理员权限' }, 403);
    const shops = await dbAll(env, 'SELECT * FROM shops');
    const bundles = await dbAll(env, 'SELECT * FROM bundles');
    const orders = await dbAll(env, 'SELECT * FROM orders');
    const users = await dbAll(env, 'SELECT * FROM users');
    const products = shops.reduce((n, r) => n + (jload(r.data, {}).products || []).length, 0);
    const sales = orders.reduce((n, r) => n + (jload(r.data, {}).total || 0), 0);
    const paid = orders.filter(r => jload(r.data, {}).type !== 'school').length;
    const memberTotal = users.reduce((n, r) => n + Object.keys(jload(r.member_of, {})).length, 0);
    return json({ ok: true, shops: shops.length, products, bundles: bundles.length,
      orders: orders.length, sales, paid, members: memberTotal, users: users.length });
  }
  if (path === '/api/admin/reset' && method === 'DELETE') {
    if (!u.is_admin) return json({ ok: false, err: '需要管理员权限' }, 403);
    await dbRun(env, 'DELETE FROM shops');
    await dbRun(env, 'DELETE FROM bundles');
    await dbRun(env, 'DELETE FROM orders');
    await dbRun(env, "UPDATE users SET member_of='{}'");
    return json({ ok: true });
  }

  return json({ ok: false, err: '接口不存在' }, 404);
}
