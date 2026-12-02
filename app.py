# -*- coding: utf-8 -*-
"""校园零食铺 · 全栈后端
Flask + SQLite：真账号注册/登录、店铺归属、套餐/订单/会员云端持久化、服务端权限校验。
"""
import os, json, sqlite3, hashlib, secrets, time, hmac, base64
from functools import wraps
from flask import Flask, g, request, jsonify, send_from_directory, make_response

BASE = os.path.dirname(os.path.abspath(__file__))
DB_PATH = os.path.join(BASE, 'data.db')
app = Flask(__name__, static_folder=None)

# 无状态签名密钥：token 里带用户ID+签名，服务端验签即可，不依赖数据库会话
SECRET_KEY = 'campus-snack-2026-secret-key'

# ---------- 邀请码门禁 ----------
INVITE_FILE = os.path.join(BASE, 'invite_codes.json')
def load_invites():
    codes = set()
    # 优先读环境变量（部署平台用，逗号分隔），再读本地文件
    env_codes = os.environ.get('INVITE_CODES', '')
    if env_codes:
        codes |= set(str(c).strip().upper() for c in env_codes.split(',') if c.strip())
    try:
        with open(INVITE_FILE, encoding='utf-8') as f:
            codes |= set(str(c).strip().upper() for c in json.load(f).get('codes', []))
    except Exception:
        pass
    return codes
INVITE_CODES = load_invites()

INVITE_SALT = 'invite-gate-v1'
def make_invite_token():
    raw = INVITE_SALT + '|' + str(int(time.time()))
    sig = hmac.new(SECRET_KEY.encode(), raw.encode(), hashlib.sha256).hexdigest()
    return base64.urlsafe_b64encode((raw + '|' + sig).encode()).decode()

def has_invite():
    tok = request.cookies.get('snack_invite', '')
    try:
        raw = base64.urlsafe_b64decode(tok.encode()).decode()
        salt, ts, sig = raw.split('|')
        if salt != INVITE_SALT or int(ts) < int(time.time()) - 30 * 86400:
            return False
        expect = hmac.new(SECRET_KEY.encode(), (salt + '|' + ts).encode(), hashlib.sha256).hexdigest()
        return hmac.compare_digest(sig, expect)
    except Exception:
        return False

@app.before_request
def invite_gate():
    p = request.path
    if p.startswith('/api/') and p not in ('/api/invite/verify', '/api/invite/status', '/api/_debug'):
        if not has_invite():
            return jsonify({'ok': False, 'err': '需要邀请码才能访问', 'needInvite': True}), 403

def make_token(user_id):
    raw = user_id + '|' + str(int(time.time()))
    sig = hmac.new(SECRET_KEY.encode(), raw.encode(), hashlib.sha256).hexdigest()
    return base64.urlsafe_b64encode((raw + '|' + sig).encode()).decode()

def parse_token(token):
    try:
        raw = base64.urlsafe_b64decode(token.encode()).decode()
        parts = raw.split('|')
        if len(parts) != 3:
            return None
        user_id, ts, sig = parts
        expect = hmac.new(SECRET_KEY.encode(), (user_id + '|' + ts).encode(), hashlib.sha256).hexdigest()
        if not hmac.compare_digest(sig, expect):
            return None
        return user_id
    except Exception:
        return None

# ---------- 数据库 ----------
def db():
    con = sqlite3.connect(DB_PATH)
    con.row_factory = sqlite3.Row
    con.execute('PRAGMA journal_mode=WAL')
    return con

