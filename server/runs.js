'use strict';
/**
 * 服务端托管的技能运行。
 *
 * 为什么要有它：技能库那条路是「浏览器发起 → NDJSON 流」，浏览器一关就把子进程杀掉。
 * 对话里跑周报要 15 分钟，用户切走/刷新都不能断，所以运行状态必须放在服务端，
 * 前端靠轮询接回来。
 */
const { runCommand } = require('./run');

const MAX_LINES = 600;
const MAX_KEEP = 30; // 内存里最多留 30 次运行记录

const runs = new Map(); // id -> run
let seq = 0;

function push(run, item) {
  run.lines.push(item);
  if (run.lines.length > MAX_LINES) run.lines.splice(0, run.lines.length - MAX_LINES);
  run.updatedAt = Date.now();
}

/**
 * run.js 给的是「本次运行新产出的所有文件」，里面常混着一堆中间 json。
 * 结果卡只留人真正要打开的：html > xlsx > md > csv > pdf，最多 3 个，去重。
 */
const SHOW_EXT = ['.html', '.xlsx', '.md', '.csv', '.pdf', '.png'];
function pickOutputs(files) {
  const list = (files || [])
    .map((f) => (typeof f === 'string' ? f : f && (f.path || f.rel)))
    .filter(Boolean);
  const rank = (p) => {
    const i = SHOW_EXT.indexOf(require('path').extname(p).toLowerCase());
    return i === -1 ? 99 : i;
  };
  const seen = new Set();
  return list
    .filter((p) => {
      if (seen.has(p)) return false;
      seen.add(p);
      return rank(p) < 99;
    })
    .sort((a, b) => rank(a) - rank(b))
    .slice(0, 3);
}

function prune() {
  if (runs.size <= MAX_KEEP) return;
  const done = [...runs.values()]
    .filter((r) => r.status !== 'running')
    .sort((a, b) => a.updatedAt - b.updatedAt);
  while (runs.size > MAX_KEEP && done.length) {
    runs.delete(done.shift().id);
  }
}

/**
 * 启动一次运行。立刻返回 run 对象，不等跑完。
 * @returns {{id:string, skillId:string, index:number}}
 */
function start({ skill, index, params, workspace, dataDir, sessionId, label }) {
  const id = 'run-' + Date.now().toString(36) + '-' + (seq += 1);
  const run = {
    id,
    skillId: skill.id,
    skillTitle: skill.title || skill.id,
    commandLabel:
      label ||
      (skill.meta && skill.meta.commands && skill.meta.commands[index] && skill.meta.commands[index].label) ||
      '',
    index,
    sessionId: sessionId || null,
    status: 'running',
    startedAt: Date.now(),
    updatedAt: Date.now(),
    lines: [],
    output: '',
    files: [],
    error: null,
    child: null,
  };
  runs.set(id, run);

  runCommand({
    skill,
    index,
    params: params || {},
    workspace,
    dataDir,
    onData: (text, stream) => {
      const chunk = String(text || '');
      if (!chunk) return;
      run.lastOutputAt = Date.now();
      for (const line of chunk.split(/\r?\n/)) {
        if (line.trim()) push(run, { t: 'out', text: line.slice(0, 2000), stream: stream || 'stdout' });
      }
    },
    onChild: (child) => {
      run.child = child;
    },
  })
    .then((result) => {
      run.status = result && result.ok ? 'done' : 'error';
      run.result = Object.assign({ ok: false }, result || {});
      run.output = (result && result.output) || '';
      run.files = pickOutputs((result && result.files) || []);
      run.error = (result && result.error) || null;
      run.finishedAt = Date.now();
      run.child = null;
      if (typeof run.onFinish === 'function') {
        try {
          run.onFinish(run);
        } catch (err) {
          console.warn('[runs] onFinish 失败：' + (err && err.message));
        }
      }
      prune();
    })
    .catch((err) => {
      run.status = 'error';
      run.error = (err && err.message) || String(err);
      run.finishedAt = Date.now();
      run.child = null;
      prune();
    });

  // 看门狗：超过 idleMs 没有任何输出 → 判定超时并杀掉子进程，
  // 否则这条 run 会一直占着“正在运行”的锁，用户点确认卡永远被拒。
  const idleMs =
    Number((skill.meta && skill.meta.commands && skill.meta.commands[index] && skill.meta.commands[index].timeoutMs)) ||
    30 * 60 * 1000;
  run.lastOutputAt = Date.now();
  const watchdog = setInterval(() => {
    if (run.status !== 'running') {
      clearInterval(watchdog);
      return;
    }
    const idle = Date.now() - (run.lastOutputAt || run.startedAt);
    if (idle < idleMs + 5000) return;
    clearInterval(watchdog);
    run.status = 'error';
    run.error = '超过 ' + Math.round(idle / 60000) + ' 分钟没有输出，已判定超时（可以重新运行）';
    run.finishedAt = Date.now();
    if (run.child && run.child.pid) {
      try {
        require('child_process').execFile('taskkill', ['/pid', String(run.child.pid), '/t', '/f']);
      } catch {
        /* 忽略 */
      }
    }
    if (typeof run.onFinish === 'function') {
      try {
        run.onFinish(run);
      } catch {
        /* 忽略 */
      }
    }
    prune();
  }, 15000);
  if (watchdog.unref) watchdog.unref();

  return { id, skillId: skill.id, index };
}

