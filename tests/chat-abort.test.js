'use strict';
/**
 * 验证最关键的路径：客户端中途断线，服务端继续生成并把内容写盘。
 * 用真实 http + api.handle + 打补丁的 llm（慢速流式），中途 abort 请求。
 */
process.env.ECOM_TEST = '1';

const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ecom-abort-test-'));
const { Store } = require('../server/store');
const { loadConfig } = require('../server/config');
const { loadSkills } = require('../server/skills');
const { loadAgents } = require('../server/agents');
const { createApi } = require('../server/api');
const llm = require('../server/llm');

const cfg = loadConfig();
cfg.root = tmp;
const store = new Store(cfg.root);
const skills = loadSkills(cfg.skillsDirs);
const agents = loadAgents(cfg.skillsDirs);
const api = createApi({ cfg, store, skills, agents, mcp: { defs: () => [] } });

// 慢速流式：每 150ms 出一段，共 6 段
llm.streamChat = async (opts) => {
  const pieces = ['甲', '乙', '丙', '丁', '戊', '己'];
  let text = '';
  for (const p of pieces) {
    await new Promise((r) => setTimeout(r, 150));
    text += p;
    if (opts.onDelta) opts.onDelta(p);
  }
  return { text, reasoning: '', toolCalls: [], finishReason: 'stop', usage: { prompt_tokens: 1, completion_tokens: 1 } };
};

const results = [];
function check(name, cond, detail) {
  results.push(Boolean(cond));
  console.log('  ' + (cond ? 'PASS' : 'FAIL') + '  ' + name + (cond ? '' : '  <- ' + detail));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const srv = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const handled = await api.handle(req, res, url);
    if (!handled) {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;

  const session = store.newSession(null);
  store.saveSession(session); // 先落盘，handleChat 才会复用这个会话（否则会新建一个）
  const sid = session.id;

  const ctrl = new AbortController();
  const fetchPromise = fetch('http://127.0.0.1:' + port + '/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': 'fake' },
    body: JSON.stringify({ sessionId: sid, text: '测试断线', files: [], options: { thinking: false, search: false } }),
    signal: ctrl.signal,
  }).catch((e) => ({ aborted: true, err: e && e.name }));

  // 500ms 后（已生成几段）断开客户端连接
  await sleep(500);
  ctrl.abort();

  // 再等 2 秒，让服务端把这一轮跑完
  await sleep(2000);

  const disk = JSON.parse(fs.readFileSync(path.join(store.sessionDir, sid + '.json'), 'utf8'));
  const userMsg = disk.ui.find((m) => m.role === 'user');
  const asst = (disk.ui.find((m) => m.role === 'assistant') || {}).text || '';
  check('断线后用户消息仍在', Boolean(userMsg && userMsg.text === '测试断线'), JSON.stringify(disk.ui.map((m) => m.role)));
  check('断线后服务端跑完并写入完整回答', asst === '甲乙丙丁戊己', 'asst=' + JSON.stringify(asst));
  check('没有重复助手消息', disk.ui.filter((m) => m.role === 'assistant').length === 1, JSON.stringify(disk.ui.map((m) => m.role)));

  srv.close();
  await fetchPromise;
  fs.rmSync(tmp, { recursive: true, force: true });
  const failed = results.filter((r) => !r).length;
  console.log('\n通过 ' + (results.length - failed) + ' / ' + results.length + ' 项');
  process.exit(failed ? 1 : 0);
})().catch((err) => {
  console.error('异常：', err);
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  process.exit(1);
});
