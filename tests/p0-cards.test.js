'use strict';
/**
 * P0 集成测试：确认卡 → 运行卡 → 结果卡 在同一条会话消息里进化。
 * 直接驱动真实的 api.js（不起独立进程），用临时 data 目录隔离，不碰真实数据。
 */
process.env.ECOM_TEST = '1';

const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { loadConfig } = require('../server/config');
const { Store } = require('../server/store');
const { loadSkills } = require('../server/skills');
const { loadAgents } = require('../server/agents');
const { createApi } = require('../server/api');
const confirmations = require('../server/confirmations');
const runs = require('../server/runs');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ecom-p0-itest-'));
const cfg = loadConfig();
cfg.root = tmp; // 隔离 data/workspace，技能目录仍用真实的

const store = new Store(cfg.root);
const skills = loadSkills(cfg.skillsDirs);
const agents = loadAgents(cfg.skillsDirs);
const mcp = { defs: () => [] }; // 本测试不碰 MCP
const api = createApi({ cfg, store, skills, agents, mcp });

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: Boolean(cond) });
  console.log('  ' + (cond ? 'PASS' : 'FAIL') + '  ' + name + (cond ? '' : '  <- ' + detail));
}

// 起一个真实 http 服务器，用 api.handle 处理
function startServer() {
  return new Promise((resolve) => {
    const srv = http.createServer(async (req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      const handled = await api.handle(req, res, url);
      if (!handled) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end('{"ok":false}');
      }
    });
    srv.listen(0, '127.0.0.1', () => resolve({ srv, port: srv.address().port }));
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const skill = skills.find((s) => s.id === 'listing-writer');
  check('技能 listing-writer 已加载', Boolean(skill), 'skillsDirs=' + JSON.stringify(cfg.skillsDirs));

  // 1) 建会话 + 写一条确认卡（模拟 agent.js 写 uiAssistant.card 后的结果）
  const session = store.newSession(null);
  const rec = confirmations.create({
    kind: 'run_skill',
    skillId: 'listing-writer',
    skillTitle: skill.title,
    index: 0,
    label: '① 校验并导出 Listing Excel',
    reason: '集成测试',
    params: { input: 'p0-nonexistent.json' },
    sessionId: session.id,
  });
  session.ui.push({
    id: 'm-itest1',
    role: 'assistant',
    text: '确认卡已发',
    files: [],
    createdAt: Date.now(),
    card: {
      kind: 'confirm',
      id: rec.id,
      skillId: 'listing-writer',
      skillTitle: skill.title,
      index: 0,
      label: '① 校验并导出 Listing Excel',
      reason: '集成测试',
    },
  });
  store.saveSession(session);

  const { srv, port } = await startServer();

  // 2) 点确认运行 → /api/skill/start
  const r0 = await fetch(`http://127.0.0.1:${port}/api/skill/start`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ confirmId: rec.id, sessionId: session.id }),
  });
  const started = await r0.json();
  check('启动返回 ok', started.ok === true, JSON.stringify(started));

  // 3) 运行中：同一张卡应变成 kind=run，条数不变
  const s1 = store.getSession(session.id);
  const runMsg = s1.ui.find((m) => m.card && m.card.runId === started.runId);
  check('确认卡就地变成运行卡', Boolean(runMsg && runMsg.card.kind === 'run'), JSON.stringify(s1.ui.map((m) => m.card && m.card.kind)));
  check('ui 条数没增加', s1.ui.length === 1, 'ui.length=' + s1.ui.length);

  // 4) 等跑完（listing 没草稿会快速失败）
  let st = null;
  for (let i = 0; i < 30; i += 1) {
    st = runs.state(started.runId, 0);
    if (st.status !== 'running') break;
    await sleep(500);
  }
  check('运行已结束', st && st.status !== 'running', st && st.status);

  // 5) 结束后：同一张卡变成 result，仍只有一条
  const s2 = store.getSession(session.id);
  const resultMsg = s2.ui.find((m) => m.card && m.card.runId === started.runId);
  check('同一张卡就地变成结果卡', Boolean(resultMsg && resultMsg.card.kind === 'result'), JSON.stringify(resultMsg && resultMsg.card));
  check('ui 条数仍是 1', s2.ui.length === 1, 'ui.length=' + s2.ui.length);
  check('不再有 session.messages 字段', !('messages' in s2), JSON.stringify(Object.keys(s2)));

  // 6) params 从确认记录一路传到脚本（脚本报错里应出现我们传的 input 路径）
  const output = (st.lines || []).map((l) => l.text).join('\n');
  check('params 传到了脚本', output.includes('p0-nonexistent.json'), output.slice(-200));

  srv.close();
  const failed = results.filter((r) => !r.ok).length;
  console.log('\n通过 ' + (results.length - failed) + ' / ' + results.length + ' 项');
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  process.exit(failed ? 1 : 0);
})().catch((err) => {
  console.error('测试异常：', err);
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  process.exit(1);
});
