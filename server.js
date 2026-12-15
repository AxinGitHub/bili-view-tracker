'use strict';

/**
 * B站视频播放量统计工具 —— 零依赖 Node 后端
 *  1. 服务器端代理调用 B站 view 接口（带 Referer + Cookie buvid3，绕过风控与 CORS）
 *  2. data.json 持久化：内存里只保留一份数据，原子写盘（tmp + fsync + rename），并保留上一版 .bak
 *  3. 定时抓取：每分钟检查一次，距上次抓取超过间隔就抓；服务被唤醒、有人访问时也会立即补抓
 *  4. 管理操作（添加/删除/刷新）需要密码，且限制失败次数
 *
 * 配置（环境变量，或同目录 .env 文件；环境变量优先）：
 *   ADMIN_PASSWORD     管理密码（必填，未配置时管理接口一律拒绝）
 *   BILI_COOKIE_EXTRA  追加在 buvid3 后面的额外 Cookie（可选）
 *   PORT               监听端口，默认 3000
 *   REFRESH_MINUTES    抓取间隔（分钟），默认 30
 */

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// ---------------- 配置 ----------------

function loadDotEnv(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) {
    return; // 没有 .env 就只用环境变量
  }
  raw.split(/\r?\n/).forEach((line) => {
    const s = line.trim();
    if (!s || s[0] === '#') return;
    const i = s.indexOf('=');
    if (i <= 0) return;
    const key = s.slice(0, i).trim();
    let val = s.slice(i + 1).trim();
    const q = val[0];
    if (val.length >= 2 && (q === '"' || q === "'") && val[val.length - 1] === q) val = val.slice(1, -1);
    if (process.env[key] === undefined) process.env[key] = val;
  });
}

loadDotEnv(path.join(__dirname, '.env'));

const PORT = Number(process.env.PORT) || 3000;
const HOST = '0.0.0.0';
const DATA_FILE = path.join(__dirname, 'data.json');
const PUBLIC_DIR = path.join(__dirname, 'public');
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const BILI_COOKIE_EXTRA = (process.env.BILI_COOKIE_EXTRA || '').trim();
const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;
const REFRESH_INTERVAL = (Number(process.env.REFRESH_MINUTES) || 30) * MINUTE;

const TZ_OFFSET = 8 * 60 * MINUTE; // 自然日按北京时间（Asia/Shanghai，无夏令时）划分
const COMPACT_AFTER = 7 * DAY; // 7 天前的快照，每天只保留首末两条
const HISTORY_HARD_CAP = 20000; // 兜底上限，压缩后正常达不到
const MAX_VIDEOS = 200;
const RETRY_COOLDOWN = 5 * MINUTE; // 自动抓取的最短重试间隔（防止风控时反复重试）
const BODY_LIMIT = 16 * 1024;

// 密码失败限流
const AUTH_WINDOW = 15 * MINUTE;
const AUTH_MAX_PER_IP = 5;
const AUTH_MAX_GLOBAL = 50;

if (!ADMIN_PASSWORD) {
  console.warn('[警告] 未配置 ADMIN_PASSWORD，添加/删除/刷新接口将全部拒绝');
}

// ---------------- 数据存取（内存单例 + 原子写盘） ----------------

function readDataFile(file) {
  const d = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!d || typeof d !== 'object' || !d.videos || typeof d.videos !== 'object') {
    throw new Error('结构不合法');
  }
  return d;
}

function loadData() {
  let sawFile = false;
  for (const file of [DATA_FILE, DATA_FILE + '.bak']) {
    if (!fs.existsSync(file)) continue;
    sawFile = true;
    try {
      const d = readDataFile(file);
      if (file !== DATA_FILE) console.error('[数据] data.json 不可用，已从 ' + path.basename(file) + ' 恢复');
      return d;
    } catch (e) {
      const corrupt = file + '.corrupt-' + Date.now();
      try {
        fs.copyFileSync(file, corrupt);
      } catch (_) {
        /* ignore */
      }
      console.error('[数据] ' + path.basename(file) + ' 无法解析（' + e.message + '），已另存为 ' + path.basename(corrupt));
    }
  }
  if (sawFile) {
    // 宁可停服也不要用空数据覆盖历史
    console.error('[数据] 没有可用的数据文件，服务停止。请修复 data.json（或 data.json.bak）后重启');
    process.exit(1);
  }
  return { buvid3: '', videos: {} };
}