/**
 * 清理「假运行」：run 状态还是 running，但子进程早就没了。
 * 这种会让技能一直回“正在运行”，用户永远点不进去。
 */
function reapStale() {
  let n = 0;
  for (const run of runs.values()) {
    if (run.status !== 'running') continue;
    const pid = run.child && run.child.pid;
    let alive = false;
    if (pid) {
      try {
        process.kill(pid, 0);
        alive = true;
      } catch {
        alive = false;
      }
    }
    // 没拿到 pid（脚本根本没起来）且已经过去 90 秒 → 判定假运行
    const age = Date.now() - (run.startedAt || 0);
    if (!alive && age > 90 * 1000) {
      run.status = 'error';
      run.error = '这次运行没有对应的进程在跑（可能被中断），已自动释放';
      run.finishedAt = Date.now();
      if (typeof run.onFinish === 'function') {
        try {
          run.onFinish(run);
        } catch {
          /* 忽略 */
        }
      }
      n += 1;
    }
  }
  if (n) console.warn('[runs] 释放了 ' + n + ' 个假运行');
  return n;
}

function get(id) {
  return runs.get(String(id || '')) || null;
}

function cancel(id) {
  const run = get(id);
  if (!run) return { ok: false, error: '找不到这次运行' };
  if (run.status !== 'running') return { ok: true, already: run.status };
  run.status = 'cancelled';
  run.finishedAt = Date.now();
  if (run.child && run.child.pid) {
    try {
      require('child_process').spawn('taskkill', ['/pid', String(run.child.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      });
    } catch {
      /* 杀不掉就算了 */
    }
  }
  push(run, { t: 'out', text: '已取消', stream: 'system' });
  return { ok: true };
}

/** 给前端轮询用：只回增量 */
function state(id, cursor = 0) {
  const run = get(id);
  if (!run) return { ok: false, error: '找不到这次运行' };
  const from = Math.max(0, Number(cursor) || 0);
  return {
    ok: true,
    id: run.id,
    skillId: run.skillId,
    commandLabel: run.commandLabel,
    status: run.status,
    cursor: run.lines.length,
    lines: run.lines.slice(from),
    startedAt: run.startedAt,
    finishedAt: run.finishedAt || null,
    error: run.error,
    result: run.status === 'running' ? null : run.result || null,
    files: run.status === 'running' ? [] : run.files || [],
  };
}

/** 服务重启时，把残留的 running 标记为中断，避免前端一直转圈 */
function markStale() {
  for (const run of runs.values()) {
    if (run.status === 'running') {
      run.status = 'error';
      run.error = '服务重启过，这次运行已中断';
    }
  }
}

module.exports = { start, get, cancel, state, markStale, reapStale, runs };
