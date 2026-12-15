'use strict';
/**
 * 检查线上播放量快照有没有断档。
 * 用法：node tools/check-gaps.js [小时数，默认 24] [断档阈值分钟，默认 45]
 * 站点地址：tools/config.local.json 的 trackerUrl，或环境变量 TRACKER_URL
 */
const http = require('http');
const https = require('https');
const { loadConfig, apiUrl, CONFIG_HINT } = require('./config');

const cfg = loadConfig();
if (!cfg.trackerUrl) {
  console.error('没有配置站点地址：' + CONFIG_HINT);
  process.exit(1);
}
const API = apiUrl(cfg.trackerUrl, '/api/videos');
const HOURS = Number(process.argv[2]) || 24;
const GAP_MIN = Number(process.argv[3]) || 45;
const fmt = (t) => new Date(t + 8 * 3600e3).toISOString().slice(5, 16).replace('T', ' ');

(API.startsWith('https:') ? https : http).get(API, { timeout: 30000 }, (res) => {
  const chunks = [];
  res.on('data', (c) => chunks.push(c));
  res.on('end', () => {
    let d;
    try {
      d = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch (e) {
      console.error('线上数据解析失败，HTTP ' + res.statusCode);
      process.exit(1);
    }
    const now = Date.now();
    const since = now - HOURS * 3600e3;
    // 用所有视频快照时间的并集判断「那一轮有没有抓」
    const times = new Set();
    for (const v of d.videos || []) for (const s of v.history || []) if (s.t >= since) times.add(Math.round(s.t / 60000));
    const rounds = Array.from(times).sort((a, b) => a - b).map((m) => m * 60000);
    console.log('视频 ' + (d.videos || []).length + ' 个；最近 ' + HOURS + ' 小时抓取 ' + rounds.length + ' 轮（北京时间）');
    if (!rounds.length) {
      console.log('!!! 这段时间一次都没抓');
      process.exit(2);
    }
    const pts = [since].concat(rounds, [now]);
    const gaps = [];
    for (let i = 1; i < pts.length; i++) {
      const g = (pts[i] - pts[i - 1]) / 60000;
      if (g > GAP_MIN) gaps.push([pts[i - 1], pts[i], g]);
    }
    console.log('最早 ' + fmt(rounds[0]) + '，最新 ' + fmt(rounds[rounds.length - 1]) + '，距今 ' + Math.round((now - rounds[rounds.length - 1]) / 60000) + ' 分钟');
    if (!gaps.length) console.log('没有超过 ' + GAP_MIN + ' 分钟的断档 ✅');
    else {
      console.log('超过 ' + GAP_MIN + ' 分钟的断档 ' + gaps.length + ' 处：');
      gaps.forEach(([a, b, g]) => console.log('  ' + fmt(a) + ' → ' + fmt(b) + '  ' + Math.round(g) + ' 分钟'));
    }
  });
}).on('timeout', function () {
  this.destroy(new Error('请求超时'));
}).on('error', (e) => {
  console.error('请求失败: ' + e.message);
  process.exit(1);
});