// 全进程只有这一份数据，所有读写都基于它；写盘是同步的，天然串行
const data = loadData();

function saveData() {
  const tmp = DATA_FILE + '.tmp';
  try {
    const fd = fs.openSync(tmp, 'w');
    try {
      fs.writeSync(fd, JSON.stringify(data, null, 2));
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    if (fs.existsSync(DATA_FILE)) fs.copyFileSync(DATA_FILE, DATA_FILE + '.bak');
    fs.renameSync(tmp, DATA_FILE);
  } catch (e) {
    console.error('[数据] 保存失败:', e.message);
  }
}

// ---------------- B站接口调用 ----------------

function getBuvid3() {
  if (!data.buvid3) {
    data.buvid3 = crypto.randomUUID() + 'infoc';
    saveData();
  }
  return data.buvid3;
}

function fetchBiliView(bvid) {
  return new Promise((resolve, reject) => {
    const cookie = 'buvid3=' + getBuvid3() + (BILI_COOKIE_EXTRA ? '; ' + BILI_COOKIE_EXTRA : '');
    const options = {
      hostname: 'api.bilibili.com',
      path: '/x/web-interface/view?bvid=' + encodeURIComponent(bvid),
      method: 'GET',
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        Referer: 'https://www.bilibili.com/',
        Cookie: cookie,
        Accept: 'application/json, text/plain, */*',
      },
    };

    const req = https.request(options, (res) => {
      const chunks = []; // 用 Buffer 拼接，避免中文在分块边界被截断成乱码
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        if (res.statusCode === 412) {
          reject(new Error('被 B站风控拦截（412），请稍后重试'));
          return;
        }
        let json;
        try {
          json = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        } catch (e) {
          reject(new Error('响应解析失败，可能被风控拦截（HTTP ' + res.statusCode + '）'));
          return;
        }
        if (json.code === 0 && json.data) {
          resolve(json.data);
          return;
        }
        const errMap = {
          '-404': '视频不存在，请检查链接或 BV 号是否正确',
          '-403': '被 B站风控拦截，请稍后重试',
          '-400': '请求参数错误',
          '-352': '触发风控校验，请稍后重试',
        };
        reject(new Error(errMap[String(json.code)] || 'B站返回错误 code=' + json.code + '（' + json.message + '）'));
      });
    });
    req.on('error', (e) => reject(new Error('网络错误: ' + e.message)));
    req.setTimeout(15000, () => req.destroy(new Error('请求超时')));
    req.end();
  });
}

// ---------------- 工具 ----------------

function extractBvid(input) {
  if (!input) return null;
  const m = String(input).trim().match(/BV[0-9A-Za-z]{10}/);
  return m ? m[0] : null;
}

function pad2(n) {
  return (n < 10 ? '0' : '') + n;
}

function dayKey(t) {
  const d = new Date(t + TZ_OFFSET);
  return d.getUTCFullYear() + '-' + pad2(d.getUTCMonth() + 1) + '-' + pad2(d.getUTCDate());
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function httpError(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}

function send(res, code, obj) {
  if (code === 204) {
    res.writeHead(204);
    res.end();
    return;
  }
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(JSON.stringify(obj));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    req.on('data', (c) => {
      if (tooLarge) return; // 超限后继续读完并丢弃，保证能正常返回 413
      size += c.length;
      if (size > BODY_LIMIT) {
        tooLarge = true;
        chunks.length = 0;
        reject(httpError(413, '请求体过大'));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (tooLarge) return;
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        const obj = JSON.parse(raw);
        resolve(obj && typeof obj === 'object' ? obj : {});
      } catch (e) {
        reject(httpError(400, '请求体不是合法的 JSON'));
      }
    });
    req.on('error', reject);
  });
}

