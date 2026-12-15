# bili-view-tracker

追踪指定 B站视频的播放量，用榜单展示每日涨幅、近 7 日均涨，点开能看趋势图。
**零依赖**：后端是纯 Node.js，前端是原生 HTML/JS，没有 npm 包，也不用构建。

A tiny, dependency-free Bilibili view-count tracker with a leaderboard and trend charts.

## 截图

**榜单**

![榜单](docs/screenshot-table.png)

**点击任一行展开趋势图**（累计播放曲线 + 每日涨幅柱状图 + 7 日均线）

![趋势图](docs/screenshot-trend.png)

**手机端**（表格自动变成卡片）

<img src="docs/screenshot-mobile.png" alt="手机端" width="320">

---

## 功能

- 粘贴 BV 号或视频链接就能开始追踪，可以给视频起备注名。
- 定时抓取（默认每 30 分钟）播放、点赞、弹幕、投币、收藏、分享、评论。
- 榜单 13 列：排名、今日初始/收盘/涨幅、昨日涨幅、近 1 小时、近 7 日均涨、距第一、互动率等，口径见下文。
- **点击任一行展开趋势图**：累计播放曲线 + 每日涨幅柱状图 + 7 日均线，可切换近 7 天 / 近 30 天 / 全部。原生 canvas 绘制。
- **日涨幅按北京时间 0 点切分**。0 点那一刻的播放量用前后两条快照按时间比例插值，抓取时间不规律也能算准；前后相隔超过 24 小时的天自动跳过，不会把断档算成涨幅。
- 按播放量区间筛选（千 / 万 / 百万 / 自定义）。
- 适配手机。
- 浏览公开；添加、删除、手动刷新需要管理密码。

## 快速开始

需要 Node.js 16 及以上。

```bash
git clone https://github.com/AxinGitHub/bili-view-tracker.git
cd bili-view-tracker
cp .env.example .env     # 改掉 ADMIN_PASSWORD
npm start                # 等同于 node server.js
```

浏览器打开 <http://127.0.0.1:3000>，点右上角「添加追踪」。

## 配置

写在同目录的 `.env` 里，或者直接用环境变量（环境变量优先）。

| 变量 | 说明 |
|---|---|
| `ADMIN_PASSWORD` | 管理密码，**必填**。没配置时添加/删除/刷新接口一律返回 503 |
| `BILI_COOKIE_EXTRA` | 追加在 `buvid3` 后面的额外 Cookie，可选，一般不用填 |
| `PORT` | 监听端口，默认 3000 |
| `REFRESH_MINUTES` | 抓取间隔（分钟），默认 30。建议不要调得太低 |

## 部署

能跑 Node 的地方都可以：VPS、家里的服务器、各类 Node 托管平台。

- 服务监听 `$PORT`，绑定 `0.0.0.0`。
- 数据存在同目录的 `data.json`，需要可写、能持久保存的磁盘。
- 把 `.env` 一起带上，或者在平台上配置同名环境变量。

### 托管平台会休眠怎么办

很多免费托管没人访问就会休眠，进程里的定时器也跟着停。
本服务**每次收到请求都会检查距上次抓取是否超过间隔**，超过就在后台补抓，所以只要找一台常开的机器定时访问一下首页就行，不需要密码：

```
*/10 * * * * curl -s -o /dev/null -m 30 'https://你的站点地址/'
```

访问得再频繁也不会多抓。

### 部署会覆盖线上数据？

有些平台部署时会用本地目录整体覆盖线上，`data.json` 也在里面，线上新抓的数据就没了。部署前先跑同步脚本，把线上数据合并回来：

```bash
cp tools/config.example.json tools/config.local.json   # 填 trackerUrl 和 deployDir
node tools/sync-deploy.js
```

它会依次：备份部署目录 → 拉取线上 `/api/videos` 按快照时间合并 → 把代码和 `.env` 复制到部署目录。看到 `[完成]` 再去部署。

## 工具脚本

| 命令 | 作用 |
|---|---|
| `node tools/check-gaps.js [小时=24] [阈值分钟=45]` | 检查线上快照有没有断档 |
| `node tools/sync-deploy.js [部署目录]` | 部署前合并线上数据并复制代码，见上一节 |

