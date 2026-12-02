'use strict';
/**
 * 会话并发回归测试。
 *
 * 核心断言：同一个会话在进程内只应该有一个对象。
 * 场景：助理回合很早读了一份副本，期间“点确认”改了会话并保存，
 *       回合结束时用它那份副本整体保存 —— 点确认写的东西不能丢。
 */
process.env.ECOM_TEST = '1';

const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ecom-cache-'));
const { Store } = require('../server/store');
const store = new Store(tmp);

const results = [];
function check(name, cond, detail) {
  results.push(Boolean(cond));
  console.log('  ' + (cond ? 'PASS' : 'FAIL') + '  ' + name + (cond ? '' : '  <- ' + detail));
}

// 1) 同一个 id 两次 getSession 必须是同一个对象
const s = store.newSession(null);
store.saveSession(s);
const a = store.getSession(s.id);
const b = store.getSession(s.id);
check('两次 getSession 返回同一对象', a === b, 'a===b=' + (a === b));

// 2) 通过 b 改的，a 应该能看到
b.title = '改过的标题';
check('一处修改另一处可见', a.title === '改过的标题', 'a.title=' + a.title);

// 3) 并发场景：回合（早读）与新写入（晚读）不互相覆盖
const sess = store.newSession(null);
store.saveSession(sess);

const turnCopy = store.getSession(sess.id);        // 模拟“助理回合开始时读的”
const writerCopy = store.getSession(sess.id);      // 模拟“点确认”时读的

// 晚写入：加一张运行卡并保存
writerCopy.ui.push({ id: 'm-run', role: 'assistant', text: '', files: [], createdAt: 1, card: { kind: 'run', runId: 'run-1' } });
store.saveSession(writerCopy);

// 回合结束：它自己也加了点东西后整体保存
turnCopy.ui.push({ id: 'm-turn', role: 'assistant', text: '回合结束', files: [], createdAt: 2 });
store.saveSession(turnCopy);

const disk = JSON.parse(fs.readFileSync(path.join(store.sessionDir, sess.id + '.json'), 'utf8'));
const hasRunCard = (disk.ui || []).some((m) => m.card && m.card.runId === 'run-1');
const hasTurnMsg = (disk.ui || []).some((m) => m.id === 'm-turn');
check('并发写入后运行卡还在', hasRunCard, 'ui cards=' + JSON.stringify((disk.ui || []).map((m) => (m.card ? m.card.kind : m.id))));
check('并发写入后回合的修改也在', hasTurnMsg, 'ui=' + JSON.stringify((disk.ui || []).map((m) => m.id)));

// 4) 删除后缓存也要清掉
store.deleteSession(sess.id);
check('删除后 getSession 返回 null', store.getSession(sess.id) === null, 'still cached');

fs.rmSync(tmp, { recursive: true, force: true });
const failed = results.filter((r) => !r).length;
console.log('\n通过 ' + (results.length - failed) + ' / ' + results.length + ' 项');
process.exit(failed ? 1 : 0);
