'use strict';
/**
 * 工具脚本的配置：站点地址、部署目录。
 * 优先读环境变量 TRACKER_URL / DEPLOY_DIR，其次读 tools/config.local.json（不入库）。
 * 模板见 tools/config.example.json。
 */
const fs = require('fs');
const path = require('path');

function loadConfig() {
  let file = {};
  const f = path.join(__dirname, 'config.local.json');
  if (fs.existsSync(f)) {
    try {
      file = JSON.parse(fs.readFileSync(f, 'utf8'));
    } catch (e) {
      throw new Error('tools/config.local.json 不是合法的 JSON');
    }
  }
  return {
    trackerUrl: process.env.TRACKER_URL || file.trackerUrl || '',
    deployDir: process.env.DEPLOY_DIR || file.deployDir || '',
  };
}

// 站点地址可以带查询参数（例如托管平台的访问码），拼接口地址时原样保留
function apiUrl(base, p) {
  const u = new URL(base);
  const out = new URL(p, u.origin);
  u.searchParams.forEach((v, k) => out.searchParams.set(k, v));
  return out.toString();
}

const CONFIG_HINT = '复制 tools/config.example.json 为 tools/config.local.json 并填写，或设置环境变量 TRACKER_URL / DEPLOY_DIR';

module.exports = { loadConfig, apiUrl, CONFIG_HINT };