def init_db():
    with db() as con:
        con.executescript('''
        CREATE TABLE IF NOT EXISTS users(
          id TEXT PRIMARY KEY,
          username TEXT UNIQUE NOT NULL,
          pass_hash TEXT NOT NULL,
          nickname TEXT NOT NULL,
          is_admin INTEGER NOT NULL DEFAULT 0,
          member_of TEXT NOT NULL DEFAULT '{}',
          cart TEXT NOT NULL DEFAULT '{}',
          created REAL NOT NULL
        );
        CREATE TABLE IF NOT EXISTS shops(
          id TEXT PRIMARY KEY,
          owner_id TEXT NOT NULL,
          data TEXT NOT NULL,
          created REAL NOT NULL
        );
        CREATE TABLE IF NOT EXISTS bundles(
          id TEXT PRIMARY KEY,
          shop_id TEXT NOT NULL,
          data TEXT NOT NULL,
          created REAL NOT NULL
        );
        CREATE TABLE IF NOT EXISTS orders(
          id TEXT PRIMARY KEY,
          buyer_id TEXT NOT NULL,
          data TEXT NOT NULL,
          created REAL NOT NULL
        );
        CREATE TABLE IF NOT EXISTS tokens(
          token TEXT PRIMARY KEY,
          user_id TEXT NOT NULL,
          created REAL NOT NULL
        );
        ''')
init_db()

# ---------- 工具 ----------
def uid(prefix=''):
    return prefix + secrets.token_hex(6)

def now():
    return time.time()

def phash(password):
    salt = secrets.token_hex(8)
    h = hashlib.pbkdf2_hmac('sha256', password.encode(), salt.encode(), 120000).hex()
    return salt + '$' + h

def verify(password, stored):
    try:
        salt, h = stored.split('$', 1)
        calc = hashlib.pbkdf2_hmac('sha256', password.encode(), salt.encode(), 120000).hex()
        return secrets.compare_digest(calc, h)
    except Exception:
        return False

def jload(s, default):
    try:
        return json.loads(s)
    except Exception:
        return default

# ---------- 认证 ----------
def current_user():
    # 优先用自定义头（网关不会剥离），其次 Authorization，最后 cookie
    tok = request.headers.get('X-Snack-Token', '').strip()
    if not tok:
        auth = request.headers.get('Authorization', '')
        if auth.startswith('Bearer ') and not auth.startswith('Bearer sit_'):
            tok = auth.replace('Bearer ', '').strip()
    if not tok:
        tok = request.cookies.get('snack_token', '')
    if not tok:
        return None
    user_id = parse_token(tok)
    if not user_id:
        return None
    with db() as con:
        row = con.execute('SELECT * FROM users WHERE id=?', (user_id,)).fetchone()
    return dict(row) if row else None

def require_user(fn):
    @wraps(fn)
    def wrapper(*a, **kw):
        u = current_user()
        if not u:
            return jsonify({'ok': False, 'err': '请先登录'}), 401
        g.user = u
        return fn(*a, **kw)
    return wrapper

def require_admin(fn):
    @wraps(fn)
    def wrapper(*a, **kw):
        u = current_user()
        if not u or not u['is_admin']:
            return jsonify({'ok': False, 'err': '需要管理员权限'}), 403
        g.user = u
        return fn(*a, **kw)
    return wrapper

# ---------- 序列化 ----------
def shop_out(row):
    d = jload(row['data'], {})
    d['id'] = row['id']
    d['ownerId'] = row['owner_id']
    return d

def bundle_out(row):
    d = jload(row['data'], {})
    d['id'] = row['id']
    return d

def order_out(row):
    d = jload(row['data'], {})
    d['id'] = row['id']
    d['buyerId'] = row['buyer_id']
    return d

# ---------- 邀请码 API ----------
@app.get('/api/invite/status')
def api_invite_status():
    return jsonify({'ok': True, 'invited': has_invite()})

@app.post('/api/invite/verify')
def api_invite_verify():
    b = request.get_json(silent=True) or {}
    code = str(b.get('code', '')).strip().upper()
    if not code or code not in INVITE_CODES:
        return jsonify({'ok': False, 'err': '邀请码不正确'})
    resp = make_response(jsonify({'ok': True}))
    resp.set_cookie('snack_invite', make_invite_token(), max_age=30*86400,
                    httponly=True, samesite='Lax', path='/')
    return resp

