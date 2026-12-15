/* B站播放量统计 —— 前端逻辑 */
(function () {
  'use strict';

  var PWD_KEY = 'bili_view_pwd';
  var HOUR = 3600000;
  var DAY = 24 * HOUR;
  var TZ_OFFSET = 8 * HOUR; // 自然日统一按北京时间划分，与服务端一致
  var MAX_BRACKET = 24 * HOUR; // 插值时，0 点前后两条快照最多相隔 24 小时，再长视为断档，不估算
  var EST_SPAN = 2 * HOUR; // 前后快照相隔超过 2 小时，标记为「含断档估算」
  var GAP_DASH = 6 * HOUR; // 趋势图里相邻快照超过 6 小时画虚线
  var CHART_H = 210;
  var COLS = 13;
  var COLORS = { pink: '#fb7299', up: '#d4380d', down: '#389e0d', blue: '#23ade5', grid: '#eef0f3', axis: '#9ca3af', none: '#d1d5db' };
  var FONT = '11px -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif';
  var state = { videos: [], filter: 'all', customMin: '', customMax: '', expanded: null, justExpanded: false, chartRange: 30 };

  // 管理密码只存在当前标签页（sessionStorage，关闭即失效）；顺带清理旧版存在 localStorage 的密码
  try { localStorage.removeItem(PWD_KEY); } catch (e) {}
  var pwd = '';
  try { pwd = sessionStorage.getItem(PWD_KEY) || ''; } catch (e) {}
  function savePwd(v) {
    pwd = v || '';
    try {
      if (pwd) sessionStorage.setItem(PWD_KEY, pwd);
      else sessionStorage.removeItem(PWD_KEY);
    } catch (e) {}
  }

  function $(id) { return document.getElementById(id); }

  function escapeHtml(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  // 封面统一走 https，避免 https 页面加载 http 图片被拦截
  function coverUrl(pic) {
    if (!pic) return '';
    if (pic.indexOf('//') === 0) pic = 'https:' + pic;
    pic = pic.replace(/^http:/, 'https:');
    // B站原图有 1000+ 像素宽，列表里只要缩略图：用图床自带的裁剪参数，加载快很多
    if (/\.hdslb\.com\//.test(pic) && pic.indexOf('@') < 0) pic += '@176w_100h_1c.webp';
    return pic;
  }

  function fmtFull(n) { return Math.round(Number(n) || 0).toLocaleString('en-US'); }
  function fmtPct(n, digits) { return n === null || n === undefined ? '—' : n.toFixed(digits == null ? 1 : digits) + '%'; }
  function fmtRate(n) { return n === null || n === undefined ? '—' : n.toFixed(1); }
  function signed(n) { return (n > 0 ? '+' : '') + fmtFull(n); }
  function durText(ms) {
    if (ms < HOUR) return Math.round(ms / 60000) + ' 分钟';
    if (ms < 2 * DAY) return (ms / HOUR).toFixed(1) + ' 小时';
    return (ms / DAY).toFixed(1) + ' 天';
  }

  function latestView(v) {
    var h = v.history || [];
    return h.length ? (h[h.length - 1].view || 0) : 0;
  }
  function latestSnap(v) {
    var h = v.history || [];
    return h.length ? h[h.length - 1] : {};
  }
  function findVideo(bvid) {
    for (var i = 0; i < state.videos.length; i++) if (state.videos[i].bvid === bvid) return state.videos[i];
    return null;
  }

  // ---------------- 日期（北京时间） ----------------
  function pad2(n) { return (n < 10 ? '0' : '') + n; }
  // 补零的 YYYY-MM-DD：字符串排序即时间顺序
  function dayKey(t) {
    var d = new Date(t + TZ_OFFSET);
    return d.getUTCFullYear() + '-' + pad2(d.getUTCMonth() + 1) + '-' + pad2(d.getUTCDate());
  }
  function dayNum(t) { return Math.floor((t + TZ_OFFSET) / DAY); } // 北京时间第几天
  function dayStart(n) { return n * DAY - TZ_OFFSET; } // 这一天北京时间 0 点的时间戳
  function keyOfDay(n) { return dayKey(dayStart(n)); }
  function fmtClock(t) {
    var d = new Date(t + TZ_OFFSET);
    return pad2(d.getUTCMonth() + 1) + '-' + pad2(d.getUTCDate()) + ' ' + pad2(d.getUTCHours()) + ':' + pad2(d.getUTCMinutes());
  }

  // ---------------- 快照插值 ----------------
  function historyOf(v) {
    var h = v.history || [];
    for (var i = 1; i < h.length; i++) {
      if (h[i].t < h[i - 1].t) return h.slice().sort(function (a, b) { return a.t - b.t; });
    }
    return h;
  }
  // 第一个 t >= T 的下标
  function lowerBound(arr, T) {
    var lo = 0, hi = arr.length;
    while (lo < hi) {
      var m = (lo + hi) >> 1;
      if (arr[m].t < T) lo = m + 1; else hi = m;
    }
    return lo;
  }
  // 时刻 T 的播放量：用前后两条快照按时间比例插值。拿不到（T 在记录范围外或前后相隔太久）返回 null
  function valueAt(h, T) {
    var i = lowerBound(h, T);
    if (i < h.length && h[i].t === T) return { v: h[i].view, est: false };
    if (i === 0 || i === h.length) return null;
    var a = h[i - 1], b = h[i], span = b.t - a.t;
    if (span > MAX_BRACKET) return null;
    return { v: a.view + (b.view - a.view) * (T - a.t) / span, est: span > EST_SPAN };
  }
  // 逐日涨幅：北京时间当天 0 点到次日 0 点的差。最后一项是今天（进行中，用最新快照收尾）
  function dailyGains(h, now) {
    var out = [];
    if (!h.length) return out;
    var cur = h[h.length - 1].view;
    var today = dayNum(now);
    var first = Math.min(dayNum(h[0].t), today);
    var s = valueAt(h, dayStart(first));
    for (var n = first; n <= today; n++) {
      var d = { key: keyOfDay(n), open: null, gain: null, est: false, approx: false, partial: n === today };
      if (n < today) {
        var e = valueAt(h, dayStart(n + 1));
        if (s && e) { d.open = s.v; d.gain = Math.round(e.v - s.v); d.est = s.est || e.est; }
        s = e;
      } else {
        var o = s;
        if (!o) {
          // 0 点前后断档太久无法插值，退回用今天第一条快照
          var j = lowerBound(h, dayStart(n));
          if (j < h.length) { o = { v: h[j].view, est: true }; d.approx = true; }
        }
        if (o) { d.open = o.v; d.gain = Math.round(cur - o.v); d.est = o.est; }
      }
      out.push(d);
    }
    return out;
  }
  // 7 日均线：窗口内至少 3 天完整数据才画
  function movingAvg(days) {
    return days.map(function (d, i) {
      var sum = 0, c = 0;
      for (var k = Math.max(0, i - 6); k <= i; k++) {
        var x = days[k];
        if (!x.partial && x.gain !== null) { sum += x.gain; c++; }
      }
      return c >= 3 ? sum / c : null;
    });
  }
  function rate(n, view) { return view > 0 ? (Number(n) || 0) / view * 100 : null; }

  // ---------------- 指标计算 ----------------
  function computeStats(v, maxView) {
    var h = historyOf(v);
    if (!h.length) return null;
    var now = Date.now();
    var last = h[h.length - 1];
    var cur = last.view;
    var days = dailyGains(h, now);
    var td = days[days.length - 1];
    var yd = days.length >= 2 ? days[days.length - 2] : null;

    // 近1小时涨幅：最新快照在 1 小时内，且基准快照距今不超过 2 小时（否则视为断档）
    var oneHourAgo = now - HOUR;
    var hourGain = null;
    if (last.t >= oneHourAgo) {
      var baseSnap = null;
      for (var j = h.length - 1; j >= 0; j--) {
        if (h[j].t <= oneHourAgo) { baseSnap = h[j]; break; }
      }
      if (baseSnap) {
        if (now - baseSnap.t <= 2 * HOUR) hourGain = cur - baseSnap.view;
      } else if (h.length > 1) {
        hourGain = cur - h[0].view; // 所有快照都在 1 小时内（刚开始记录）
      }
    }

    // 近7日均涨：今天之前 7 个自然日里有完整数据的那几天取平均
    var recent = days.slice(-8, -1).filter(function (d) { return d.gain !== null; });
    var avg7 = recent.length ? recent.reduce(function (a, d) { return a + d.gain; }, 0) / recent.length : null;

    var todayGain = td.gain;
    var vsToday = (avg7 !== null && todayGain !== null) ? (avg7 - todayGain) : null;

    return {
      cur: cur,
      todayOpen: td.open === null ? null : Math.round(td.open),
      todayApprox: td.approx,
      todayGain: todayGain,
      todayEst: td.est,
      yesterdayGain: yd ? yd.gain : null,
      yesterdayEst: yd ? yd.est : false,
      hourGain: hourGain,
      avg7: avg7,
      avg7Days: recent.length,
      vsToday: vsToday,
      gap: maxView > cur ? (maxView - cur) : null, // null = 自己就是第一
      rates: { like: rate(last.like, cur), coin: rate(last.coin, cur), favorite: rate(last.favorite, cur) }
    };
  }

  // 全部视频的播放量名次（并列同名次），不受筛选影响，与 TOP1、距第一口径一致
  function globalRanks(videos) {
    var arr = videos.map(function (v) { return { bvid: v.bvid, view: latestView(v) }; })
      .sort(function (a, b) { return b.view - a.view; });
    var ranks = {};
    arr.forEach(function (x, i) {
      ranks[x.bvid] = (i > 0 && x.view === arr[i - 1].view) ? ranks[arr[i - 1].bvid] : i + 1;
    });
    return ranks;
  }

  // 播放量类数值（完整数字，title 是口径说明）
  function numSpan(n, main, title) {
    var cls = 'cell-num' + (main ? ' main' : '');
    if (n === null || n === undefined) return '<span class="' + cls + '">—</span>';
    return '<span class="' + cls + '"' + (title ? ' title="' + escapeHtml(title) + '"' : '') + '>' + fmtFull(n) + '</span>';
  }
  // 涨幅类数值（完整数字，正负红绿）
  function gainSpan(n, title) {
    if (n === null || n === undefined) return '<span class="gain zero" title="' + escapeHtml(title ? title + '：数据不足' : '数据不足，系统持续记录后自动生成') + '">—</span>';
    n = Math.round(n);
    var cls = n > 0 ? 'pos' : (n < 0 ? 'neg' : 'zero');
    return '<span class="gain ' + cls + '"' + (title ? ' title="' + escapeHtml(title) + '"' : '') + '>' + signed(n) + '</span>';
  }

  // ---------------- 筛选 ----------------
  function filteredList() {
    var f = state.filter;
    var min = -Infinity, max = Infinity;
    if (f === 'qian') { min = 1000; max = 9999; }
    else if (f === 'wan') { min = 10000; max = 999999; }
    else if (f === 'baiwan') { min = 1000000; max = Infinity; }
    else if (f === 'custom') {
      min = (state.customMin !== '' && !isNaN(state.customMin)) ? Number(state.customMin) : -Infinity;
      max = (state.customMax !== '' && !isNaN(state.customMax)) ? Number(state.customMax) : Infinity;
    }
    return state.videos.filter(function (v) {
      var cur = latestView(v);
      return cur >= min && cur <= max;
    });
  }

  function rowHtml(v, st, rank, maxView) {
    var snap = latestSnap(v);
    var alias = v.alias || v.title || v.bvid;
    var biliTitle = v.alias ? (v.title || '') : '';
    var link = 'https://www.bilibili.com/video/' + encodeURIComponent(v.bvid);
    var isTop = rank === 1 && maxView > 0;
    var dash = '<span class="gain zero">—</span>';
    var cls = (isTop ? 'top-row' : '') + (state.expanded === v.bvid ? ' expanded' : '');
    var rateCell = '—', rateTitle = '';
    if (st) {
      rateCell = fmtRate(st.rates.like) + ' / ' + fmtRate(st.rates.coin) + ' / ' + fmtRate(st.rates.favorite);
      rateTitle = '点赞率 ' + fmtPct(st.rates.like, 2) + '，投币率 ' + fmtPct(st.rates.coin, 2) + '，收藏率 ' + fmtPct(st.rates.favorite, 2) + '（都是除以播放量）';
    }
    return '<tr data-bvid="' + escapeHtml(v.bvid) + '" class="' + cls.trim() + '" title="点击查看趋势">' +
      '<td class="cell-rank">' + rank + '</td>' +
      '<td class="cell-name">' +
        '<a href="' + link + '" target="_blank" rel="noopener"><img class="cover-thumb" src="' + escapeHtml(coverUrl(v.cover)) + '" loading="lazy" referrerpolicy="no-referrer" alt=""></a>' +
        '<div class="name-text">' +
          '<div class="alias">' + escapeHtml(alias) + (isTop ? '<span class="badge-1">TOP1</span>' : '') + '</div>' +
          (biliTitle ? '<div class="bili-title" title="' + escapeHtml(biliTitle) + '">' + escapeHtml(biliTitle) + '</div>' : '') +
          '<div class="up">' + escapeHtml(v.owner || '') + '</div>' +
        '</div>' +
      '</td>' +
      '<td data-label="今日初始">' + (st ? numSpan(st.todayOpen, false, st.todayApprox ? '今日第一条快照（0 点前后断档太久，无法插值）' : '北京时间 0 点播放量（插值估算）') : '<span class="cell-num">—</span>') + '</td>' +
      '<td data-label="今日收盘">' + (st ? numSpan(st.cur, true, '最新一条快照的播放量') : '<span class="cell-num main">—</span>') + '</td>' +
      '<td data-label="今日涨幅">' + (st ? gainSpan(st.todayGain, '今日收盘 − 今日初始' + (st.todayEst ? '（含断档估算）' : '')) : dash) + '</td>' +
      '<td data-label="昨日涨幅">' + (st ? gainSpan(st.yesterdayGain, '昨天 0 点到今天 0 点' + (st.yesterdayEst ? '（含断档估算）' : '')) : dash) + '</td>' +
      '<td data-label="近1小时">' + (st ? gainSpan(st.hourGain, '最近 1 小时涨幅') : dash) + '</td>' +
      '<td data-label="近7日均涨">' + (st ? gainSpan(st.avg7, '近 7 天平均每日涨幅（基于 ' + st.avg7Days + ' 天完整数据）') : dash) + '</td>' +
      '<td data-label="较今日">' + (st ? gainSpan(st.vsToday, '近7日均涨 − 今日涨幅（今日未结束时仅供参考）') : dash) + '</td>' +
      '<td class="cell-gap" data-label="距第一">' + (st && st.gap !== null ? fmtFull(st.gap) : '—') + '</td>' +
      '<td class="cell-meta td-wide" data-label="赞 / 弹幕"><span class="pair"><span>👍 ' + fmtFull(snap.like || 0) + '</span><span>💬 ' + fmtFull(snap.danmaku || 0) + '</span></span></td>' +
      '<td class="cell-meta td-wide" data-label="赞/币/藏率 %" title="' + escapeHtml(rateTitle) + '">' + rateCell + '</td>' +
      '<td class="cell-ops"><div class="ops"><a class="link-btn" href="' + link + '" target="_blank" rel="noopener">去B站</a><button class="del-btn" data-del="' + escapeHtml(v.bvid) + '">删除</button></div></td>' +
    '</tr>';
  }

  function render() {
    var ranks = globalRanks(state.videos);
    var maxView = 0;
    state.videos.forEach(function (x) { var lv = latestView(x); if (lv > maxView) maxView = lv; });
    if (state.expanded && !findVideo(state.expanded)) state.expanded = null;
    var list = filteredList().slice().sort(function (a, b) { return latestView(b) - latestView(a); });
    var tbody = $('tbody');
    var empty = $('empty');
    $('countLabel').textContent = '共 ' + state.videos.length + ' 个视频';

    if (list.length === 0) {
      tbody.innerHTML = '';
      empty.style.display = 'block';
      empty.querySelector('.tip').textContent =
        state.videos.length === 0
          ? '还没有追踪任何视频，点击右上角「添加追踪」开始'
          : '当前筛选条件下没有匹配的视频';
      return;
    }
    empty.style.display = 'none';

    var html = [], hasDetail = false;
    list.forEach(function (v) {
      html.push(rowHtml(v, computeStats(v, maxView), ranks[v.bvid], maxView));
      if (v.bvid === state.expanded) { html.push(detailRowHtml(v)); hasDetail = true; }
    });
    tbody.innerHTML = html.join('');
    if (hasDetail) drawDetail();
  }

  // ---------------- 趋势图 ----------------
  function detailRowHtml(v) {
    var name = v.alias || v.title || v.bvid;
    var ranges = [[7, '近7天'], [30, '近30天'], [0, '全部']];
    function card(id, title, legend) {
      return '<div class="chart-card"><div class="chart-title">' + title + legend + '</div>' +
        '<div class="chart-wrap"><canvas id="' + id + '"></canvas><div class="chart-guide"></div><div class="chart-tip"></div></div></div>';
    }
    return '<tr class="detail-row"><td colspan="' + COLS + '"><div class="detail" id="detailBox">' +
      '<div class="detail-head"><div class="detail-title">📈 ' + escapeHtml(name) + ' · 趋势</div>' +
        '<div class="seg mini">' + ranges.map(function (r) {
          return '<button data-range="' + r[0] + '"' + (state.chartRange === r[0] ? ' class="active"' : '') + '>' + r[1] + '</button>';
        }).join('') + '</div>' +
        '<button class="btn" data-close="1">收起</button>' +
      '</div>' +
      '<div class="charts">' +
        card('chartView', '播放量', '<span class="lg"><i style="background:' + COLORS.pink + '"></i>累计播放</span><span class="lg">虚线 = 断档超过 6 小时</span>') +
        card('chartDaily', '每日涨幅', '<span class="lg"><i style="background:' + COLORS.up + '"></i>日涨幅</span><span class="lg"><i class="line" style="background:' + COLORS.blue + '"></i>7日均线</span><span class="lg">浅色 = 今天（进行中）</span>') +
      '</div>' +
      '<div class="detail-note">日涨幅 = 北京时间当天 0 点到次日 0 点的播放量差。0 点的播放量用前后两条快照按时间比例插值估算；前后相隔超过 24 小时视为断档，那天显示为灰色短线。7 日均线至少要有 3 天完整数据才显示。</div>' +
    '</div></td></tr>';
  }

  function setupCanvas(canvas, w, h) {
    var dpr = window.devicePixelRatio || 1;
    canvas.style.width = w + 'px';
    canvas.style.height = h + 'px';
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    var ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    ctx.font = FONT;
    return ctx;
  }

  function drawEmpty(ctx, w, h, text) {
    ctx.fillStyle = COLORS.axis;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, w / 2, h / 2);
  }

  function niceScale(min, max, count) {
    if (!(max > min)) { var d = Math.abs(min) * 0.05 || 1; min -= d; max += d; }
    var raw = (max - min) / count;
    var mag = Math.pow(10, Math.floor(Math.log(raw) / Math.LN10));
    var r = raw / mag;
    var step = (r <= 1 ? 1 : r <= 2 ? 2 : r <= 5 ? 5 : 10) * mag;
    var lo = Math.floor(min / step) * step, hi = Math.ceil(max / step) * step;
    var ticks = [];
    for (var v = lo; v <= hi + step / 2; v += step) ticks.push(Math.round(v / step) * step);
    return { lo: lo, hi: hi, step: step, ticks: ticks };
  }

  // 坐标轴数字：按刻度间隔决定小数位，避免出现两个相同的「24.8万」
  function fmtAxis(v, step) {
    var a = Math.abs(v), sign = v < 0 ? '-' : '';
    function dec(unit) { return Math.max(0, Math.min(3, Math.ceil(-Math.log(step / unit) / Math.LN10 - 1e-9))); }
    if (a >= 1e8) return sign + (a / 1e8).toFixed(dec(1e8)) + '亿';
    if (a >= 1e4) return sign + (a / 1e4).toFixed(dec(1e4)) + '万';
    return sign + Math.round(a);
  }

  function drawYAxis(ctx, sc, Y, P, w) {
    ctx.lineWidth = 1;
    ctx.setLineDash([]);
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    sc.ticks.forEach(function (v) {
      var y = Math.round(Y(v)) + 0.5;
      ctx.strokeStyle = COLORS.grid;
      ctx.beginPath(); ctx.moveTo(P.l, y); ctx.lineTo(w - P.r, y); ctx.stroke();
      ctx.fillStyle = COLORS.axis;
      ctx.fillText(fmtAxis(v, sc.step), P.l - 6, y);
    });
  }

  // 点太多时按像素分桶，每桶保留首、末、最小、最大四个点，形状不失真
  function downsample(pts, buckets) {
    if (pts.length <= buckets * 4) return pts;
    var t0 = pts[0].t, span = pts[pts.length - 1].t - t0 || 1, out = [], i = 0;
    for (var b = 0; b < buckets; b++) {
      var end = t0 + span * (b + 1) / buckets, first = null, last = null, mn = null, mx = null;
      while (i < pts.length && (pts[i].t <= end || b === buckets - 1)) {
        var p = pts[i++];
        if (!first) first = p;
        last = p;
        if (!mn || p.v < mn.v) mn = p;
        if (!mx || p.v > mx.v) mx = p;
      }
      if (!first) continue;
      [first, mn, mx, last].sort(function (a, c) { return a.t - c.t; }).forEach(function (q) {
        if (out[out.length - 1] !== q) out.push(q);
      });
    }
    return out;
  }

  function drawLineChart(canvas, pts) {
    var W = Math.max(200, canvas.parentNode.clientWidth), H = CHART_H;
    var ctx = setupCanvas(canvas, W, H);
    var P = { l: 60, r: 14, t: 12, b: 26 }, pw = W - P.l - P.r, ph = H - P.t - P.b;
    canvas._hit = null;
    if (pts.length < 2) { drawEmpty(ctx, W, H, '这段时间的记录不足两条'); return; }
    var t0 = pts[0].t, t1 = pts[pts.length - 1].t, span = t1 - t0 || 1;
    var vmin = Infinity, vmax = -Infinity;
    pts.forEach(function (p) { if (p.v < vmin) vmin = p.v; if (p.v > vmax) vmax = p.v; });
    var sc = niceScale(vmin, vmax, 4);
    function X(t) { return P.l + (t - t0) / span * pw; }
    function Y(v) { return P.t + ph - (v - sc.lo) / (sc.hi - sc.lo) * ph; }
    drawYAxis(ctx, sc, Y, P, W);

    // x 轴标签
    var n = Math.max(2, Math.floor(pw / 100));
    ctx.fillStyle = COLORS.axis;
    ctx.textBaseline = 'top';
    for (var i = 0; i <= n; i++) {
      var t = t0 + span * i / n;
      ctx.textAlign = i === 0 ? 'left' : (i === n ? 'right' : 'center');
      ctx.fillText(span <= 3 * DAY ? fmtClock(t) : fmtClock(t).slice(0, 5), X(t), H - P.b + 8);
    }

    var draw = downsample(pts, Math.max(20, Math.floor(pw / 8)));
    // 面积
    var grad = ctx.createLinearGradient(0, P.t, 0, P.t + ph);
    grad.addColorStop(0, 'rgba(251,114,153,0.20)');
    grad.addColorStop(1, 'rgba(251,114,153,0)');
    ctx.beginPath();
    ctx.moveTo(X(draw[0].t), P.t + ph);
    draw.forEach(function (p) { ctx.lineTo(X(p.t), Y(p.v)); });
    ctx.lineTo(X(draw[draw.length - 1].t), P.t + ph);
    ctx.closePath();
    ctx.fillStyle = grad;
    ctx.fill();
    // 折线，断档段画虚线
    ctx.strokeStyle = COLORS.pink;
    ctx.lineWidth = 2;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    var dashed = null;
    for (var k = 1; k < draw.length; k++) {
      var a = draw[k - 1], b = draw[k], gap = b.t - a.t > GAP_DASH;
      if (gap !== dashed) {
        if (dashed !== null) ctx.stroke();
        ctx.setLineDash(gap ? [5, 5] : []);
        ctx.beginPath();
        ctx.moveTo(X(a.t), Y(a.v));
        dashed = gap;
      }
      ctx.lineTo(X(b.t), Y(b.v));
    }
    ctx.stroke();
    ctx.setLineDash([]);
    var lp = draw[draw.length - 1];
    ctx.beginPath(); ctx.arc(X(lp.t), Y(lp.v), 3.5, 0, Math.PI * 2);
    ctx.fillStyle = '#fff'; ctx.fill(); ctx.stroke();

    canvas._hit = { kind: 'line', pts: pts, t0: t0, span: span, P: P, pw: pw, X: X, Y: Y };
  }

  function drawBarChart(canvas, days, ma) {
    var W = Math.max(200, canvas.parentNode.clientWidth), H = CHART_H;
    var ctx = setupCanvas(canvas, W, H);
    var P = { l: 60, r: 14, t: 12, b: 26 }, pw = W - P.l - P.r, ph = H - P.t - P.b;
    canvas._hit = null;
    var vals = [];
    days.forEach(function (d) { if (d.gain !== null) vals.push(d.gain); });
    ma.forEach(function (m) { if (m !== null) vals.push(m); });
    if (!days.length || !vals.length) { drawEmpty(ctx, W, H, '还没有可用的日涨幅数据'); return; }
    var sc = niceScale(Math.min.apply(null, vals.concat(0)), Math.max.apply(null, vals.concat(0)), 4);
    function Y(v) { return P.t + ph - (v - sc.lo) / (sc.hi - sc.lo) * ph; }
    drawYAxis(ctx, sc, Y, P, W);
    var n = days.length, slot = pw / n, bw = Math.max(2, Math.min(26, slot * 0.62));
    function CX(i) { return P.l + slot * (i + 0.5); }
    var y0 = Y(0);

    days.forEach(function (d, i) {
      if (d.gain === null) {
        ctx.fillStyle = COLORS.none;
        ctx.fillRect(CX(i) - bw / 2, y0 - 1, bw, 2);
        return;
      }
      var y = Y(d.gain);
      ctx.globalAlpha = d.partial ? 0.4 : (d.est ? 0.7 : 1);
      ctx.fillStyle = d.gain >= 0 ? COLORS.up : COLORS.down;
      ctx.fillRect(CX(i) - bw / 2, Math.min(y, y0), bw, Math.max(1, Math.abs(y0 - y)));
      ctx.globalAlpha = 1;
    });
    ctx.strokeStyle = '#c9cdd4';
    ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(P.l, Math.round(y0) + 0.5); ctx.lineTo(W - P.r, Math.round(y0) + 0.5); ctx.stroke();

    // 7 日均线
    ctx.strokeStyle = COLORS.blue;
    ctx.fillStyle = COLORS.blue;
    ctx.lineWidth = 2;
    var started = false;
    ctx.beginPath();
    ma.forEach(function (m, i) {
      if (m === null) { started = false; return; }
      if (!started) { ctx.moveTo(CX(i), Y(m)); started = true; } else ctx.lineTo(CX(i), Y(m));
    });
    ctx.stroke();
    ma.forEach(function (m, i) {
      if (m === null) return;
      ctx.beginPath(); ctx.arc(CX(i), Y(m), 2, 0, Math.PI * 2); ctx.fill();
    });

    // x 轴标签：从今天往前隔几天标一个
    var every = Math.max(1, Math.ceil(46 / slot));
    ctx.fillStyle = COLORS.axis;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    for (var i = n - 1; i >= 0; i -= every) ctx.fillText(days[i].key.slice(5), CX(i), H - P.b + 8);

    canvas._hit = { kind: 'bar', days: days, ma: ma, P: P, slot: slot, n: n, CX: CX };
  }

  function lineTip(hit, x) {
    var pts = hit.pts;
    var t = hit.t0 + (x - hit.P.l) / hit.pw * hit.span;
    var i = lowerBound(pts, t), j = i;
    if (i >= pts.length) j = pts.length - 1;
    else if (i > 0 && t - pts[i - 1].t < pts[i].t - t) j = i - 1;
    var p = pts[j], prev = pts[j - 1];
    var html = fmtClock(p.t) + '<br>播放 <b>' + fmtFull(p.v) + '</b>';
    if (prev) html += '<br>较上一条 ' + signed(p.v - prev.v) + '（间隔 ' + durText(p.t - prev.t) + '）';
    return { x: hit.X(p.t), html: html };
  }

  function barTip(hit, x) {
    var i = Math.floor((x - hit.P.l) / hit.slot);
    if (i < 0 || i >= hit.n) return null;
    var d = hit.days[i], m = hit.ma[i];
    var html = d.key + (d.partial ? '（今天，进行中）' : '') + '<br>' +
      (d.gain === null ? '没有完整数据（断档）' : '日涨幅 <b>' + signed(d.gain) + '</b>' + (d.est ? '（含断档估算）' : '') + (d.approx ? '（从今天第一条快照算起）' : ''));
    if (m !== null) html += '<br>7日均线 ' + signed(Math.round(m));
    return { x: hit.CX(i), html: html };
  }

  function bindTip(canvas) {
    var wrap = canvas.parentNode, tip = wrap.querySelector('.chart-tip'), guide = wrap.querySelector('.chart-guide');
    function hide() { tip.style.display = 'none'; guide.style.display = 'none'; }
    function move(e) {
      var hit = canvas._hit;
      if (!hit) { hide(); return; }
      var rect = canvas.getBoundingClientRect();
      var x = e.clientX - rect.left;
      var info = hit.kind === 'line' ? lineTip(hit, x) : barTip(hit, x);
      if (!info) { hide(); return; }
      guide.style.display = 'block';
      guide.style.left = info.x + 'px';
      guide.style.top = hit.P.t + 'px';
      guide.style.height = (CHART_H - hit.P.t - hit.P.b) + 'px';
      tip.innerHTML = info.html;
      tip.style.display = 'block';
      var tw = tip.offsetWidth, left = info.x + 12;
      if (left + tw > rect.width - 4) left = info.x - tw - 12;
      tip.style.left = Math.max(4, left) + 'px';
      tip.style.top = hit.P.t + 'px';
    }
    canvas.addEventListener('pointermove', move);
    canvas.addEventListener('pointerdown', move);
    canvas.addEventListener('pointerleave', hide);
  }

  function drawDetail() {
    var box = $('detailBox');
    var v = findVideo(state.expanded);
    if (!box || !v) return;
    var tableBox = document.querySelector('.table-box');
    if (tableBox) box.style.width = tableBox.clientWidth + 'px'; // 宽度跟随可视区域，表格横向滚动时图表不跟着跑
    var h = historyOf(v), now = Date.now();
    var cutoff = state.chartRange ? now - state.chartRange * DAY : -Infinity;
    var pts = h.filter(function (s) { return s.t >= cutoff; }).map(function (s) { return { t: s.t, v: s.view }; });
    var days = dailyGains(h, now);
    var ma = movingAvg(days);
    var start = state.chartRange ? Math.max(0, days.length - state.chartRange) : 0;
    drawLineChart($('chartView'), pts);
    drawBarChart($('chartDaily'), days.slice(start), ma.slice(start));
    bindTip($('chartView'));
    bindTip($('chartDaily'));
    if (state.justExpanded) {
      state.justExpanded = false;
      if (box.scrollIntoView) box.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
  }

  // ---------------- 通知 / Loading ----------------
  function showNotice(msg, isError) {
    var bar = $('noticeBar');
    bar.textContent = msg;
    bar.style.display = 'block';
    bar.className = 'bar' + (isError ? ' error' : '');
    clearTimeout(showNotice._t);
    showNotice._t = setTimeout(function () { bar.style.display = 'none'; }, 5000);
  }
  function showLoading(show) {
    $('mask').className = 'loading-mask' + (show ? ' show' : '');
  }

  // ---------------- 模态框 ----------------
  function openModal(id) { $(id).className = 'modal-mask show'; }
  function closeModal(id) { $(id).className = 'modal-mask'; }

  function promptPassword() {
    return new Promise(function (resolve, reject) {
      openModal('pwdMask');
      var input = $('pwdInput');
      input.value = '';
      input.focus();
      function cleanup() {
        $('pwdOk').removeEventListener('click', onOk);
        $('pwdCancel').removeEventListener('click', onCancel);
        input.removeEventListener('keydown', onEnter);
      }
      function onOk() {
        var v = input.value.trim();
        if (!v) { showNotice('请输入密码', true); return; }
        cleanup();
        closeModal('pwdMask');
        resolve(v);
      }
      function onCancel() {
        cleanup();
        closeModal('pwdMask');
        reject(new Error('cancel'));
      }
      function onEnter(e) { if (e.key === 'Enter') onOk(); }
      $('pwdOk').addEventListener('click', onOk);
      $('pwdCancel').addEventListener('click', onCancel);
      input.addEventListener('keydown', onEnter);
    });
  }

  async function ensurePwd() {
    if (pwd) return pwd;
    var v = await promptPassword();
    savePwd(v);
    return v;
  }

  function readJson(r) { return r.json().catch(function () { return {}; }); }

  // 鉴权类错误统一处理；返回 true 表示已处理
  function handleAuthError(r, d) {
    if (r.status === 401) { savePwd(''); showNotice('密码错误，请重试', true); return true; }
    if (r.status === 429 || r.status === 503) { showNotice(d.error || '暂时无法操作，请稍后再试', true); return true; }
    return false;
  }

  // ---------------- 数据操作 ----------------
  var pollTimer = null, pollCount = 0;
  function loadVideos() {
    return fetch('/api/videos', { cache: 'no-store' }).then(readJson).then(function (d) {
      if (d.ok) { state.videos = d.videos || []; render(); }
      // 服务端正在补抓（比如刚被唤醒），过几秒自动再拉一次最新数据
      clearTimeout(pollTimer);
      if (d.refreshing && pollCount < 6) { pollCount++; pollTimer = setTimeout(loadVideos, 5000); }
      else pollCount = 0;
      return d;
    });
  }

  async function refreshAll() {
    try { await ensurePwd(); } catch (e) { return; }
    showLoading(true);
    try {
      var r = await fetch('/api/refresh', { method: 'POST', headers: { 'x-password': pwd } });
      var d = await readJson(r);
      showLoading(false);
      if (handleAuthError(r, d)) return;
      if (d.ok) {
        var ok = (d.results || []).filter(function (x) { return x.ok; }).length;
        showNotice('刷新完成：成功 ' + ok + ' / ' + (d.results || []).length, ok === 0);
      } else {
        showNotice(d.error || '刷新失败', true);
      }
      await loadVideos();
    } catch (e) {
      showLoading(false);
      showNotice('刷新失败：' + e.message, true);
    }
  }

  async function submitAdd() {
    var input = $('addInput').value.trim();
    if (!input) { showNotice('请填写视频链接或 BV 号', true); return; }
    var alias = $('addAlias').value.trim();
    var pwdVal = $('addPwd').value;
    if (!pwdVal) { showNotice('请输入管理密码', true); $('addPwd').focus(); return; }

    showLoading(true);
    try {
      var r = await fetch('/api/videos', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-password': pwdVal },
        body: JSON.stringify({ input: input, alias: alias })
      });
      var d = await readJson(r);
      showLoading(false);
      if (r.status === 401) {
        savePwd('');
        $('addPwd').value = '';
        showNotice('密码错误，请重新输入', true);
        $('addPwd').focus();
        return;
      }
      if (handleAuthError(r, d)) return;
      if (d.ok) {
        savePwd(pwdVal);
        var video = d.video || {};
        var name = video.alias || video.title || video.bvid || '';
        showNotice('已' + (d.existed ? '更新' : '添加') + '：《' + name + '》' + (d.refreshError ? '（刷新失败：' + d.refreshError + '）' : ''), !!d.refreshError);
        closeModal('addMask');
        $('addInput').value = ''; $('addAlias').value = ''; $('addPwd').value = '';
        await loadVideos();
      } else {
        showNotice(d.error || '添加失败', true);
      }
    } catch (e) {
      showLoading(false);
      showNotice('添加失败：' + e.message, true);
    }
  }

  async function removeVideo(bvid) {
    if (!confirm('确定不再跟踪该视频吗？历史记录也会一并删除。')) return;
    try { await ensurePwd(); } catch (e) { return; }
    showLoading(true);
    try {
      var r = await fetch('/api/videos?bvid=' + encodeURIComponent(bvid), {
        method: 'DELETE',
        headers: { 'x-password': pwd }
      });
      var d = await readJson(r);
      showLoading(false);
      if (handleAuthError(r, d)) return;
      if (d.ok) { showNotice('已删除'); await loadVideos(); }
      else showNotice(d.error || '删除失败', true);
    } catch (e) {
      showLoading(false);
      showNotice('删除失败：' + e.message, true);
    }
  }

  // ---------------- 事件绑定 ----------------
  $('addBtn').addEventListener('click', function () {
    openModal('addMask');
    if (pwd && !$('addPwd').value) $('addPwd').value = pwd;
    $('addInput').focus();
  });
  $('addCancel').addEventListener('click', function () { closeModal('addMask'); });
  $('addSubmit').addEventListener('click', submitAdd);
  $('addInput').addEventListener('keydown', function (e) { if (e.key === 'Enter') submitAdd(); });
  $('addAlias').addEventListener('keydown', function (e) { if (e.key === 'Enter') submitAdd(); });
  $('addPwd').addEventListener('keydown', function (e) { if (e.key === 'Enter') submitAdd(); });
  $('refreshBtn').addEventListener('click', refreshAll);
  $('tbody').addEventListener('click', function (e) {
    var t = e.target;
    if (!t || !t.closest) return;
    var del = t.getAttribute && t.getAttribute('data-del');
    if (del) { removeVideo(del); return; }
    var rangeBtn = t.closest('[data-range]');
    if (rangeBtn) { state.chartRange = Number(rangeBtn.getAttribute('data-range')); render(); return; }
    if (t.closest('[data-close]')) { state.expanded = null; render(); return; }
    if (t.closest('a') || t.closest('button') || t.closest('.detail-row')) return;
    var tr = t.closest('tr[data-bvid]');
    if (!tr) return;
    var bvid = tr.getAttribute('data-bvid');
    state.expanded = state.expanded === bvid ? null : bvid;
    state.justExpanded = !!state.expanded;
    render();
  });
  // 封面加载失败就隐藏（error 事件不冒泡，用捕获阶段统一处理）
  $('tbody').addEventListener('error', function (e) {
    if (e.target && e.target.tagName === 'IMG') e.target.style.display = 'none';
  }, true);

  var resizeTimer = null;
  window.addEventListener('resize', function () {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(function () { if (state.expanded) drawDetail(); }, 200);
  });

  $('filterSeg').addEventListener('click', function (e) {
    var btn = e.target.closest('button');
    if (!btn) return;
    state.filter = btn.getAttribute('data-filter');
    var btns = $('filterSeg').querySelectorAll('button');
    btns.forEach(function (b) { b.classList.toggle('active', b === btn); });
    $('customBox').className = 'custom' + (state.filter === 'custom' ? ' show' : '');
    render();
  });
  function onCustomInput() {
    state.customMin = $('customMin').value;
    state.customMax = $('customMax').value;
    render();
  }
  $('customMin').addEventListener('input', onCustomInput);
  $('customMax').addEventListener('input', onCustomInput);

  $('addMask').addEventListener('click', function (e) { if (e.target === this) closeModal('addMask'); });
  $('pwdMask').addEventListener('click', function (e) { if (e.target === this) closeModal('pwdMask'); });

  // 供本地测试脚本调用的纯计算函数（不含任何数据或密码）
  window.BVT_INTERNALS = { valueAt: valueAt, dailyGains: dailyGains, movingAvg: movingAvg, computeStats: computeStats, niceScale: niceScale, fmtAxis: fmtAxis, dayKey: dayKey };

  // 页面加载不带密码强制刷新：服务端会在数据过期时自动补抓，前端自动轮询拿结果
  loadVideos().catch(function (e) { showNotice('加载失败：' + e.message, true); });
})();
