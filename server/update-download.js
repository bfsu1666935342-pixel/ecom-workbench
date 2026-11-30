'use strict';

/* 带代理兜底的下载：直连不行就走本地代理（CONNECT 隧道 + TLS）。
   国内网络经常能访问 api.github.com，但 github.com 的二进制被掐，
   这时走 127.0.0.1:12450 这类本地代理就能通。 */

const http = require('http');
const https = require('https');
const tls = require('tls');

// GitHub 加速镜像：把 https://github.com/... 前面拼上这些前缀即可
const MIRROR_PREFIXES = [
  'https://ghfast.top/',
  'https://ghproxy.net/',
  'https://gh-proxy.com/',
  'https://mirror.ghproxy.com/',
];

const PROXY_CANDIDATES = [
  process.env.ECOM_UPDATE_PROXY,
  process.env.HTTPS_PROXY,
  process.env.https_proxy,
  process.env.HTTP_PROXY,
  process.env.http_proxy,
  'http://127.0.0.1:12450',
  'http://127.0.0.1:7890',
  'http://127.0.0.1:7897',
  'http://127.0.0.1:10809',
  'http://127.0.0.1:1080',
].filter(Boolean);

function parseProxy(str) {
  try {
    const u = new URL(str);
    return { host: u.hostname, port: Number(u.port) || 80 };
  } catch {
    return null;
  }
}

function connectProxy(proxy, host, port, timeoutMs) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: proxy.host,
      port: proxy.port,
      method: 'CONNECT',
      path: host + ':' + port,
      timeout: timeoutMs,
    });
    req.on('connect', (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        reject(new Error('代理拒绝 CONNECT：' + res.statusCode));
        return;
      }
      resolve(socket);
    });
    req.on('timeout', () => {
      req.destroy();
      reject(new Error('代理连接超时'));
    });
    req.on('error', reject);
    req.end();
  });
}