# ---------- 账号 API ----------
@app.post('/api/register')
def api_register():
    b = request.get_json(silent=True) or {}
    username = str(b.get('username', '')).strip().lower()
    password = str(b.get('password', ''))
    nickname = str(b.get('nickname', '')).strip() or username
    if len(username) < 2 or len(username) > 20:
        return jsonify({'ok': False, 'err': '账号需 2-20 个字符'})
    if len(password) < 4:
        return jsonify({'ok': False, 'err': '密码至少 4 位'})
    with db() as con:
        if con.execute('SELECT 1 FROM users WHERE username=?', (username,)).fetchone():
            return jsonify({'ok': False, 'err': '这个账号已被注册'})
        is_admin = 1 if (b.get('adminKey') and str(b['adminKey']) == '8888') else 0
        user_id = uid('u_')
        con.execute('INSERT INTO users(id,username,pass_hash,nickname,is_admin,member_of,cart,created) VALUES(?,?,?,?,?,?,?,?)',
                    (user_id, username, phash(password), nickname, is_admin, '{}', '{}', now()))
    tok = make_token(user_id)
    resp = make_response(jsonify({'ok': True, 'token': tok, 'user': {'id': user_id, 'username': username, 'nickname': nickname, 'isAdmin': bool(is_admin)}}))
    resp.set_cookie('snack_token', tok, max_age=30*86400, httponly=True, samesite='Lax', path='/')
    return resp

@app.post('/api/login')
def api_login():
    b = request.get_json(silent=True) or {}
    username = str(b.get('username', '')).strip().lower()
    password = str(b.get('password', ''))
    with db() as con:
        row = con.execute('SELECT * FROM users WHERE username=?', (username,)).fetchone()
        if not row or not verify(password, row['pass_hash']):
            return jsonify({'ok': False, 'err': '账号或密码不对'})
    tok = make_token(row['id'])
    resp = make_response(jsonify({'ok': True, 'token': tok,
                    'user': {'id': row['id'], 'username': row['username'], 'nickname': row['nickname'], 'isAdmin': bool(row['is_admin'])}}))
    resp.set_cookie('snack_token', tok, max_age=30*86400, httponly=True, samesite='Lax', path='/')
    return resp

@app.post('/api/logout')
@require_user
def api_logout():
    # 无状态 token：前端清除本地 token 即可
    return jsonify({'ok': True})

@app.get('/api/me')
@require_user
def api_me():
    u = g.user
    return jsonify({'ok': True, 'user': {'id': u['id'], 'username': u['username'], 'nickname': u['nickname'], 'isAdmin': bool(u['is_admin'])}})

# ---------- 全局数据 ----------
@app.get('/api/bootstrap')
@require_user
def api_bootstrap():
    u = g.user
    with db() as con:
        shops = [shop_out(r) for r in con.execute('SELECT * FROM shops ORDER BY created')]
        bundles = [bundle_out(r) for r in con.execute('SELECT * FROM bundles ORDER BY created')]
        orders = [order_out(r) for r in con.execute('SELECT * FROM orders ORDER BY created')]
    return jsonify({
        'ok': True,
        'user': {'id': u['id'], 'username': u['username'], 'nickname': u['nickname'], 'isAdmin': bool(u['is_admin'])},
        'shops': shops,
        'bundles': bundles,
        'orders': orders,
        'members': jload(u['member_of'], {}),
        'cart': jload(u['cart'], {}),
        'serverTime': now()
    })

