# -*- coding: utf-8 -*-
"""校园零食铺 · 全栈后端
Flask + CloudBase PostgreSQL：注册登录、店铺、套餐抢购、订单全部云端持久化，容器重启不丢数据。
"""
import os, json, hashlib, secrets, time, hmac, base64
from functools import wraps
from flask import Flask, g, request, jsonify, send_from_directory, make_response
import cloudstore as cs

BASE = os.path.dirname(os.path.abspath(__file__))
app = Flask(__name__, static_folder=None)

# 无状态签名密钥：token 里带用户ID+签名，服务端验签即可，不依赖数据库会话
SECRET_KEY = os.environ.get('SNACK_SECRET', 'campus-snack-2026-secret-key')

# ---------- 邀请码门禁 ----------
INVITE_FILE = os.path.join(BASE, 'invite_codes.json')
def load_invites():
    codes = set()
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
    # 跨域部署（GitHub Pages）时 Cookie 不会自动带上，允许 Header 传递
    tok = request.headers.get('X-Snack-Invite', '') or request.cookies.get('snack_invite', '')
    try:
        raw = base64.urlsafe_b64decode(tok.encode()).decode()
        salt, ts, sig = raw.split('|')
        if salt != INVITE_SALT or int(ts) < int(time.time()) - 30 * 86400:
            return False
        expect = hmac.new(SECRET_KEY.encode(), (salt + '|' + ts).encode(), hashlib.sha256).hexdigest()
        return hmac.compare_digest(sig, expect)
    except Exception:
        return False

@app.after_request
def cors(resp):
    origin = request.headers.get('Origin', '')
    # 允许 GitHub Pages 等任意来源跨域调用（公开演示站）
    if origin:
        resp.headers['Access-Control-Allow-Origin'] = origin
        resp.headers['Access-Control-Allow-Credentials'] = 'true'
        resp.headers['Access-Control-Allow-Headers'] = 'Content-Type, X-Snack-Token, X-Snack-Invite, Authorization'
        resp.headers['Access-Control-Allow-Methods'] = 'GET, POST, PUT, DELETE, OPTIONS'
        resp.headers['Vary'] = 'Origin'
    return resp

