'use strict';
/**
 * P0 集成测试：确认卡 → 运行卡 → 结果卡 在同一条会话消息里进化。
 * 直接驱动真实的 api.js（不起独立进程），用临时 data 目录隔离，不碰真实数据。
 *
 * 技能用临时造的 fixture，不依赖 ecom-skills 里的任何真实技能，
 * 这样删/改真实技能不会让这个测试挂掉。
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

// --- 造一个最小技能：命令会把收到的参数打印出来，然后以 1 退出（方便测失败路径）
const fixtureRoot = path.join(tmp, 'test-skills');
const fixtureDir = path.join(fixtureRoot, 'fixture-cards');
fs.mkdirSync(path.join(fixtureDir, 'scripts'), { recursive: true });
fs.writeFileSync(path.join(fixtureDir, 'skill.json'), JSON.stringify({
  id: 'fixture-cards',
  title: '卡片测试技能',
  group: '测试',
  tagline: '测试用',
  commands: [
    {
      label: '① 跑一下',
      run: ['scripts\\probe.cmd', '--input', '{input}'],
      desc: '测试用命令',
      timeoutMs: 20000,
      params: [{ key: 'input', label: '输入', required: false }],
    },
  ],
}, null, 2), 'utf8');
// 技能必须带 SKILL.md 才会被 loadSkills 加载
fs.writeFileSync(path.join(fixtureDir, 'SKILL.md'),
  '---\nname: fixture-cards\ndescription: 集成测试用的假技能\n---\n\n# 卡片测试技能\n\n只用来测卡片生命周期，不要给它派活。\n', 'utf8');
fs.writeFileSync(path.join(fixtureDir, 'scripts', 'probe.js'),
  "const a = process.argv.slice(2).join(' ');\nconsole.log('PROBE_ARGS=' + a);\nprocess.exit(1);\n", 'utf8');
// run 的第一项必须是技能目录里的脚本文件（不能写 node）
fs.writeFileSync(path.join(fixtureDir, 'scripts', 'probe.cmd'),
  '@echo off\r\nnode "%~dp0probe.js" %*\r\nexit /b %errorlevel%\r\n', 'utf8');

const cfg = loadConfig();
cfg.root = tmp; // 隔离 data/workspace

const store = new Store(cfg.root);
const skills = loadSkills([fixtureRoot].concat(cfg.skillsDirs));
const agents = loadAgents(cfg.skillsDirs);
const mcp = { defs: () => [] };
const api = createApi({ cfg, store, skills, agents, mcp });

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: Boolean(cond) });
  console.log('  ' + (cond ? 'PASS' : 'FAIL') + '  ' + name + (cond ? '' : '  <- ' + detail));
}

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
  const skill = skills.find((s) => s.id === 'fixture-cards');
  check('fixture 技能已加载', Boolean(skill), 'skills=' + skills.map((s) => s.id).slice(0, 5).join(','));

  const session = store.newSession(null);
  const rec = confirmations.create({
    kind: 'run_skill',
    skillId: 'fixture-cards',
    skillTitle: skill.title,
    index: 0,
    label: '① 跑一下',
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
      skillId: 'fixture-cards',
      skillTitle: skill.title,
      index: 0,
      label: '① 跑一下',
      reason: '集成测试',
    },
  });
  store.saveSession(session);

  const { srv, port } = await startServer();

  // 点确认运行
  const r0 = await fetch(`http://127.0.0.1:${port}/api/skill/start`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ confirmId: rec.id, sessionId: session.id }),
  });
  const started = await r0.json();
  check('启动返回 ok', started.ok === true, JSON.stringify(started));

  // 运行中：同一张卡变成 kind=run，条数不变
  const s1 = store.getSession(session.id);
  const runMsg = s1.ui.find((m) => m.card && m.card.runId === started.runId);
  check('确认卡就地变成运行卡', Boolean(runMsg && runMsg.card.kind === 'run'), JSON.stringify(s1.ui.map((m) => m.card && m.card.kind)));
  check('ui 条数没增加', s1.ui.length === 1, 'ui.length=' + s1.ui.length);

  // 等跑完
  let st = null;
  for (let i = 0; i < 40; i += 1) {
    st = runs.state(started.runId, 0);
    if (st.status !== 'running') break;
    await sleep(250);
  }
  check('运行已结束', st && st.status !== 'running', st && st.status);

  // 结束后：同一张卡变成 result，仍只有一条
  const s2 = store.getSession(session.id);
  const resultMsg = s2.ui.find((m) => m.card && m.card.runId === started.runId);
  check('同一张卡就地变成结果卡', Boolean(resultMsg && resultMsg.card.kind === 'result'), JSON.stringify(resultMsg && resultMsg.card));
  check('ui 条数仍是 1', s2.ui.length === 1, 'ui.length=' + s2.ui.length);
  check('不再有 session.messages 字段', !('messages' in s2), JSON.stringify(Object.keys(s2)));

  // params 一路传到脚本
  const output = (st.lines || []).map((l) => l.text).join('\n');
  check('params 传到了脚本', output.includes('p0-nonexistent.json'), output.slice(-200));

  // 运行结果要进模型上下文（否则模型看不到失败，不会自己改）
  const apiMsgs = (s2.api || []).filter((m) => typeof m.content === 'string' && m.content.includes('[系统通知]'));
  check('运行结果进了模型上下文', apiMsgs.length === 1, 'api 通知条数=' + apiMsgs.length);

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
