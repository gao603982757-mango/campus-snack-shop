# 校园零食铺

一个面向校园场景的零食团购网站，采用 Flask + CloudBase PostgreSQL 的全栈实现，前后端部署在同一个服务中。数据存放在云端数据库，容器重启不丢失。

## 功能

- 用户注册 / 登录：PBKDF2 密码哈希，无状态签名 Token
- 店铺管理：创建、修改、删除店铺及商品
- 限时抢购套餐：服务端原子扣减库存
- 购物车云端持久化、会员折扣
- 订单管理与管理端统计面板

## 本地运行

```bash
pip install -r requirements.txt
python app.py
```

默认监听 `http://0.0.0.0:3000`，可通过 `PORT` 环境变量修改端口：

```bash
PORT=8080 python app.py
```

数据层走 CloudBase PostgreSQL HTTP API，需要在环境变量中配置 `TCB_API_KEY`（服务端 API Key）和可选的 `TCB_ENV_ID`（默认 `mango-air-vault-union-d9756d7cf2`）。表结构定义在 `cloudbase/migrations/` 下。

## 技术栈

- 后端：Flask（Python 3）
- 数据库：腾讯云 CloudBase PostgreSQL（体验版免费额度，PostgREST HTTP API）
- 前端：原生 HTML / CSS / JavaScript（单文件 `index.html`）

## 邀请码门禁

网站设有邀请码门禁，进入前需输入有效邀请码。邀请码通过环境变量 `INVITE_CODES` 配置（多个用逗号分隔），不写入公开仓库。本地开发时也可放在 `invite_codes.json`（已加入 `.gitignore`）。

## 部署（腾讯云 CloudBase 云托管）

`cloudrun/` 目录包含容器化部署所需文件：

```bash
# 环境变量 INVITE_CODES 传入邀请码，PORT 默认 3000
docker build -t campus-snack .
docker run -p 3000:3000 -e INVITE_CODES="码1,码2" campus-snack
```

线上服务域名：`https://campus-snack-358765-13-1465398606.sh.run.tcloudbase.com/`

## 部署（GitHub Pages 前端 + 云端后端）

仓库的 `gh-pages` 分支存放纯前端 `index.html`，通过 GitHub Pages 提供网站入口：

**https://gao603982757-mango.github.io/campus-snack-shop/**

前端在 `github.io` 域名下时会自动把 `/api/*` 请求指向 CloudBase 后端；同源部署（本地或云托管）时走相对路径。跨域通过后端 CORS 头 + `X-Snack-Invite` / `X-Snack-Token` Header 传递凭证（Cookie 跨域不可靠）。

> 数据已迁移到 CloudBase PostgreSQL，容器重启或缩容不会丢数据。数据库迁移文件在 `cloudbase/migrations/`。`TCB_API_KEY` 是服务端凭据，不要提交到仓库。代码中的 `SECRET_KEY` 和管理员密钥仅供演示，正式部署前请更换。

## 说明

注册时填写管理员密钥 `8888` 可获得管理员权限。