@app.before_request
def invite_gate():
    if request.method == 'OPTIONS':
        return make_response('', 204)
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
    return cs.get('users', 'id', user_id)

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
    itok = make_invite_token()
    resp = make_response(jsonify({'ok': True, 'inviteToken': itok}))
    resp.set_cookie('snack_invite', itok, max_age=30*86400,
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
    if cs.get('users', 'username', username):
        return jsonify({'ok': False, 'err': '这个账号已被注册'})
    is_admin = 1 if (b.get('adminKey') and str(b['adminKey']) == '8888') else 0
    user_id = uid('u_')
    cs.insert('users', {'id': user_id, 'username': username, 'pass_hash': phash(password),
                        'nickname': nickname, 'is_admin': is_admin, 'member_of': '{}',
                        'cart': '{}', 'created': now()})
    tok = make_token(user_id)
    resp = make_response(jsonify({'ok': True, 'token': tok, 'user': {'id': user_id, 'username': username, 'nickname': nickname, 'isAdmin': bool(is_admin)}}))
    resp.set_cookie('snack_token', tok, max_age=30*86400, httponly=True, samesite='Lax', path='/')
    return resp

@app.post('/api/login')
def api_login():
    b = request.get_json(silent=True) or {}
    username = str(b.get('username', '')).strip().lower()
    password = str(b.get('password', ''))
    row = cs.get('users', 'username', username)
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
    shops = [shop_out(r) for r in cs.all_rows('shops')]
    bundles = [bundle_out(r) for r in cs.all_rows('bundles')]
    orders = [order_out(r) for r in cs.all_rows('orders')]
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
    cs.insert('shops', {'id': sid, 'owner_id': g.user['id'],
                        'data': json.dumps(data, ensure_ascii=False), 'created': now()})
    return jsonify({'ok': True, 'id': sid})

@app.put('/api/shops/<sid>')
@require_user
def api_update_shop(sid):
    b = request.get_json(silent=True) or {}
    row = cs.get('shops', 'id', sid)
    if not row:
        return jsonify({'ok': False, 'err': '店铺不存在'}), 404
    if row['owner_id'] != g.user['id'] and not g.user['is_admin']:
        return jsonify({'ok': False, 'err': '只能修改自己的店铺'}), 403
    data = jload(row['data'], {})
    for k in ('name', 'owner', 'location', 'contact', 'emoji', 'products', 'member'):
        if k in b:
            data[k] = b[k]
    cs.update('shops', 'id', sid, {'data': json.dumps(data, ensure_ascii=False)})
    return jsonify({'ok': True})

@app.delete('/api/shops/<sid>')
@require_user
def api_del_shop(sid):
    row = cs.get('shops', 'id', sid)
    if not row:
        return jsonify({'ok': False, 'err': '店铺不存在'}), 404
    if row['owner_id'] != g.user['id'] and not g.user['is_admin']:
        return jsonify({'ok': False, 'err': '只能删除自己的店铺'}), 403
    cs.delete('shops', 'id', sid)
    cs.delete('bundles', 'shop_id', sid)
    return jsonify({'ok': True})

# ---------- 套餐 ----------
@app.post('/api/bundles')
@require_user
def api_add_bundle():
    b = request.get_json(silent=True) or {}
    sid = str(b.get('shopId', ''))
    shop = cs.get('shops', 'id', sid)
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
    cs.insert('bundles', {'id': bid, 'shop_id': sid,
                          'data': json.dumps(data, ensure_ascii=False), 'created': now()})
    return jsonify({'ok': True, 'id': bid})

@app.put('/api/bundles/<bid>')
@require_user
def api_update_bundle(bid):
    b = request.get_json(silent=True) or {}
    row = cs.get('bundles', 'id', bid)
    if not row:
        return jsonify({'ok': False, 'err': '套餐不存在'}), 404
    shop = cs.get('shops', 'id', row['shop_id'])
    if not shop or (shop['owner_id'] != g.user['id'] and not g.user['is_admin']):
        return jsonify({'ok': False, 'err': '无权操作'}), 403
    data = jload(row['data'], {})
    if b.get('reset'):
        data['stock'] = data.get('total', 0)
        data['endAt'] = now()*1000 + data.get('mins', 30)*60000
    else:
        for k in ('name', 'price', 'stock', 'total', 'mins', 'endAt', 'emoji', 'desc', 'items'):
            if k in b:
                data[k] = b[k]
    cs.update('bundles', 'id', bid, {'data': json.dumps(data, ensure_ascii=False)})
    return jsonify({'ok': True})

@app.delete('/api/bundles/<bid>')
@require_user
def api_del_bundle(bid):
    row = cs.get('bundles', 'id', bid)
    if not row:
        return jsonify({'ok': True})
    shop = cs.get('shops', 'id', row['shop_id'])
    if not shop or (shop['owner_id'] != g.user['id'] and not g.user['is_admin']):
        return jsonify({'ok': False, 'err': '无权操作'}), 403
    cs.delete('bundles', 'id', bid)
    return jsonify({'ok': True})

# 原子抢购：库存扣减在数据库事务中完成
@app.post('/api/bundles/<bid>/grab')
@require_user
def api_grab(bid):
    r = cs.rpc('grab_bundle', {'p_bid': bid})
    if not r or not r.get('ok'):
        return jsonify({'ok': False, 'err': (r or {}).get('err') or '操作失败'})
    return jsonify({'ok': True, 'stock': r['stock']})

# ---------- 购物车（按用户云端持久化） ----------
@app.post('/api/cart')
@require_user
def api_save_cart():
    b = request.get_json(silent=True) or {}
    cart = b.get('cart', {})
    if not isinstance(cart, dict):
        cart = {}
    cs.update('users', 'id', g.user['id'], {'cart': json.dumps(cart, ensure_ascii=False)})
    return jsonify({'ok': True})

@app.post('/api/cart/clear')
@require_user
def api_clear_cart():
    cs.update('users', 'id', g.user['id'], {'cart': '{}'})
    return jsonify({'ok': True})

# ---------- 商品库存（数据库事务内原子扣减/回补） ----------
@app.post('/api/shops/<sid>/products/<pid>/stock')
@require_user
def api_product_stock(sid, pid):
    b = request.get_json(silent=True) or {}
    delta = int(b.get('delta', 0))
    r = cs.rpc('change_product_stock', {'p_sid': sid, 'p_pid': pid, 'p_delta': delta})
    if not r or not r.get('ok'):
        err = (r or {}).get('err') or '操作失败'
        return jsonify({'ok': False, 'err': err}), 404 if '不存在' in err else 400
    return jsonify({'ok': True, 'stock': r['stock']})

# ---------- 会员 ----------
@app.post('/api/members/<sid>')
@require_user
def api_join_member(sid):
    row = cs.get('users', 'id', g.user['id'])
    members = jload(row['member_of'], {})
    members[sid] = True
    cs.update('users', 'id', g.user['id'], {'member_of': json.dumps(members, ensure_ascii=False)})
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
    cs.insert('orders', {'id': oid, 'buyer_id': g.user['id'],
                         'data': json.dumps(data, ensure_ascii=False), 'created': now()})
    return jsonify({'ok': True, 'id': oid})

# ---------- 管理端统计 ----------
@app.get('/api/admin/stats')
@require_admin
def api_admin_stats():
    shops = cs.all_rows('shops')
    bundles = cs.all_rows('bundles')
    orders = cs.all_rows('orders')
    users = cs.all_rows('users')
    products = sum(len(jload(r['data'], {}).get('products', [])) for r in shops)
    sales = sum(jload(r['data'], {}).get('total', 0) for r in orders)
    paid = sum(1 for r in orders if jload(r['data'], {}).get('type') != 'school')
    member_total = sum(len(jload(r['member_of'], {})) for r in users)
    return jsonify({'ok': True, 'shops': len(shops), 'products': products, 'bundles': len(bundles),
                    'orders': len(orders), 'sales': sales, 'paid': paid,
                    'members': member_total, 'users': len(users)})

@app.delete('/api/admin/reset')
@require_admin
def api_admin_reset():
    cs.rpc('reset_snack_data')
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