# ---------- 店铺 ----------
@app.post('/api/shops')
@require_user
def api_add_shop():
    b = request.get_json(silent=True) or {}
    name = str(b.get('name', '')).strip()
    loc = str(b.get('location', '')).strip()
    products = b.get('products', [])
    if not name or not loc or not isinstance(products, list) or not products:
        return jsonify({'ok': False, 'err': '请填店名、位置并至少上架 1 个商品'})
    clean_products = []
    for p in products:
        try:
            price = float(p.get('price'))
        except Exception:
            continue
        pname = str(p.get('name', '')).strip()
        if pname and price >= 0:
            clean_products.append({'id': uid('p_'), 'name': pname, 'price': price,
                                   'emoji': str(b.get('emoji', '🌶️')), 'stock': None})
    if not clean_products:
        return jsonify({'ok': False, 'err': '商品信息不完整'})
    sid = uid('s_')
    data = {'name': name, 'owner': str(b.get('owner') or g.user['nickname']),
            'location': loc, 'contact': str(b.get('contact', '')),
            'emoji': str(b.get('emoji', '🌶️')), 'products': clean_products,
            'member': {'on': False, 'discount': 0.9}}
    with db() as con:
        con.execute('INSERT INTO shops(id,owner_id,data,created) VALUES(?,?,?,?)',
                    (sid, g.user['id'], json.dumps(data, ensure_ascii=False), now()))
    return jsonify({'ok': True, 'id': sid})

@app.put('/api/shops/<sid>')
@require_user
def api_update_shop(sid):
    b = request.get_json(silent=True) or {}
    with db() as con:
        row = con.execute('SELECT * FROM shops WHERE id=?', (sid,)).fetchone()
        if not row:
            return jsonify({'ok': False, 'err': '店铺不存在'}), 404
        if row['owner_id'] != g.user['id'] and not g.user['is_admin']:
            return jsonify({'ok': False, 'err': '只能修改自己的店铺'}), 403
        data = jload(row['data'], {})
        for k in ('name', 'owner', 'location', 'contact', 'emoji', 'products', 'member'):
            if k in b:
                data[k] = b[k]
        con.execute('UPDATE shops SET data=? WHERE id=?', (json.dumps(data, ensure_ascii=False), sid))
    return jsonify({'ok': True})

@app.delete('/api/shops/<sid>')
@require_user
def api_del_shop(sid):
    with db() as con:
        row = con.execute('SELECT * FROM shops WHERE id=?', (sid,)).fetchone()
        if not row:
            return jsonify({'ok': False, 'err': '店铺不存在'}), 404
        if row['owner_id'] != g.user['id'] and not g.user['is_admin']:
            return jsonify({'ok': False, 'err': '只能删除自己的店铺'}), 403
        con.execute('DELETE FROM shops WHERE id=?', (sid,))
        con.execute('DELETE FROM bundles WHERE shop_id=?', (sid,))
    return jsonify({'ok': True})

# ---------- 套餐 ----------
@app.post('/api/bundles')
@require_user
def api_add_bundle():
    b = request.get_json(silent=True) or {}
    sid = str(b.get('shopId', ''))
    with db() as con:
        shop = con.execute('SELECT * FROM shops WHERE id=?', (sid,)).fetchone()
        if not shop:
            return jsonify({'ok': False, 'err': '店铺不存在'}), 404
        if shop['owner_id'] != g.user['id'] and not g.user['is_admin']:
            return jsonify({'ok': False, 'err': '只能在自己店里创建套餐'}), 403
        name = str(b.get('name', '')).strip()
        try:
            price = float(b.get('price')); total = int(b.get('total')); mins = int(b.get('mins') or 30)
        except Exception:
            return jsonify({'ok': False, 'err': '套餐信息不完整'})
        items = b.get('items', [])
        if not name or not isinstance(items, list) or not items or total < 1:
            return jsonify({'ok': False, 'err': '套餐信息不完整'})
        data = {'name': name, 'shopId': sid, 'emoji': str(b.get('emoji', '🔥')),
                'items': items, 'desc': str(b.get('desc', '')), 'price': price,
                'stock': total, 'total': total, 'mins': mins, 'endAt': now()*1000 + mins*60000}
        bid = uid('b_')
        con.execute('INSERT INTO bundles(id,shop_id,data,created) VALUES(?,?,?,?)',
                    (bid, sid, json.dumps(data, ensure_ascii=False), now()))
    return jsonify({'ok': True, 'id': bid})