// 把 B站数据规整成入库快照
function snapshotFromData(d) {
  const s = d.stat || {};
  return {
    view: s.view || 0,
    like: s.like || 0,
    danmaku: s.danmaku || 0,
    favorite: s.favorite || 0,
    coin: s.coin || 0,
    share: s.share || 0,
    reply: s.reply || 0,
    t: Date.now(),
  };
}

// 历史压缩：7 天前的快照每个自然日只留首末两条（日级指标够用），第一条永远保留（期间总涨幅的起点）
function compactHistory(h, now) {
  if (h.length < 3) return h;
  const cutoff = now - COMPACT_AFTER;
  const out = [];
  let i = 0;
  while (i < h.length && h[i].t < cutoff) {
    const key = dayKey(h[i].t);
    let j = i;
    while (j + 1 < h.length && h[j + 1].t < cutoff && dayKey(h[j + 1].t) === key) j++;
    out.push(h[i]);
    if (j > i) out.push(h[j]);
    i = j + 1;
  }
  for (; i < h.length; i++) out.push(h[i]);
  if (out.length > HISTORY_HARD_CAP) return [out[0]].concat(out.slice(-(HISTORY_HARD_CAP - 1)));
  return out;
}

// ---------------- 鉴权（常量时间比较 + 失败限流） ----------------

const authFails = new Map(); // ip -> { count, first }
let globalFails = { count: 0, first: 0 };

function currentBucket(rec, now) {
  return rec && now - rec.first < AUTH_WINDOW ? rec : { count: 0, first: now };
}

function clientIp(req) {
  const xff = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return xff || req.socket.remoteAddress || 'unknown';
}

function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

// 校验通过返回 true；否则直接写好错误响应并返回 false
function authorize(req, res) {
  if (!ADMIN_PASSWORD) {
    send(res, 503, { ok: false, error: '服务端未配置管理密码（ADMIN_PASSWORD）' });
    return false;
  }
  const now = Date.now();
  const ip = clientIp(req);
  const rec = currentBucket(authFails.get(ip), now);
  globalFails = currentBucket(globalFails, now);
  let blocked = null;
  if (rec.count >= AUTH_MAX_PER_IP) blocked = rec;
  else if (globalFails.count >= AUTH_MAX_GLOBAL) blocked = globalFails;
  if (blocked) {
    const mins = Math.max(1, Math.ceil((blocked.first + AUTH_WINDOW - now) / MINUTE));
    send(res, 429, { ok: false, error: '密码错误次数过多，请 ' + mins + ' 分钟后再试' });
    return false;
  }
  if (safeEqual(req.headers['x-password'] || '', ADMIN_PASSWORD)) {
    authFails.delete(ip);
    return true;
  }
  rec.count++;
  authFails.set(ip, rec);
  globalFails.count++;
  send(res, 401, { ok: false, error: '密码错误', needAuth: true });
  return false;
}

// ---------------- 抓取逻辑 ----------------