/* 通过代理发一次 GET，返回 {status, headers, body:Buffer} */
function proxyGet(proxy, url, timeoutMs, onProgress) {
  return new Promise(async (resolve, reject) => {
    let target;
    try {
      target = new URL(url);
    } catch {
      reject(new Error('地址不合法：' + url));
      return;
    }
    const port = Number(target.port) || 443;
    let socket;
    try {
      socket = await connectProxy(proxy, target.hostname, port, timeoutMs);
    } catch (err) {
      reject(err);
      return;
    }
    const t = tls.connect({ socket, servername: target.hostname }, () => {
      t.write(
        'GET ' + (target.pathname + target.search) + ' HTTP/1.1\r\n' +
          'Host: ' + target.hostname + '\r\n' +
          'User-Agent: ecom-workbench\r\n' +
          'Accept: */*\r\n' +
          'Accept-Encoding: identity\r\n' +
          'Connection: close\r\n\r\n'
      );
    });
    t.setTimeout(timeoutMs, () => {
      t.destroy();
      reject(new Error('代理响应超时'));
    });

    const chunks = [];
    let headerDone = false;
    let headerText = '';
    let received = 0;
    t.on('data', (d) => {
      if (headerDone) {
        chunks.push(d);
        received += d.length;
        if (onProgress) onProgress(received);
        return;
      }
      headerText += d.toString('latin1');
      const idx = headerText.indexOf('\r\n\r\n');
      if (idx >= 0) {
        headerDone = true;
        const body = Buffer.from(headerText.slice(idx + 4), 'latin1');
        chunks.push(body);
        headerText = headerText.slice(0, idx);
      }
    });
    t.on('error', reject);
    t.on('end', () => {
      const lines = headerText.split('\r\n');
      const status = Number((lines[0] || '').split(' ')[1]) || 0;
      const headers = {};
      for (const line of lines.slice(1)) {
        const i = line.indexOf(':');
        if (i > 0) headers[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
      }
      resolve({ status, headers, body: Buffer.concat(chunks) });
    });
  });
}

/* 直连下载（Node fetch），返回 Buffer 或抛错 */
async function direct(url, timeoutMs) {
  const resp = await fetch(url, {
    headers: { 'User-Agent': 'ecom-workbench' },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!resp.ok) throw new Error('HTTP ' + resp.status);
  return Buffer.from(await resp.arrayBuffer());
}

/**
 * 下载一个网址，自动在「直连」和「本地代理」之间切换。
 * 返回 { buffer, via: 'direct'|'proxy:port' }
 */
// 拉一段（Range）并限时，用来测速；返回 { bytes, total, ms }
async function probeFetch(target, timeoutMs) {
  const t0 = Date.now();
  const resp = await fetch(target, {
    headers: { 'User-Agent': 'ecom-workbench', Range: 'bytes=0-262143' },
    signal: AbortSignal.timeout(timeoutMs),
    redirect: 'follow',
  });
  if (!resp.ok && resp.status !== 206) throw new Error('HTTP ' + resp.status);
  const total = Number((resp.headers.get('content-range') || '').split('/')[1]) || 0;
  let bytes = 0;
  if (resp.body) {
    const reader = resp.body.getReader();
    while (bytes < 262144) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value ? value.length : 0;
    }
    try {
      await reader.cancel();
    } catch {
      /* 忽略 */
    }
  }
  return { bytes, total, ms: Math.max(1, Date.now() - t0) };
}

// 下载一段，从 start 开始；超过 stallMs 没有新数据就放弃（交给下一条路续传）
async function pullRange(target, start, onChunk, stallMs) {
  const headers = { 'User-Agent': 'ecom-workbench' };
  if (start > 0) headers.Range = 'bytes=' + start + '-';
  const resp = await fetch(target, { headers, redirect: 'follow' });
  if (!resp.ok && resp.status !== 206) throw new Error('HTTP ' + resp.status);
  // 服务器不支持 Range（回了 200）→ 从头来，之前的字节作废
  const ranged = resp.status === 206;
  if (resp.body) {
    const reader = resp.body.getReader();
    for (;;) {
      const timer = setTimeout(() => {
        try {
          reader.cancel();
        } catch {
          /* 忽略 */
        }
      }, stallMs);
      let chunk;
      try {
        chunk = await reader.read();
      } finally {
        clearTimeout(timer);
      }
      if (chunk.done) break;
      if (chunk.value && chunk.value.length) onChunk(chunk.value);
    }
  }
  return { ranged, total: Number(resp.headers.get('content-length')) || 0 };
}

async function downloadAny(url, opts = {}) {
  const timeoutMs = opts.timeoutMs || 120000;
  const preferProxy = Boolean(opts.preferProxy);
  const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : () => {};
  const errors = [];

  // 1) 候选：镜像 + 直连 + 代理（代理放最后，它只能整包下，不能续传）
  const httpCandidates = [
    ...MIRROR_PREFIXES.map((prefix) => ({
      label: '镜像 ' + prefix.replace('https://', '').replace(/\/$/, ''),
      kind: 'mirror',
      url: prefix + url,
    })),
    { label: '直连', kind: 'direct', url },
  ];
  const proxyCandidates = PROXY_CANDIDATES.map(parseProxy)
    .filter(Boolean)
    .map((proxy) => ({ label: '代理 ' + proxy.port, kind: 'proxy', proxy }));

  // 2) 测速：每条拉 256KB，短的超时，谁快谁先上
  const measured = await Promise.all(
    httpCandidates.map(async (cand) => {
      try {
        const r = await probeFetch(cand.url, 4000);
        if (r.bytes < 8192) throw new Error('拿不到数据');
        return { ...cand, speed: r.bytes / r.ms, total: r.total };
      } catch (err) {
        return { ...cand, speed: 0, error: err.message };
      }
    }),
  );
  const usable = measured.filter((c) => c.speed > 0).sort((a, b) => b.speed - a.speed);
  const dead = measured.filter((c) => c.speed === 0);
  for (const d of dead) errors.push(d.label + '：' + (d.error || '测速失败'));

  const order = preferProxy === false ? [...usable, ...proxyCandidates] : [...usable, ...proxyCandidates];
  if (!order.length) throw new Error('下载失败（' + errors.slice(0, 4).join('；') + '）');

  // 3) 下载：按速度顺序尝试，断了就换下一条，已下的字节保留（Range 续传）
  const parts = [];
  let have = 0;
  let total = usable[0] && usable[0].total ? usable[0].total : 0;
  let via = '';

  for (const cand of order) {
    if (have && total && have >= total) break;
    if (cand.kind === 'proxy') {
      // 代理：整包下载，只在还没有任何字节时用
      if (have > 0) continue;
      try {
        const body = await tryProxyStream(cand.proxy, url, timeoutMs);
        parts.push(body);
        have += body.length;
        via = 'proxy:' + cand.proxy.port;
        onProgress(have, Math.max(have, total));
        break;
      } catch (err) {
        errors.push(cand.label + '：' + err.message);
        continue;
      }
    }
    try {
      const before = have;
      const res = await pullRange(
        cand.url,
        have,
        (chunk) => {
          parts.push(chunk);
          have += chunk.length;
          onProgress(have, Math.max(total, have));
        },
        15000,
      );
      if (!res.ranged && before > 0) {
        // 这条不支持续传：把之前的部分丢掉重来
        parts.length = 0;
        have = 0;
        throw new Error('不支持续传');
      }
      if (res.total && !total) total = res.total + before;
      if (!via) via = cand.label;
      if (!total || have >= total) break;
    } catch (err) {
      errors.push(cand.label + '：' + err.message);
      // 换下一条，have 保留
    }
  }

  if (!parts.length) throw new Error('下载失败（' + errors.slice(0, 4).join('；') + '）');
  const buffer = Buffer.concat(parts);
  if (total && buffer.length < total) {
    throw new Error('下载不完整（' + buffer.length + '/' + total + ' 字节）');
  }
  return { buffer, via: via || order[0].label, measured: measured.map((m) => m.label + ' ' + Math.round((m.speed || 0) / 1024) + 'KB/s') };
}

// 代理整包下载（不支持 Range）
async function tryProxyStream(proxy, url, timeoutMs) {
  let target = url;
  for (let hop = 0; hop < 5; hop += 1) {
    const res = await proxyGet(proxy, target, timeoutMs);
    if (res.status >= 300 && res.status < 400 && res.headers.location) {
      target = new URL(res.headers.location, target).toString();
      continue;
    }
    if (res.status !== 200) throw new Error('代理 HTTP ' + res.status);
    return res.body;
  }
  throw new Error('代理重定向太多');
}

module.exports = { downloadAny, proxyGet, PROXY_CANDIDATES, MIRROR_PREFIXES };
