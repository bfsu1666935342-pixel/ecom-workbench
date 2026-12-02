'use strict';
/**
 * 验证：助手回复在生成过程中就落库（切走再回来能看到已生成的部分）。
 * 用 monkey-patch 的 llm 模拟慢速流式输出，检查磁盘上的会话文件。
 */
process.env.ECOM_TEST = '1';

const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ecom-chat-persist-'));
const { Store } = require('../server/store');
const llm = require('../server/llm');
const { runTurn } = require('../server/agent');

const store = new Store(tmp);

// 模拟流式：分 5 段，每段间隔 200ms
let step = 0;
llm.streamChat = async (opts) => {
  const pieces = ['第一段。', '第二段。', '第三段。', '第四段。', '第五段。'];
  let text = '';
  for (const p of pieces) {
    await new Promise((r) => setTimeout(r, 200));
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

const cfg = {
  brand: '测试',
  apiBase: 'https://example.invalid',
  model: 'deepseek-flash',
  maxSteps: 3,
  apiUrl: '',
};

(async () => {
  const session = store.newSession(null);
  const sid = session.id;

  const turnPromise = runTurn({
    cfg,
    store,
    session,
    skill: null,
    agent: null,
    skills: [],
    text: '问一句话',
    files: [],
    options: { thinking: false, search: false, model: 'deepseek-flash' },
    apiKey: 'fake',
    signal: undefined,
    emit: () => {}, // 模拟“前端已断开”：emit 是空的，但回合仍应继续并落库
    mcp: null,
  });

  // 回合开始很快就落库了：用户消息 + 助手占位
  await new Promise((r) => setTimeout(r, 120));
  let disk = JSON.parse(fs.readFileSync(path.join(store.sessionDir, sid + '.json'), 'utf8'));
  const userMsg = disk.ui.find((m) => m.role === 'user');
  const asstMsg = disk.ui.find((m) => m.role === 'assistant');
  check('回合开始就写入了用户消息', Boolean(userMsg && userMsg.text === '问一句话'), JSON.stringify(disk.ui.map((m) => m.role)));
  check('回合开始就写入了助手占位', Boolean(asstMsg), JSON.stringify(disk.ui.map((m) => m.role)));

  // 流式进行到 ~600ms 时：磁盘上的助手文本应该已经有部分内容
  await new Promise((r) => setTimeout(r, 700));
  disk = JSON.parse(fs.readFileSync(path.join(store.sessionDir, sid + '.json'), 'utf8'));
  const partial = (disk.ui.find((m) => m.role === 'assistant') || {}).text || '';
  check('生成过程中就已落库部分内容', partial.length > 0, 'partial=' + JSON.stringify(partial));

  // 等回合结束
  await turnPromise;
  disk = JSON.parse(fs.readFileSync(path.join(store.sessionDir, sid + '.json'), 'utf8'));
  const final = (disk.ui.find((m) => m.role === 'assistant') || {}).text || '';
  check('结束后是完整回答', final === '第一段。第二段。第三段。第四段。第五段。', JSON.stringify(final));
  check('没有重复的助手消息', disk.ui.filter((m) => m.role === 'assistant').length === 1, JSON.stringify(disk.ui.map((m) => m.role)));

  fs.rmSync(tmp, { recursive: true, force: true });
  const failed = results.filter((r) => !r).length;
  console.log('\n通过 ' + (results.length - failed) + ' / ' + results.length + ' 项');
  process.exit(failed ? 1 : 0);
})().catch((err) => {
  console.error('异常：', err);
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  process.exit(1);
});