async function refreshOne(bvid, opts) {
  const o = opts || {};
  const d = await fetchBiliView(bvid);
  const snap = snapshotFromData(d);
  let video = data.videos[bvid];
  if (!video) {
    if (!o.create) return null; // 抓取期间被删除了，不要让它"复活"
    video = {
      bvid: bvid,
      title: d.title || '',
      cover: d.pic || '',
      owner: (d.owner && d.owner.name) || '',
      mid: (d.owner && d.owner.mid) || 0,
      duration: d.duration || 0,
      alias: o.alias || '',
      addedAt: Date.now(),
      history: [snap],
    };
    data.videos[bvid] = video;
  } else {
    video.title = d.title || video.title;
    video.cover = d.pic || video.cover;
    video.owner = (d.owner && d.owner.name) || video.owner;
    video.mid = (d.owner && d.owner.mid) || video.mid;
    video.duration = d.duration || video.duration;
    if (o.alias !== undefined) video.alias = o.alias;
    const history = Array.isArray(video.history) ? video.history : [];
    const last = history[history.length - 1];
    // 播放量变了、到了抓取周期、或手动强制，才追加快照
    const due = !last || snap.t - last.t >= REFRESH_INTERVAL - MINUTE;
    if (o.force || due || last.view !== snap.view) history.push(snap);
    video.history = compactHistory(history, snap.t);
  }
  saveData();
  return video;
}

let refreshing = null; // 正在进行的全量抓取（同一时间只跑一个）
let lastAttemptAt = 0;

function refreshAll(force) {
  if (refreshing) return refreshing;
  lastAttemptAt = Date.now();
  refreshing = (async () => {
    const results = [];
    const bvids = Object.keys(data.videos);
    for (let i = 0; i < bvids.length; i++) {
      const bvid = bvids[i];
      if (!data.videos[bvid]) continue; // 已被删除
      try {
        const v = await refreshOne(bvid, { force: force });
        if (v) results.push({ bvid: bvid, ok: true });
      } catch (e) {
        results.push({ bvid: bvid, ok: false, error: e.message });
      }
      if (i < bvids.length - 1) await sleep(300); // 放慢节奏，降低风控概率
    }
    if (results.some((r) => r.ok)) {
      data.lastRefreshAt = Date.now();
      saveData();
    }
    return results;
  })();
  refreshing.then(
    () => {
      refreshing = null;
    },
    () => {
      refreshing = null;
    }
  );
  return refreshing;
}

function lastRefreshTime() {
  if (data.lastRefreshAt) return data.lastRefreshAt;
  let latest = 0;
  for (const v of Object.values(data.videos)) {
    const h = v.history || [];
    if (h.length && h[h.length - 1].t > latest) latest = h[h.length - 1].t;
  }
  return latest;
}

// 距上次抓取超过间隔就抓一次。托管平台没人访问会休眠，所以启动、收到访问、每分钟都检查
function refreshIfStale(reason) {
  if (refreshing || Object.keys(data.videos).length === 0) return;
  const now = Date.now();
  if (now - lastRefreshTime() < REFRESH_INTERVAL) return;
  if (now - lastAttemptAt < RETRY_COOLDOWN) return;
  console.log('[抓取] ' + reason + '：距上次抓取已超过 ' + REFRESH_INTERVAL / MINUTE + ' 分钟，开始抓取');
  refreshAll(false).then((r) => {
    console.log('[抓取] 完成 ' + r.filter((x) => x.ok).length + '/' + r.length);
  });
}

// ---------------- 静态文件 ----------------

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

