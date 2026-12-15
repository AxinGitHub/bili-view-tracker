'use strict';
/**
 * 部署前把线上最新数据合并回本地部署目录，并把代码复制过去。
 * 适用于「部署时用本地目录整体覆盖线上（包括 data.json）」的托管平台。
 *
 * 用法：node tools/sync-deploy.js [部署目录]
 * 配置：tools/config.local.json（trackerUrl、deployDir），或环境变量 TRACKER_URL / DEPLOY_DIR
 *
 *  1. 部署目录整体备份到同级的 <目录名>.bak-时间戳
 *  2. 拉取线上 /api/videos，与部署目录、源码目录的 data.json 按快照时间合并（视频列表以线上为准）
 *  3. 合并后的 data.json 写回两个目录
 *  4. 代码文件和 .env 从源码目录复制到部署目录
 */
const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const { loadConfig, apiUrl, CONFIG_HINT } = require('./config');

// 源码目录：兼容「代码在 bili-view-tracker/ 子目录」和「代码在仓库根目录」两种布局
const NESTED = path.resolve(__dirname, '../bili-view-tracker');
const SRC = fs.existsSync(path.join(NESTED, 'server.js')) ? NESTED : path.resolve(__dirname, '..');
const FILES = ['server.js', 'package.json', '.env.example', 'public/index.html', 'public/app.js'];

function get(url) {
  return new Promise((resolve, reject) => {
    const lib = url.startsWith('https:') ? https : http;
    const req = lib.get(url, { timeout: 30000, headers: { 'Cache-Control': 'no-cache' } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        if (res.statusCode !== 200) return reject(new Error('线上返回 HTTP ' + res.statusCode));
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch (e) {
          reject(new Error('线上数据解析失败'));
        }
      });
    });
    req.on('timeout', () => req.destroy(new Error('请求线上超时')));
    req.on('error', reject);
  });
}

function readJson(f) {
  try {
    return JSON.parse(fs.readFileSync(f, 'utf8'));
  } catch (e) {
    return null;
  }
}

function atomicWrite(f, content, mode) {
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const tmp = f + '.tmp';
  fs.writeFileSync(tmp, content, mode ? { mode } : undefined);
  fs.renameSync(tmp, f);
}

function sha(f) {
  return crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex').slice(0, 12);
}

function validSnap(s) {
  return s && typeof s.t === 'number' && typeof s.view === 'number';
}

(async () => {
  const cfg = loadConfig();
  if (!cfg.trackerUrl) throw new Error('没有配置站点地址：' + CONFIG_HINT);
  const dstArg = process.argv[2] || cfg.deployDir;
  if (!dstArg) throw new Error('没有指定部署目录：' + CONFIG_HINT);
  const DST = path.resolve(dstArg);
  if (!fs.existsSync(path.join(DST, 'server.js'))) throw new Error('部署目录不对（找不到 server.js）：' + DST);
  if (DST === SRC) throw new Error('部署目录不能是源码目录');

  // 1. 备份
  const ts = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 16).replace(/[-:T]/g, '');
  const bak = DST + '.bak-' + ts;
  fs.cpSync(DST, bak, { recursive: true });
  console.log('[备份] ' + bak);

  // 2. 合并数据
  const online = await get(apiUrl(cfg.trackerUrl, '/api/videos'));
  if (!online.ok || !Array.isArray(online.videos)) throw new Error('线上数据格式不对');
  const sources = [readJson(path.join(DST, 'data.json')), readJson(path.join(SRC, 'data.json'))].filter(Boolean);
  const merged = { buvid3: sources.map((s) => s.buvid3).find(Boolean) || '', videos: {} };
  let latest = 0;
  for (const v of online.videos) {
    const byT = new Map();
    let base = {};
    for (const s of sources) {
      const lv = (s.videos || {})[v.bvid];
      if (!lv) continue;
      base = Object.assign(base, lv);
      (lv.history || []).filter(validSnap).forEach((x) => byT.set(x.t, x));
    }
    (v.history || []).filter(validSnap).forEach((x) => byT.set(x.t, x));
    const history = Array.from(byT.values()).sort((a, b) => a.t - b.t);
    merged.videos[v.bvid] = Object.assign({}, base, v, { history });
    const lt = history.length ? history[history.length - 1].t : 0;
    if (lt > latest) latest = lt;
    console.log('[数据] ' + v.bvid + ' 线上 ' + (v.history || []).length + ' 条 -> 合并后 ' + history.length + ' 条');
  }
  if (latest) merged.lastRefreshAt = latest;
  const json = JSON.stringify(merged, null, 2);
  atomicWrite(path.join(DST, 'data.json'), json);
  atomicWrite(path.join(SRC, 'data.json'), json);
  console.log('[数据] 视频 ' + online.videos.length + ' 个，最新快照（北京）' + new Date(latest + 8 * 3600e3).toISOString().slice(0, 19).replace('T', ' '));

  // 3. 复制代码
  for (const f of FILES) {
    atomicWrite(path.join(DST, f), fs.readFileSync(path.join(SRC, f)));
    console.log('[代码] ' + f + ' ' + (sha(path.join(SRC, f)) === sha(path.join(DST, f)) ? '一致' : '不一致！'));
  }
  const envSrc = path.join(SRC, '.env');
  if (fs.existsSync(envSrc)) {
    atomicWrite(path.join(DST, '.env'), fs.readFileSync(envSrc), 0o600);
    fs.chmodSync(path.join(DST, '.env'), 0o600);
    console.log('[配置] .env 已复制（内容不打印）');
  } else {
    console.log('[配置] 源码目录没有 .env，管理接口上线后会返回 503！');
  }
  console.log('[完成] 现在可以重新部署了');
})().catch((e) => {
  console.error('[失败] ' + e.message);
  process.exit(1);
});
