# 校园零食铺

一个面向校园场景的零食团购网站，采用 Flask + SQLite 的全栈实现，前后端分离部署在同一个服务中。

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

首次启动会在项目目录自动创建 `data.db`。

## 技术栈

- 后端：Flask（Python 3）
- 数据库：SQLite（WAL 模式）
- 前端：原生 HTML / CSS / JavaScript（单文件 `index.html`）

## 说明

注册时填写管理员密钥 `8888` 可获得管理员权限。代码中的 `SECRET_KEY` 和管理员密钥仅供演示，部署到公开环境前请务必更换。