@app.put('/api/bundles/<bid>')
@require_user
def api_update_bundle(bid):
    b = request.get_json(silent=True) or {}
    with db() as con:
        row = con.execute('SELECT * FROM bundles WHERE id=?', (bid,)).fetchone()
        if not row:
            return jsonify({'ok': False, 'err': '套餐不存在'}), 404
        shop = con.execute('SELECT * FROM shops WHERE id=?', (row['shop_id'],)).fetchone()
        if not shop or (shop['owner_id'] != g.user['id'] and not g.user['is_admin']):
            return jsonify({'ok': False, 'err': '无权操作'}) , 403
        data = jload(row['data'], {})
        if b.get('reset'):
            data['stock'] = data.get('total', 0)
            data['endAt'] = now()*1000 + data.get('mins', 30)*60000
        else:
            for k in ('name', 'price', 'stock', 'total', 'mins', 'endAt', 'emoji', 'desc', 'items'):
                if k in b:
                    data[k] = b[k]
        con.execute('UPDATE bundles SET data=? WHERE id=?', (json.dumps(data, ensure_ascii=False), bid))
    return jsonify({'ok': True})

@app.delete('/api/bundles/<bid>')
@require_user
def api_del_bundle(bid):
    with db() as con:
        row = con.execute('SELECT * FROM bundles WHERE id=?', (bid,)).fetchone()
        if not row:
            return jsonify({'ok': True})
        shop = con.execute('SELECT * FROM shops WHERE id=?', (row['shop_id'],)).fetchone()
        if not shop or (shop['owner_id'] != g.user['id'] and not g.user['is_admin']):
            return jsonify({'ok': False, 'err': '无权操作'}), 403
        con.execute('DELETE FROM bundles WHERE id=?', (bid,))
    return jsonify({'ok': True})

# 原子抢购：库存扣减在服务端完成
@app.post('/api/bundles/<bid>/grab')
@require_user
def api_grab(bid):
    with db() as con:
        con.execute('BEGIN IMMEDIATE')
        row = con.execute('SELECT * FROM bundles WHERE id=?', (bid,)).fetchone()
        if not row:
            con.rollback(); return jsonify({'ok': False, 'err': '套餐不存在'}), 404
        data = jload(row['data'], {})
        if data.get('endAt', 0) <= now()*1000:
            con.rollback(); return jsonify({'ok': False, 'err': '本场已结束'})
        if data.get('stock', 0) <= 0:
            con.rollback(); return jsonify({'ok': False, 'err': '已抢光，手慢无！'})
        data['stock'] = data['stock'] - 1
        con.execute('UPDATE bundles SET data=? WHERE id=?', (json.dumps(data, ensure_ascii=False), bid))
        con.commit()
    return jsonify({'ok': True, 'stock': data['stock']})

# ---------- 购物车（按用户云端持久化） ----------
@app.post('/api/cart')
@require_user
def api_save_cart():
    b = request.get_json(silent=True) or {}
    cart = b.get('cart', {})
    if not isinstance(cart, dict):
        cart = {}
    with db() as con:
        con.execute('UPDATE users SET cart=? WHERE id=?',
                    (json.dumps(cart, ensure_ascii=False), g.user['id']))
    return jsonify({'ok': True})

@app.post('/api/cart/clear')
@require_user
def api_clear_cart():
    with db() as con:
        con.execute("UPDATE users SET cart='{}' WHERE id=?", (g.user['id'],))
    return jsonify({'ok': True})

# ---------- 商品库存（原子扣减/回补） ----------
@app.post('/api/shops/<sid>/products/<pid>/stock')
@require_user
def api_product_stock(sid, pid):
    b = request.get_json(silent=True) or {}
    delta = int(b.get('delta', 0))
    with db() as con:
        con.execute('BEGIN IMMEDIATE')
        row = con.execute('SELECT * FROM shops WHERE id=?', (sid,)).fetchone()
        if not row:
            con.rollback(); return jsonify({'ok': False, 'err': '商品不存在'}), 404
        data = jload(row['data'], {})
        prod = next((p for p in data.get('products', []) if p.get('id') == pid), None)
        if not prod:
            con.rollback(); return jsonify({'ok': False, 'err': '商品不存在'}), 404
        stock = prod.get('stock')
        if stock is not None:
            new_stock = stock + delta
            if new_stock < 0:
                con.rollback(); return jsonify({'ok': False, 'err': '已抢光，手慢无！'})
            prod['stock'] = new_stock
        con.execute('UPDATE shops SET data=? WHERE id=?', (json.dumps(data, ensure_ascii=False), sid))
        con.commit()
        result_stock = prod.get('stock')
    return jsonify({'ok': True, 'stock': result_stock})

