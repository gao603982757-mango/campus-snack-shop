# -*- coding: utf-8 -*-
"""CloudBase PostgreSQL 数据访问层（PostgREST HTTP API）。

所有业务数据存放在云端 PostgreSQL，容器重启/缩容都不会丢数据。
凭据通过环境变量 TCB_API_KEY 注入，不写入代码或公开仓库。
"""
import os, json, urllib.request, urllib.error
from urllib.parse import urlencode

ENV = os.environ.get('TCB_ENV_ID', 'mango-air-vault-union-d9756d7cf2')
BASE = 'https://%s.api.tcloudbasegateway.com/v1/rdb/rest' % ENV


def _key():
    return os.environ.get('TCB_API_KEY', '')


def _request(method, path, body=None, params=None):
    url = BASE + path
    if params:
        url += '?' + urlencode(params)
    data = json.dumps(body, ensure_ascii=False).encode('utf-8') if body is not None else None
    headers = {
        'Authorization': 'Bearer ' + _key(),
        'Content-Type': 'application/json',
        'Accept': 'application/json',
    }
    if method in ('POST', 'PATCH', 'PUT'):
        headers['Prefer'] = 'return=representation'
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=25) as r:
            raw = r.read()
            return json.loads(raw) if raw else []
    except urllib.error.HTTPError as e:
        detail = e.read().decode('utf-8', 'ignore')[:500]
        raise RuntimeError('PG %s %s HTTP %s: %s' % (method, path, e.code, detail))


def get(table, field, value):
    rows = _request('GET', '/' + table, params={field: 'eq.' + str(value)})
    return rows[0] if rows else None


def all_rows(table):
    return _request('GET', '/' + table, params={'select': '*', 'order': 'created.asc'})


def insert(table, obj):
    rows = _request('POST', '/' + table, body=obj)
    return rows[0] if rows else None


def update(table, field, value, patch):
    return _request('PATCH', '/' + table, body=patch, params={field: 'eq.' + str(value)})


def delete(table, field, value):
    return _request('DELETE', '/' + table, params={field: 'eq.' + str(value)})


def rpc(name, args=None):
    rows = _request('POST', '/rpc/' + name, body=args or {})
    return rows[0] if isinstance(rows, list) and rows else (rows if isinstance(rows, dict) else {})