function serveStatic(req, res, urlPath) {
  const notFound = () => {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('404 Not Found');
  };
  let rel;
  try {
    rel = decodeURIComponent(urlPath);
  } catch (e) {
    notFound();
    return;
  }
  if (rel.includes(String.fromCharCode(0))) {
    notFound();
    return;
  }
  if (rel === '/' || rel === '') rel = '/index.html';
  const filePath = path.resolve(PUBLIC_DIR, '.' + path.posix.normalize(rel));
  // 防目录穿越：最终路径必须在 public 目录内
  if (!filePath.startsWith(PUBLIC_DIR + path.sep)) {
    notFound();
    return;
  }
  fs.readFile(filePath, (err, buf) => {
    if (err) {
      notFound();
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=300',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(req.method === 'HEAD' ? undefined : buf);
  });
}

// ---------------- 路由 ----------------

const server = http.createServer(async (req, res) => {
  let reqUrl;
  try {
    reqUrl = new URL(req.url, 'http://localhost');
  } catch (e) {
    send(res, 400, { ok: false, error: '非法请求地址' });
    return;
  }
  const pathname = reqUrl.pathname;
  const method = req.method;

  // 服务可能刚被唤醒：有人访问就顺便检查是否需要补抓（后台进行，不阻塞本次请求）
  refreshIfStale('收到访问');

  try {
    if (method === 'OPTIONS') {
      send(res, 204);
      return;
    }

    // 只读接口：公开
    if (pathname === '/api/videos' && method === 'GET') {
      const list = Object.values(data.videos).sort((a, b) => (a.addedAt || 0) - (b.addedAt || 0));
      send(res, 200, { ok: true, videos: list, total: list.length, refreshing: !!refreshing });
      return;
    }

    // 管理接口：需要密码
    if (pathname === '/api/videos' && method === 'POST') {
      if (!authorize(req, res)) return;
      const body = await readBody(req);
      const bvid = extractBvid(body.bvid || body.url || body.input || '');
      if (!bvid) {
        send(res, 400, { ok: false, error: '无法识别 BV 号，请粘贴完整的 B站链接或 BV 号' });
        return;
      }
      const alias = String(body.alias || '').trim().slice(0, 50);
      const existing = data.videos[bvid];
      if (existing) {
        // 已存在：更新名称并强制刷新
        try {
          const v = await refreshOne(bvid, { force: true, alias: alias || existing.alias });
          send(res, 200, { ok: true, video: v || existing, existed: true });
        } catch (e) {
          send(res, 200, { ok: true, video: data.videos[bvid] || existing, existed: true, refreshError: e.message });
        }
        return;
      }
      if (Object.keys(data.videos).length >= MAX_VIDEOS) {
        send(res, 400, { ok: false, error: '最多跟踪 ' + MAX_VIDEOS + ' 个视频' });
        return;
      }
      try {
        const v = await refreshOne(bvid, { force: true, create: true, alias: alias });
        send(res, 200, { ok: true, video: v, existed: false });
      } catch (e) {
        send(res, 502, { ok: false, error: e.message });
      }
      return;
    }

    if (pathname === '/api/videos' && method === 'DELETE') {
      if (!authorize(req, res)) return;
      const bvid = extractBvid(reqUrl.searchParams.get('bvid'));
      if (!bvid) {
        send(res, 400, { ok: false, error: '缺少或无法识别 bvid 参数' });
        return;
      }
      if (!data.videos[bvid]) {
        send(res, 404, { ok: false, error: '该视频不在跟踪列表' });
        return;
      }
      delete data.videos[bvid];
      saveData();
      send(res, 200, { ok: true, removed: bvid });
      return;
    }

    if (pathname === '/api/refresh' && method === 'POST') {
      if (!authorize(req, res)) return;
      const results = await refreshAll(true);
      send(res, 200, { ok: true, results: results });
      return;
    }

    if (pathname.startsWith('/api/')) {
      send(res, 404, { ok: false, error: '接口不存在' });
      return;
    }

    // 静态页面
    if (method === 'GET' || method === 'HEAD') {
      serveStatic(req, res, pathname);
      return;
    }

    send(res, 405, { ok: false, error: 'Method Not Allowed' });
  } catch (e) {
    if (!e.status) console.error('[请求异常]', method, pathname, e);
    if (!res.headersSent) send(res, e.status || 500, { ok: false, error: e.status ? e.message : '服务器内部错误' });
  }
});

server.listen(PORT, HOST, () => {
  console.log('B站播放量统计服务已启动: http://' + HOST + ':' + PORT);
  // 启动（包括被平台唤醒）后立即检查是否需要补抓，而不是干等第一个周期
  setTimeout(() => refreshIfStale('服务启动'), 3000);
});

setInterval(() => {
  refreshIfStale('定时检查');
  const now = Date.now();
  for (const [ip, rec] of authFails) {
    if (now - rec.first >= AUTH_WINDOW) authFails.delete(ip);
  }
}, MINUTE);