# ---------- 会员 ----------
@app.post('/api/members/<sid>')
@require_user
def api_join_member(sid):
    with db() as con:
        row = con.execute('SELECT * FROM users WHERE id=?', (g.user['id'],)).fetchone()
        members = jload(row['member_of'], {})
        members[sid] = True
        con.execute('UPDATE users SET member_of=? WHERE id=?',
                    (json.dumps(members, ensure_ascii=False), g.user['id']))
    return jsonify({'ok': True})

# ---------- 订单 ----------
@app.post('/api/orders')
@require_user
def api_order():
    b = request.get_json(silent=True) or {}
    items = str(b.get('items', ''))
    total = b.get('total', 0)
    try:
        total = float(total)
    except Exception:
        total = 0
    shop_ids = b.get('shopIds', []) if isinstance(b.get('shopIds', []), list) else []
    otype = str(b.get('type', 'paid'))
    data = {'items': items, 'total': total, 'shopIds': shop_ids,
            'time': b.get('time') or time.strftime('%Y/%m/%d %H:%M:%S'), 'type': otype}
    oid = uid('o_')
    with db() as con:
        con.execute('INSERT INTO orders(id,buyer_id,data,created) VALUES(?,?,?,?)',
                    (oid, g.user['id'], json.dumps(data, ensure_ascii=False), now()))
    return jsonify({'ok': True, 'id': oid})

# ---------- 管理端统计 ----------
@app.get('/api/admin/stats')
@require_admin
def api_admin_stats():
    with db() as con:
        shop_count = con.execute('SELECT COUNT(*) n FROM shops').fetchone()['n']
        products = sum(len(jload(r['data'], {}).get('products', [])) for r in con.execute('SELECT data FROM shops'))
        bundle_count = con.execute('SELECT COUNT(*) n FROM bundles').fetchone()['n']
        order_count = con.execute('SELECT COUNT(*) n FROM orders').fetchone()['n']
        sales = sum(jload(r['data'], {}).get('total', 0) for r in con.execute('SELECT data FROM orders'))
        paid = sum(1 for r in con.execute('SELECT data FROM orders') if jload(r['data'], {}).get('type') != 'school')
        member_total = sum(len(jload(r['member_of'], {})) for r in con.execute('SELECT member_of FROM users'))
        user_count = con.execute('SELECT COUNT(*) n FROM users').fetchone()['n']
    return jsonify({'ok': True, 'shops': shop_count, 'products': products, 'bundles': bundle_count,
                    'orders': order_count, 'sales': sales, 'paid': paid,
                    'members': member_total, 'users': user_count})

@app.delete('/api/admin/reset')
@require_admin
def api_admin_reset():
    with db() as con:
        for t in ('shops', 'bundles', 'orders'):
            con.execute('DELETE FROM ' + t)
        con.execute("UPDATE users SET member_of='{}'")
    return jsonify({'ok': True})

# ---------- 调试：回显请求头 ----------
@app.get('/api/_debug')
def api_debug():
    return jsonify({'headers': {k: v for k, v in request.headers.items()},
                    'cookies': dict(request.cookies)})

# ---------- 静态页面 ----------
@app.get('/')
def index():
    return send_from_directory(BASE, 'index.html')

@app.get('/<path:path>')
def static_files(path):
    return send_from_directory(BASE, path)

if __name__ == '__main__':
    port = int(os.environ.get('PORT', 3000))
    app.run(host='0.0.0.0', port=port, debug=False)