配置写在 `tools/config.local.json`（已在 `.gitignore`），也可以用环境变量 `TRACKER_URL`、`DEPLOY_DIR`。
`trackerUrl` 可以带查询参数（比如托管平台的访问码），调用接口时会原样带上。

## 榜单口径

「今天」一律按北京时间划分。

| 列 | 计算方式 |
|---|---|
| 排名 | 按当前播放量在全部视频中降序，并列同名次；第一名在名称旁带 `TOP1` |
| 名称 | 封面 + 备注名 + B站标题 + UP主 |
| 今日初始 | 北京时间 0 点的播放量（插值）；0 点前后断档太久时用今天第一条快照 |
| 今日收盘 | 最新一条快照 |
| 今日涨幅 | 收盘 − 初始 |
| 昨日涨幅 | 昨天 0 点到今天 0 点 |
| 近1小时 | 最新 − 1 小时前的快照；基准快照距今超过 2 小时视为断档，显示 `—` |
| 近7日均涨 | 今天之前 7 天里，两端 0 点都能插值的那几天取平均；不含今天 |
| 较今日 | 近7日均涨 − 今日涨幅（今天没过完时仅供参考） |
| 距第一 | 第一名播放量 − 本视频 |
| 赞 / 弹幕 | 最新快照 |
| 赞/币/藏率 % | 点赞、投币、收藏分别 ÷ 播放量 |
| 操作 | 去 B站 / 删除 |

鼠标悬停在数字上能看到口径说明；含断档估算的数值会注明。

## 接口

| 方法 | 路径 | 鉴权 | 说明 |
|---|---|---|---|
| GET | `/api/videos` | 公开 | 全部视频及历史快照；`refreshing` 表示是否正在抓取 |
| POST | `/api/videos` | `x-password` 请求头 | 添加或更新追踪，body：`{"input": "BV号或链接", "alias": "备注名"}` |
| DELETE | `/api/videos?bvid=` | `x-password` 请求头 | 删除追踪及其历史 |
| POST | `/api/refresh` | `x-password` 请求头 | 立即抓取全部视频 |

## 数据与可靠性

- 数据在内存里只保留一份，所有读写都走它，不会出现并发写互相覆盖。
- 原子写盘：写临时文件 → fsync → 旧文件备份为 `data.json.bak` → rename。
- `data.json` 损坏时另存一份 `.corrupt-时间戳`，再尝试从 `.bak` 恢复；都恢复不了就拒绝启动，**不会用空数据覆盖历史**。
- 7 天前的快照每天只保留首末两条，第一条永久保留，文件不会无限变大。
- 同一时间只跑一轮抓取，视频之间间隔 300ms；抓取失败后冷却 5 分钟再试。

## 安全

- 管理密码只放在 `.env`，用 sha256 + `timingSafeEqual` 比较。
- 输错密码限流：同一 IP 15 分钟 5 次，全站 15 分钟 50 次，超过返回 429。
- 不开放 CORS，不提供公开的 B站代理接口。
- 前端只把密码存在 `sessionStorage`，关掉标签页就失效。
- 限流按 `X-Forwarded-For` 区分 IP。如果你的反向代理不传这个头，所有访客会共用一个计数；如果服务直接暴露在公网，这个头可以伪造，此时主要靠全站限流兜底。

## 免责声明

本项目通过 B站网页使用的公开接口读取**公开**的视频数据。这些接口不是官方开放 API，随时可能变化或失效。

仅供个人学习和小规模自用。请保持低频抓取，不要商用，不要做成面向公众的大规模数据站。曾有同类项目在 2020 年收到哔哩哔哩委托律师事务所发出的侵权告知函。使用本项目产生的风险由使用者自行承担。

## 参考

- [SocialSisterYi/bilibili-API-collect](https://github.com/SocialSisterYi/bilibili-API-collect)：B站接口资料
- [Jannchie/BiliOB](https://github.com/Jannchie/BiliOB)：插值日涨幅、均线的思路
- [yinggege666666-alt/bili-video-tracker](https://github.com/yinggege666666-alt/bili-video-tracker)：昨日涨幅、互动率
- [littletaro97-arch/bilibili-data-monitor](https://github.com/littletaro97-arch/bilibili-data-monitor)：图表抽稀

## License

[MIT](LICENSE)
