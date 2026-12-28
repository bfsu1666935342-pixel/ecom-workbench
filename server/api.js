'use strict';

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const llm = require('./llm');
const { runTurn } = require('./agent');
const { commandList, runCommand } = require('./run');
const { readConfig, saveConfig, configFiles } = require('./skillconfig');
const proposals = require('./proposals');
const confirmations = require('./confirmations');
const runs = require('./runs');
  const { Knowledge, CATEGORIES, SOURCES } = require('./knowledge');
  const kbxlsx = require('./kbxlsx');
  let knowledge = null;
function kb(store) {
  if (!knowledge) knowledge = new Knowledge(store.dataDir);
  return knowledge;
}

/** run.js 返回的 files 是相对路径字符串数组，统一成 {path,name} */
function toFileRef(f) {
  if (!f) return null;
  if (typeof f === 'string') {
    return { path: f, name: f.split('/').pop() };
  }
  const p = f.path || f.rel || '';
  return { path: p, name: f.name || p.split('/').pop() };
}
const updater = require('./update');
const {
  sendJson,
  readJsonBody,
  readBody,
  safeFileName,
  inside,
  mimeFor,
  formatBytes,
} = require('./util');

function createApi(ctx) {
  const { cfg, store, skills, agents, mcp } = ctx;
  const busy = new Set();
// 正在跑的对话轮次：关掉页面也继续跑，回来能看到进度或结果
const chatRuns = new Map(); // sessionId -> { startedAt, phase, preview, status, detached }
const cancelled = new Set();
const chatAborts = new Map(); // sessionId -> AbortController（只给显式取消用）
let shopsCache = null; // 领星店铺列表缓存（10 分钟）
const spusCache = new Map(); // 按店铺列 SPU 的缓存（10 分钟）

  function skillById(id) {
    return skills.find((s) => s.id === id) || null;
  }

  function agentById(id) {
    return (agents || []).find((a) => a.id === id) || null;
  }

  function publicAgent(a) {
    return {
      id: a.id,
      role: a.role,
      avatar: a.avatar || '',
      title: a.title,
      icon: a.icon,
      order: a.order,
      tagline: a.tagline,
      description: a.description,
      skills: a.skills,
      defaultSkill: a.defaultSkill,
    };
  }

  function publicSkill(s) {
    return {
      id: s.id,
      title: s.title,
      icon: s.icon,
      group: s.group,
      order: s.order,
      tagline: s.tagline,
      description: s.description,
      starters: s.starters,
      sections: (s.meta && Array.isArray(s.meta.sections) && s.meta.sections) || [],
      howto: (s.meta && Array.isArray(s.meta.howto) && s.meta.howto) || [],
      fields: s.fields,
      featured: s.featured,
      runOnly: Boolean(s.runOnly),
      noRunCard: Boolean(s.meta && s.meta.noRunCard),
      configOnly: Boolean(s.meta && s.meta.configOnly),
      commands: commandList(s),
      configFiles: s.meta && Array.isArray(s.meta.configFiles) ? s.meta.configFiles : [],
      primaryOutput: s.meta && typeof s.meta.primaryOutput === 'string' ? s.meta.primaryOutput : '',
    };
  }

  function originAllowed(req, origin) {
    if (!origin) return true;
    if (/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(origin)) return true;

    const configured = String(process.env.ECOM_PUBLIC_ORIGIN || '').replace(/\/+$/, '');
    if (configured && origin === configured) return true;

    try {
      const parsed = new URL(origin);
      const host = String(req.headers['x-forwarded-host'] || req.headers.host || '')
        .split(',')[0]
        .trim();
      const proto = String(req.headers['x-forwarded-proto'] || (req.socket.encrypted ? 'https' : 'http'))
        .split(',')[0]
        .trim();
      return Boolean(host) && parsed.host === host && parsed.protocol === proto + ':';
    } catch {
      return false;
    }
  }

  async function handle(req, res, url) {
    const pathname = url.pathname;

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      const origin = req.headers.origin;
      const crossSite = req.headers['sec-fetch-site'] === 'cross-site';
      if (crossSite || !originAllowed(req, origin)) {
        sendJson(res, 403, { error: '跨站请求被拒绝' });
        return true;
      }
    }

    if (pathname === '/api/health') {
      sendJson(res, 200, { ok: true, version: cfg.version, brand: cfg.brand });
      return true;
    }

    if (pathname === '/api/bootstrap' && req.method === 'GET') {
      sendJson(res, 200, {
        brand: cfg.brand,
        brandEn: cfg.brandEn,
        tagline: cfg.tagline,
        version: cfg.version,
        model: cfg.model,
        workspace: store.workspace,
        skills: skills.map(publicSkill),
        agents: (agents || []).map(publicAgent),
        sessions: store.listSessions(),
        mcp: mcp.summary(),
      });
      return true;
    }

    if (pathname === '/api/mcp' && req.method === 'GET') {
      sendJson(res, 200, mcp.summary());
      return true;
    }

    if (pathname === '/api/mcp/save' && req.method === 'POST') {
      try {
        const body = await readJsonBody(req, 1024 * 1024);
        const server = mcp.save(body);
        sendJson(res, 200, { ok: true, server, summary: mcp.summary() });
      } catch (err) {
        sendJson(res, 400, { ok: false, error: friendlyError(err) });
      }
      return true;
    }

    if (pathname === '/api/mcp/test' && req.method === 'POST') {
      let id = '';
      try {
        const body = await readJsonBody(req, 1024 * 1024);
        id = String(body.id || '');
        const server = await mcp.test(id);
        sendJson(res, 200, { ok: true, server, summary: mcp.summary() });
      } catch (err) {
        sendJson(res, 200, {
          ok: false,
          error: friendlyError(err),
          server: id ? mcp.get(id) : null,
          summary: mcp.summary(),
        });
      }
      return true;
    }

    if (pathname === '/api/mcp/remove' && req.method === 'POST') {
      try {
        const body = await readJsonBody(req, 1024 * 1024);
        const ok = mcp.remove(body.id);
        sendJson(res, ok ? 200 : 404, { ok, summary: mcp.summary() });
      } catch (err) {
        sendJson(res, 400, { ok: false, error: friendlyError(err) });
      }
      return true;
    }

    if (pathname === '/api/skills' && req.method === 'GET') {
      const id = url.searchParams.get('id');
      const skill = skillById(id);
      if (!skill) {
        sendJson(res, 404, { error: '技能不存在' });
        return true;
      }
      sendJson(res, 200, { ...publicSkill(skill), body: skill.body });
      return true;
    }

    // 员工头像：直接读 agents/<id>/avatar.*，只允许该员工目录内的文件
    if (pathname === '/api/agent/avatar' && req.method === 'GET') {
      const agent = agentById(url.searchParams.get('id') || '');
      if (!agent || !agent.avatar) {
        sendJson(res, 404, { error: '没有头像' });
        return true;
      }
      const dir = path.join(agent.source, 'agents', agent.dir);
      const abs = path.join(dir, agent.avatar);
      if (!inside(dir, abs) || !fs.existsSync(abs)) {
        sendJson(res, 404, { error: '没有头像' });
        return true;
      }
      res.writeHead(200, {
        'Content-Type': mimeFor(abs),
        'Cache-Control': 'no-cache',
        'X-Content-Type-Options': 'nosniff',
      });
      fs.createReadStream(abs).pipe(res);
      return true;
    }
    // 给员工增删技能（写回 agent.json，热重载会自动生效）
    if (pathname === '/api/agent/skills' && req.method === 'POST') {
      try {
        const body = await readJsonBody(req, 1024 * 1024);
        const agent = agentById(String(body.agentId || ''));
        if (!agent) {
          sendJson(res, 404, { ok: false, error: '找不到这个员工' });
          return true;
        }
        const wanted = Array.isArray(body.skills) ? body.skills.map(String) : [];
        const valid = wanted.filter((id) => skillById(id));
        const file = path.join(agent.source, 'agents', agent.dir, 'agent.json');
        const raw = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
        raw.skills = valid;
        fs.writeFileSync(file, JSON.stringify(raw, null, 2) + '\n', 'utf8');
        sendJson(res, 200, { ok: true, agent: { ...publicAgent(agent), skills: valid } });
      } catch (err) {
        sendJson(res, 400, { ok: false, error: friendlyError(err) });
      }
      return true;
    }
    // 应用模型提出的配置改动（提案是内存里的，30 分钟过期）
    if (pathname === '/api/skill/config/apply' && req.method === 'POST') {
      try {
        const body = await readJsonBody(req, 1024 * 1024);
        const proposal = proposals.take(String(body.proposalId || ''));
        if (!proposal) {
          sendJson(res, 404, { ok: false, error: '这个提案已经失效，让助手重新提交一次' });
          return true;
        }
        const skill = skillById(proposal.skillId);
        if (!skill) {
          sendJson(res, 404, { ok: false, error: '找不到技能：' + proposal.skillId });
          return true;
        }
        const result = saveConfig(skill, {
          products: proposal.payload.products,
          mtimeMs: proposal.mtimeMs,
        });
        sendJson(res, 200, { ...result, skillId: proposal.skillId, skillTitle: proposal.skillTitle });
      } catch (err) {
        sendJson(res, err.status || 400, { ok: false, error: friendlyError(err) });
      }
      return true;
    }

    // 应用内更新
    if (pathname === '/api/update/check' && req.method === 'GET') {
      try {
        const force = url.searchParams.get('force') === '1';
        const info = await updater.checkForUpdate(cfg.version, { force });
        sendJson(res, 200, { ok: true, ...info });
      } catch (err) {
        sendJson(res, 200, { ok: false, error: friendlyError(err) });
      }
      return true;
    }

    if (pathname === '/api/update/status' && req.method === 'GET') {
      sendJson(res, 200, { ok: true, ...updater.getState(), version: cfg.version });
      return true;
    }

    if (pathname === '/api/update/apply' && req.method === 'POST') {
      let body = {};
      try {
        body = await readJsonBody(req, 1024 * 64);
      } catch {
        body = {};
      }
      const dryRun = Boolean(body && body.dry);
      const restart = !(body && body.restart === false);
      updater.applyUpdate({ appRoot: cfg.root, dryRun, restart }).catch((err) => {
        console.error('  [更新失败] ' + err.message);
      });
      sendJson(res, 200, { ok: true, started: true, dryRun });
      return true;
    }

    // 技能配置（只限 skill.json 里 configFiles 声明的那几个文件）
    if (pathname === '/api/skill/config' && req.method === 'GET') {
      const skill = skillById(url.searchParams.get('id') || '');
      if (!skill) {
        sendJson(res, 404, { ok: false, error: '找不到技能' });
        return true;
      }
      const data = readConfig(skill);
      if (!data) {
        sendJson(res, 400, { ok: false, error: '这个技能没有可编辑的配置' });
        return true;
      }
      sendJson(res, 200, { ok: true, paths: configFiles(skill), ...data });
      return true;
    }

    if (pathname === '/api/skill/config' && req.method === 'POST') {
      let body;
      try {
        body = await readJsonBody(req, 4 * 1024 * 1024);
      } catch (err) {
        sendJson(res, 400, { ok: false, error: friendlyError(err) });
        return true;
      }
      const skill = skillById(String(body.skillId || ''));
      if (!skill) {
        sendJson(res, 404, { ok: false, error: '找不到技能' });
        return true;
      }
      try {
        const result = saveConfig(skill, body);
        sendJson(res, 200, result);
      } catch (err) {
        sendJson(res, err.status || 400, { ok: false, error: friendlyError(err) });
      }
      return true;
    }
    // 打开技能自己的文件夹（一般是 config/），让人可以直接改 JSON
    if (pathname === '/api/skill/open' && req.method === 'POST') {
      try {
        const body = await readJsonBody(req, 1024 * 1024);
        const skill = skillById(String(body.skillId || ''));
        if (!skill) {
          sendJson(res, 404, { ok: false, error: '找不到技能' });
          return true;
        }
        const dir = path.join(skill.source, skill.dir);
        const sub = String(body.sub || '').trim();
        let abs = dir;
        if (sub) {
          abs = path.resolve(dir, sub);
          if (!inside(dir, abs)) throw new Error('路径不合法');
        }
        openInExplorer(abs, false);
        sendJson(res, 200, { ok: true, path: abs });
      } catch (err) {
        sendJson(res, 400, { ok: false, error: friendlyError(err) });
      }
      return true;
    }
    // 技能自带命令：只跑 skill.json 里声明过的入口，模型不能临时拼命令行
    // 对话里发起运行：先确认，再由服务端托管跑（关页面也不断）
    if (pathname === '/api/skill/start' && req.method === 'POST') {
      try {
        const body = await readJsonBody(req, 256 * 1024);
        let skillId = String(body.skillId || '').trim();
        let index = Number(body.index);
        let params = body.params || {};
        let label = '';
        if (body.confirmId) {
          const record = confirmations.take(String(body.confirmId));
          if (!record) {
            sendJson(res, 200, { ok: false, error: '这张确认卡过期了，让 Penny 重新发起一次' });
            return true;
          }
          skillId = record.skillId;
          index = record.index;
          params = record.params || {};
          label = record.label || '';
          // 关键：从确认卡里拿到发起它的会话，否则运行卡和结果卡都没地方写
          if (!body.sessionId && record.sessionId) body.sessionId = record.sessionId;
        }
        const skill = skillById(skillId);
        if (!skill) {
          sendJson(res, 404, { ok: false, error: '找不到技能' });
          return true;
        }
        const cmds =
          (skill.meta && Array.isArray(skill.meta.commands) && skill.meta.commands) ||
          (Array.isArray(skill.commands) ? skill.commands : []);
        if (!Number.isInteger(index) || index < 0 || index >= cmds.length) {
          sendJson(res, 400, {
            ok: false,
            error: '命令序号不对（这个技能有 ' + cmds.length + ' 个命令）',
          });
          return true;
        }
        // 锁可能是上次中断留下的（没有对应的运行记录）→ 自愈，而不是一直拒绝
        if (busy.has('run:' + skill.id)) {
          try {
            runs.reapStale();
          } catch {
            /* 忽略 */
          }
          let alive = false;
          try {
            for (const r of runs.runs.values()) {
              if (r.skillId === skill.id && r.status === 'running') {
                alive = true;
                break;
              }
            }
          } catch {
            alive = true;
          }
          if (alive) {
            sendJson(res, 409, { ok: false, error: '这个技能正在运行，等它跑完' });
            return true;
          }
          busy.delete('run:' + skill.id);
          console.warn('[runs] 清掉残留的运行锁：' + skill.id);
        }
        const need = Array.isArray(skill.meta && skill.meta.requiresEnv) ? skill.meta.requiresEnv : [];
        if (need.length) {
          const have = require('./run').envFromMcp(store.dataDir);
          const missing = need.filter((k) => !have[k]);
          if (missing.length) {
            sendJson(res, 200, {
              ok: false,
              error:
                '这个技能需要「' + missing.join(' / ') + '」，现在没有。到侧边栏「数据源」里配好再跑。',
              missing,
            });
            return true;
          }
        }
        busy.add('run:' + skill.id);
        const started = runs.start({
          skill,
          index,
          params,
          workspace: store.workspace,
          dataDir: store.dataDir,
          sessionId: body.sessionId || null,
          label,
        });
        // 统一卡片模型：确认卡 / 运行卡 / 结果卡是同一条 ui 消息，随状态演进。
        const runSid = body.sessionId || null;
        const runConfirmId = body.confirmId || null;
        if (runSid) {
          try {
            const s0 = store.getSession(String(runSid));
            if (s0) {
              s0.ui = Array.isArray(s0.ui) ? s0.ui : [];
              const runCard = {
                kind: 'run',
                runId: started.id,
                skillId: skill.id,
                skillTitle: skill.title || skill.id,
                label,
                startedAt: Date.now(),
                done: false,
              };
              // 有确认卡就把那张就地变成运行卡；没有就新开一条
              const confirmMsg = runConfirmId
                ? s0.ui.find((m) => m.card && m.card.id === runConfirmId)
                : null;
              if (confirmMsg) {
                confirmMsg.card = runCard;
              } else {
                s0.ui.push({
                  id: 'm-' + Math.random().toString(16).slice(2, 14),
                  role: 'assistant',
                  text: '',
                  files: [],
                  createdAt: Date.now(),
                  card: runCard,
                });
              }
              s0.updatedAt = Date.now();
              store.saveSession(s0);
            }
          } catch (err) {
            console.warn('[runs] 写运行卡片失败：' + (err && err.message));
          }
        }

        // 跑完把同一条卡片就地变成结果卡
        const startedRun = runs.get(started.id);
        if (startedRun && runSid) {
          startedRun.onFinish = (run) => {
            try {
              const s = store.getSession(String(runSid));
              if (!s) return;
              s.ui = Array.isArray(s.ui) ? s.ui : [];
              const resultCard = {
                kind: 'result',
                ok: run.status === 'done',
                skillId: run.skillId,
                skillTitle: run.skillTitle,
                label: run.commandLabel,
                ms: (run.finishedAt || Date.now()) - run.startedAt,
                error: run.error || null,
                files: (run.files || []).map(toFileRef),
                runId: run.id,
              };
              const msg = s.ui.find((m) => m.card && m.card.runId === run.id);
              if (msg) {
                msg.card = resultCard;
              } else {
                s.ui.push({
                  id: 'm-' + Math.random().toString(16).slice(2, 14),
                  role: 'assistant',
                  text: '',
                  files: [],
                  createdAt: Date.now(),
                  card: resultCard,
                });
              }
              // 让模型也能看到运行结果：否则它不知道校验失败了，也就不会自己改
              s.api = Array.isArray(s.api) ? s.api : [];
              const outText = String(run.output || '').slice(-1500);
              const noteLines = [
                '[系统通知] 技能「' + (run.skillTitle || run.skillId) + '」的「' + (run.commandLabel || '运行') + '」' +
                  (run.status === 'done' ? '运行成功。' : '运行失败。'),
              ];
              if (run.error) noteLines.push('错误：' + run.error);
              if (outText.trim()) noteLines.push('输出尾部：\n' + outText.trim());
              if (run.files && run.files.length) {
                noteLines.push('产出文件：' + run.files.map((f) => (f && f.path) || f).join(', '));
              }
              noteLines.push('（这是系统自动通知，不是用户发言。请据此直接处理：校验失败就按报错改草稿并重跑，不要再问用户。）');
              s.api.push({ role: 'user', content: noteLines.join('\n') });

              // 产出文件直接发到聊天里：用户不用去「内容产出」翻
              const freshFiles = run.status === 'done'
                ? (run.files || []).map(toFileRef).filter(Boolean).slice(0, 5)
                : [];
              if (freshFiles.length) {
                s.ui.push({
                  id: 'm-' + Math.random().toString(16).slice(2, 14),
                  role: 'assistant',
                  text: '产出文件（可直接打开或下载）：',
                  files: freshFiles,
                  createdAt: Date.now(),
                });
              }

              s.updatedAt = Date.now();
              store.saveSession(s);
            } catch (err) {
              console.warn('[runs] 写会话失败：' + (err && err.message));
            }
          };
        }
        // 跑完释放锁
        const timer = setInterval(() => {
          const st = runs.get(started.id);
          if (!st || st.status !== 'running') {
            clearInterval(timer);
            busy.delete('run:' + skill.id);
          }
        }, 1500);
        if (timer.unref) timer.unref();
        sendJson(res, 200, {
          ok: true,
          runId: started.id,
          skillId: skill.id,
          skillTitle: skill.title || skill.id,
          index,
          label: label || (cmds[index] && cmds[index].label) || '运行',
        });
      } catch (err) {
        sendJson(res, 200, { ok: false, error: friendlyError(err) });
      }
      return true;
    }

    if (pathname === '/api/skill/runstate' && req.method === 'GET') {
      const st = runs.state(url.searchParams.get('id'), Number(url.searchParams.get('cursor') || 0));
      sendJson(res, 200, st);
      return true;
    }

    if (pathname === '/api/skill/cancel' && req.method === 'POST') {
      try {
        const body = await readJsonBody(req, 64 * 1024);
        const out = runs.cancel(String(body.id || ''));
        sendJson(res, 200, out);
      } catch (err) {
        sendJson(res, 200, { ok: false, error: friendlyError(err) });
      }
      return true;
    }

    // 往会话里补一条消息（跑完的结果卡要能留在历史里）
    if (pathname === '/api/session/message' && req.method === 'POST') {
      try {
        const body = await readJsonBody(req, 512 * 1024);
        const session = store.getSession(String(body.sessionId || ''));
        if (!session) {
          sendJson(res, 404, { ok: false, error: '找不到会话' });
          return true;
        }
        const msg = body.message && typeof body.message === 'object' ? body.message : null;
        if (!msg || !msg.role) {
          sendJson(res, 400, { ok: false, error: '缺少 message' });
          return true;
        }
        // 统一写进 ui（前端渲染的那份），不再用 session.messages 这套
        session.ui = Array.isArray(session.ui) ? session.ui : [];
        session.ui.push({
          id: 'm-' + Math.random().toString(16).slice(2, 14),
          role: msg.role,
          text: msg.text || '',
          files: Array.isArray(msg.files) ? msg.files : [],
          createdAt: Date.now(),
          card: msg.card || undefined,
        });
        session.updatedAt = Date.now();
        store.saveSession(session);
        sendJson(res, 200, { ok: true });
      } catch (err) {
        sendJson(res, 200, { ok: false, error: friendlyError(err) });
      }
      return true;
    }

    if (pathname === '/api/skill/run' && req.method === 'POST') {
      let body;
      try {
        body = await readJsonBody(req, 1024 * 1024);
      } catch (err) {
        sendJson(res, 400, { ok: false, error: friendlyError(err) });
        return true;
      }
      const skill = skillById(String(body.skillId || ''));
      if (!skill) {
        sendJson(res, 404, { ok: false, error: '找不到技能' });
        return true;
      }
      if (busy.has('run:' + skill.id)) {
        sendJson(res, 409, { ok: false, error: '这个技能正在运行，等它跑完' });
        return true;
      }
      busy.add('run:' + skill.id);
      try {
        // 浏览器关掉或刷新时把子进程一起收掉，避免留下孤儿占着端口或锁
        let child = null;
        let gone = false;
        const killChild = () => {
          if (!child) return;
          try {
            require('child_process').spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
              windowsHide: true,
              stdio: 'ignore',
            });
          } catch {
            /* 杀不掉就算了 */
          }
        };
        const onClose = () => {
          gone = true;
          killChild();
        };
        req.on('close', onClose);
        // 流式响应断开时 res 也会 close，两个都挂上，避免留下孤儿进程
        res.on('close', onClose);

        const need = Array.isArray(skill.meta && skill.meta.requiresEnv) ? skill.meta.requiresEnv : [];
        if (need.length) {
          const have = require('./run').envFromMcp(store.dataDir);
          const missing = need.filter((k) => !have[k]);
          if (missing.length) {
            sendJson(res, 200, {
              ok: false,
              code: null,
              error:
                '这个技能需要「' +
                missing.join(' / ') +
                '」，现在没有。到侧边栏「数据源」里把对应的服务商配好（保存即生效），再回来运行。',
              missing,
              injected: Object.keys(have),
              output: '',
              files: [],
              ms: 0,
            });
            return true;
          }
        }

        // 边跑边推：NDJSON，一行一个事件
        res.writeHead(200, {
          'Content-Type': 'application/x-ndjson; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Accel-Buffering': 'no',
        });
        const push = (obj) => {
          if (res.writableEnded || res.destroyed) return;
          try {
            res.write(JSON.stringify(obj) + '\n');
          } catch {
            /* 客户端断了就算了 */
          }
        };
        push({ type: 'start', cmd: skill.id, index: body.index });

        const result = await runCommand({
          skill,
          index: body.index,
          params: body.params || {},
          workspace: store.workspace,
          dataDir: store.dataDir,
          onData: (text, stream) => push({ type: 'out', text, stream }),
          onChild: (c) => {
            child = c;
            if (gone) killChild();
          },
        });
        req.removeListener('close', onClose);
        res.removeListener('close', onClose);
        push({ type: 'done', result: Object.assign({ ok: false }, result) });
        if (!res.writableEnded) res.end();
      } catch (err) {
        sendJson(res, 200, { ok: false, error: friendlyError(err) });
      } finally {
        busy.delete('run:' + skill.id);
      }
      return true;
    }

    // 手动重启：更新后如果进程没换过来，点一下这个
    if (pathname === '/api/restart' && req.method === 'POST') {
      sendJson(res, 200, { ok: true });
      setTimeout(() => {
        try {
          const upd = require('./update');
          upd.restartNow ? upd.restartNow(require('path').join(__dirname, '..')) : process.exit(0);
        } catch {
          process.exit(0);
        }
      }, 300);
      return true;
    }
    // 知识库
    if (pathname === '/api/knowledge' && req.method === 'GET') {
      sendJson(res, 200, {
        ok: true,
        categories: CATEGORIES,
        sources: SOURCES,
        items: kb(store).list({
          q: url.searchParams.get('q') || '',
          category: url.searchParams.get('category') || '',
          includeDeleted: url.searchParams.get('deleted') === '1',
        }),
      });
      return true;
    }

    if (pathname === '/api/knowledge' && req.method === 'POST') {
      try {
        const body = await readJsonBody(req, 1024 * 1024);
        const item = kb(store).add(body);
        sendJson(res, 200, { ok: true, item });
      } catch (err) {
        sendJson(res, err.status || 400, { ok: false, error: friendlyError(err) });
      }
      return true;
    }

    if (pathname === '/api/knowledge' && req.method === 'PATCH') {
      try {
        const body = await readJsonBody(req, 1024 * 1024);
        const item = kb(store).update(String(body.id || ''), body);
        sendJson(res, 200, { ok: true, item });
      } catch (err) {
        sendJson(res, err.status || 400, { ok: false, error: friendlyError(err) });
      }
      return true;
    }

    if (pathname === '/api/knowledge' && req.method === 'DELETE') {
      try {
        kb(store).remove(String(url.searchParams.get('id') || ''));
        sendJson(res, 200, { ok: true });
      } catch (err) {
        sendJson(res, err.status || 400, { ok: false, error: friendlyError(err) });
      }
      return true;
    }

    // 知识库 Excel 导出（全部字段，未删除条目）
    if (pathname === '/api/knowledge/export' && req.method === 'GET') {
      try {
        const items = kb(store).list({});
        const buf = kbxlsx.toXlsx(items);
        const d = new Date();
        const p = (n) => String(n).padStart(2, '0');
        const stamp = '' + d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate());
        res.writeHead(200, {
          'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          'Content-Length': buf.length,
          'Content-Disposition': "attachment; filename*=UTF-8''" + encodeURIComponent('知识库-' + stamp + '.xlsx'),
          'Cache-Control': 'no-store',
        });
        res.end(buf);
      } catch (err) {
        sendJson(res, 500, { ok: false, error: friendlyError(err) });
      }
      return true;
    }

    // 知识库 Excel 导入（base64 的 xlsx；有编号更新、无编号新增，不删除）
    if (pathname === '/api/knowledge/import' && req.method === 'POST') {
      try {
        const body = await readJsonBody(req, 20 * 1024 * 1024);
        const raw = String(body.data || '').replace(/^data:[^,]*,/, '');
        if (!raw) throw Object.assign(new Error('没有收到文件内容'), { status: 400 });
        const buf = Buffer.from(raw, 'base64');
        if (!buf.length) throw Object.assign(new Error('文件是空的'), { status: 400 });
        const parsed = kbxlsx.parseRows(buf);
        const result = kb(store).importRows(parsed.rows);
        sendJson(res, 200, Object.assign({ ok: true, filename: String(body.filename || '') }, result));
      } catch (err) {
        sendJson(res, err.status || 400, { ok: false, error: friendlyError(err) });
      }
      return true;
    }

    if (pathname === '/api/verify' && req.method === 'POST') {
      try {
        const body = await readJsonBody(req, 1024 * 1024);
        const key = String(body.key || '').trim();
        if (!key) {
          sendJson(res, 400, { ok: false, error: '请填写 API Key' });
          return true;
        }
        await llm.verifyKey({ apiKey: key, baseUrl: cfg.apiBase });
        sendJson(res, 200, { ok: true });
      } catch (err) {
        sendJson(res, 200, { ok: false, error: friendlyError(err) });
      }
      return true;
    }

    if (pathname === '/api/upload' && req.method === 'POST') {
      try {
        const name = safeFileName(url.searchParams.get('name') || 'file');
        const mime = url.searchParams.get('mime') || 'application/octet-stream';
        const buf = await readBody(req, 40 * 1024 * 1024);
        if (!buf.length) {
          sendJson(res, 400, { error: '空文件' });
          return true;
        }
        if (buf.length > 32 * 1024 * 1024) {
          sendJson(res, 413, { error: '文件超过 32MB，建议先在本地压缩或拆分' });
          return true;
        }
        const meta = store.saveUpload(buf, name, mime);
        sendJson(res, 200, {
          ok: true,
          file: { id: meta.id, name: meta.name, size: meta.size, mime: meta.mime },
        });
      } catch (err) {
        sendJson(res, err.status || 500, { error: friendlyError(err) });
      }
      return true;
    }

    if (pathname === '/api/session' && req.method === 'GET') {
      const id = url.searchParams.get('id');
      const session = store.getSession(id);
      if (!session) {
        sendJson(res, 404, { error: '会话不存在' });
        return true;
      }
      sendJson(res, 200, session);
      return true;
    }

    if (pathname === '/api/session' && req.method === 'DELETE') {
      const id = url.searchParams.get('id');
      const ok = store.deleteSession(id);
      sendJson(res, ok ? 200 : 404, { ok });
      return true;
    }

    if (pathname === '/api/session' && req.method === 'PATCH') {
      try {
        const body = await readJsonBody(req, 1024 * 1024);
        const session = store.getSession(body.id);
        if (!session) {
          sendJson(res, 404, { error: '会话不存在' });
          return true;
        }
        if (body.title) session.title = String(body.title).slice(0, 80);
        if (body.pinned !== undefined) session.pinned = Boolean(body.pinned);
        store.saveSession(session);
        sendJson(res, 200, { ok: true, title: session.title, pinned: Boolean(session.pinned) });
      } catch (err) {
        sendJson(res, err.status || 500, { error: friendlyError(err) });
      }
      return true;
    }

    if (pathname === '/api/chat' && req.method === 'POST') {
      return handleChat(req, res);
    }

    // 有没有对话正在后台跑
    if (pathname === '/api/chat/active' && req.method === 'GET') {
      const sid = url.searchParams.get('sessionId') || '';
      const run = sid ? chatRuns.get(sid) : null;
      const running = [...chatRuns.values()].filter((r) => r.status === 'running');
      sendJson(res, 200, { run: run || null, running, count: running.length });
      return true;
    }

    // 显式取消（用户点“停止”时才真的中止）
    if (pathname === '/api/chat/cancel' && req.method === 'POST') {
      readJsonBody(req, 4096)
        .then((body) => {
          const sid = body && body.sessionId;
          const ctrl = sid ? chatAborts.get(sid) : null;
          if (ctrl) {
            cancelled.add(sid);
            ctrl.abort();
          }
          sendJson(res, 200, { ok: Boolean(ctrl) });
        })
        .catch(() => sendJson(res, 400, { error: '参数不对' }));
      return true;
    }

    if (pathname === '/api/outputs' && req.method === 'GET') {
      const limit = Math.min(Number(url.searchParams.get('limit')) || 300, 800);
      const items = [];
      // 「内容产出」只放最终交付物：输入资料、原始数据、中间产物一律不进列表。
      // 分类按文件类型，不再按目录名（目录名又碎又乱，用户看不懂）。
      const SKIP_DIRS = new Set(['attachments', 'data', 'node_modules', '.git', 'tmp', 'temp', 'logs', 'scripts']);
      const SKIP_EXT = new Set([
        'json', 'jsonl', 'svg', 'tmp', 'log', 'py', 'js', 'ts', 'mjs', 'cjs',
        'cmd', 'bat', 'ps1', 'sh', 'yml', 'yaml', 'sql', 'lock', 'map', 'ini', 'toml',
      ]);
      const TYPE_BY_EXT = {
        html: 'report', htm: 'report',
        xlsx: 'sheet', xls: 'sheet', csv: 'sheet',
        md: 'doc', pdf: 'doc', docx: 'doc', doc: 'doc', txt: 'doc',
        png: 'image', jpg: 'image', jpeg: 'image', webp: 'image', gif: 'image',
      };
      const isIntermediate = (rel, name) => {
        if (/^[_.~]/.test(name)) return true;            // _part1.html / .DS_Store / ~$锁文件
        if (/_part\d*/i.test(name)) return true;
        if (/^draft[-_]/i.test(name)) return true;
        if (/^review-input/i.test(name)) return true;
        if (/\.report\.md$/i.test(name)) return true;
        return rel.split('/').some((seg) => SKIP_DIRS.has(seg) || /^知识库-已导入/.test(seg));
      };
      const walk = (dir, base, depth) => {
        if (depth > 4 || items.length > limit * 3) return;
        let entries;
        try {
          entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
          return;
        }
        for (const entry of entries) {
          const name = entry.name;
          if (name.startsWith('.') || name === 'node_modules' || /^_?tmp/i.test(name)) continue;
          const abs = path.join(dir, name);
          const rel = base ? base + '/' + name : name;
          if (entry.isDirectory()) {
            if (depth === 0 && SKIP_DIRS.has(name)) continue;
            walk(abs, rel, depth + 1);
            continue;
          }
          if (!entry.isFile()) continue;
          const ext = (path.extname(name) || '').replace('.', '').toLowerCase();
          if (SKIP_EXT.has(ext)) continue;
          if (isIntermediate(rel, name)) continue;
          const type = TYPE_BY_EXT[ext];
          if (!type) continue;
          let stat;
          try {
            stat = fs.statSync(abs);
          } catch {
            continue;
          }
          const parts = rel.split('/');
          let group = '工作区';
          if (parts[0] === '技能产出') group = parts[1] || '技能产出';
          else if (parts.length > 1) group = parts[0];
          items.push({
            rel,
            name,
            group,
            type,
            size: stat.size,
            mtime: stat.mtimeMs,
            ext,
          });
        }
      };
      walk(store.workspace, '', 0);
      items.sort((a, b) => b.mtime - a.mtime);
      sendJson(res, 200, { items: items.slice(0, limit), total: items.length });
      return true;
    }

    if (pathname === '/api/shops' && req.method === 'GET') {
      const now = Date.now();
      if (shopsCache && now - shopsCache.at < 10 * 60 * 1000) {
        sendJson(res, 200, shopsCache.data);
        return true;
      }
      try {
        const { McpClient } = require('./mcp');
        const target =
          mcp.list().find((s) => /lingxing\.com/i.test(String(s.url || ''))) ||
          mcp.list().find((s) => /lingxing/i.test(String(s.id || '')) + String(s.mark || ''));
        if (!target) throw new Error('还没有配置领星数据源');
        const client = new McpClient(target, cfg.version);
        const text = await client.callTool('action', { toolId: 'ad_auth_shops', params: {} });
        let doc = null;
        try {
          doc = JSON.parse(text);
        } catch {
          throw new Error('领星返回的不是 JSON：' + String(text).slice(0, 120));
        }
        const inner = doc && doc.data;
        const rows = Array.isArray(inner) ? inner : (inner && (inner.data || inner.list)) || [];
        const shops = (Array.isArray(rows) ? rows : [])
          .map((r) => ({
            alias: String(r.alias || r.name || '').trim(),
            sid: Number(r.sid) || 0,
            profileId: String(r.profile_id || ''),
            country: String(r.country || '').toUpperCase(),
            storeId: Number(r.store_id) || 0,
          }))
          .filter((s) => s.alias);
        shopsCache = { at: now, data: { ok: true, shops } };
        sendJson(res, 200, shopsCache.data);
      } catch (err) {
        sendJson(res, 200, { ok: false, error: friendlyError(err), shops: [] });
      }
      return true;
    }

    // 按店铺列出 SPU（供配置产品时下拉选择，不用手填）
    if (pathname === '/api/lingxing/spus' && req.method === 'GET') {
      const sid = String(url.searchParams.get('sid') || '').trim();
      if (!sid) {
        sendJson(res, 400, { ok: false, error: '缺少店铺 sid' });
        return true;
      }
      const days = Math.min(Number(url.searchParams.get('days')) || 30, 90);
      const key = sid + ':' + days;
      if (spusCache.has(key) && Date.now() - spusCache.get(key).at < 10 * 60 * 1000) {
        sendJson(res, 200, spusCache.get(key).data);
        return true;
      }
      try {
        const { McpClient } = require('./mcp');
        const target =
          mcp.list().find((x) => /lingxing\.com/i.test(String(x.url || ''))) ||
          mcp.list().find((x) => /lingxing/i.test(String(x.id || '') + String(x.mark || '')));
        if (!target) throw new Error('还没有配置领星数据源');
        const client = new McpClient(target, cfg.version);

        const end = new Date();
        const start = new Date(end.getTime() - (days - 1) * 86400000);
        const ymd = (d) => d.toISOString().slice(0, 10);
        const text = await client.callTool('action', {
          toolId: 'query_product_performance_asin_lists',
          params: {
            start_date: ymd(start),
            end_date: ymd(end),
            date_type: 'purchase',
            date_view_type: 'day',
            date_view_order_type: 0,
            summary_field: 'spu',
            summary_field_level1: 'spu',
            sids: sid,
            currency_code: 'USD',
            length: 200,
            offset: 0,
            sort_field: 'volume',
            sort_type: 'desc',
          },
        });
        let doc = null;
        try {
          doc = JSON.parse(text);
        } catch {
          throw new Error('领星返回的不是 JSON：' + String(text).slice(0, 120));
        }
        const dig = (o) => {
          // 逐层剥：{data:{data:{data:{list:[...]}}}}
          let cur = o;
          for (let i = 0; i < 5 && cur; i += 1) {
            if (Array.isArray(cur)) return cur;
            if (Array.isArray(cur.list)) return cur.list;
            cur = cur.data;
          }
          return [];
        };
        const rows = dig(doc);
        const map = new Map();
        for (const row of rows) {
          const spu = String(row.spu || (Array.isArray(row.spu_spu_names) && row.spu_spu_names[0] && row.spu_spu_names[0].spu) || '').trim();
          if (!spu) continue;
          const item = map.get(spu) || {
            spu,
            title: String(row.item_name || '').trim(),
            parents: [],
            volume: 0,
            amount: 0,
          };
          for (const p of row.parent_asins || []) {
            const asin = String((p && p.parent_asin) || '').toUpperCase();
            if (asin && !item.parents.includes(asin)) item.parents.push(asin);
          }
          item.volume += Number(row.volume) || 0;
          item.amount += Number(row.amount) || 0;
          if (!item.title && row.item_name) item.title = String(row.item_name).trim();
          map.set(spu, item);
        }
        const spus = [...map.values()].sort((a, b) => b.volume - a.volume);
        const data = { ok: true, sid, days, spus };
        spusCache.set(key, { at: Date.now(), data });
        sendJson(res, 200, data);
      } catch (err) {
        sendJson(res, 200, { ok: false, error: friendlyError(err), spus: [] });
      }
      return true;
    }

    if (pathname === '/api/file' && req.method === 'GET') {
      const rel = url.searchParams.get('path') || '';
      let abs;
      try {
        abs = path.resolve(store.workspace, rel);
        if (!inside(store.workspace, abs)) throw new Error('bad path');
      } catch {
        sendJson(res, 400, { error: '路径不合法' });
        return true;
      }
      if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
        sendJson(res, 404, { error: '文件不存在' });
        return true;
      }
      const download = url.searchParams.get('download') === '1';
      const fileName = path.basename(abs);
      res.writeHead(200, {
        'Content-Type': mimeFor(abs),
        'Content-Length': fs.statSync(abs).size,
        'Content-Disposition': (download ? 'attachment' : 'inline') + "; filename*=UTF-8''" + encodeURIComponent(fileName),
        'Cache-Control': 'no-store',
      });
      fs.createReadStream(abs).pipe(res);
      return true;
    }

    if (pathname === '/api/open' && req.method === 'POST') {
      try {
        const body = await readJsonBody(req, 1024 * 1024);
        const target = String(body.path || '');
        let abs = store.workspace;
        if (target) {
          abs = path.resolve(store.workspace, target);
          if (!inside(store.workspace, abs)) throw new Error('路径不合法');
        }
        openInExplorer(abs, Boolean(target));
        sendJson(res, 200, { ok: true });
      } catch (err) {
        sendJson(res, 400, { error: friendlyError(err) });
      }
      return true;
    }

    if (pathname === '/api/export' && req.method === 'GET') {
      const all = [];
      for (const s of store.listSessions()) {
        // 导出是只读批量操作：读磁盘快照，不把每个会话都塞进常驻缓存
        const full = store.readSessionFresh ? store.readSessionFresh(s.id) : store.getSession(s.id);
        if (full) all.push({ title: full.title, skillId: full.skillId, createdAt: full.createdAt, updatedAt: full.updatedAt, messages: full.ui });
      }
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Disposition': "attachment; filename*=UTF-8''" + encodeURIComponent('跨境工作台-对话导出-' + new Date().toISOString().slice(0, 10) + '.json'),
        'Cache-Control': 'no-store',
      });
      res.end(JSON.stringify({ exportedAt: new Date().toISOString(), version: cfg.version, conversations: all }, null, 2));
      return true;
    }

    if (pathname === '/api/clear' && req.method === 'POST') {
      for (const s of store.listSessions()) store.deleteSession(s.id);
      sendJson(res, 200, { ok: true });
      return true;
    }

    if (pathname === '/api/stats' && req.method === 'GET') {
      const sessions = store.listSessions();
      let files = 0;
      const walk = (dir, depth) => {
        if (depth > 4) return;
        let entries = [];
        try {
          entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
          return;
        }
        for (const e of entries) {
          if (e.name.startsWith('.')) continue;
          if (e.isDirectory()) walk(path.join(dir, e.name), depth + 1);
          else files += 1;
        }
      };
      walk(store.workspace, 0);
      sendJson(res, 200, { sessions: sessions.length, files });
      return true;
    }

    return false;
  }

  async function handleChat(req, res) {
    const apiKey = String(req.headers['x-api-key'] || '').trim();
    if (!apiKey) {
      sendJson(res, 401, { error: '还没有填写 API Key', code: 'NO_KEY' });
      return true;
    }
    let body;
    try {
      body = await readJsonBody(req, 2 * 1024 * 1024);
    } catch (err) {
      sendJson(res, 400, { error: friendlyError(err) });
      return true;
    }

    const skill = body.skillId ? skillById(body.skillId) : null;
    let session = body.sessionId ? store.getSession(body.sessionId) : null;
    if (!session) session = store.newSession(skill ? skill.id : null);
    if (skill) session.skillId = skill.id;
    else if (body.skillId === null) session.skillId = null;
const activeSkill = session.skillId ? skillById(session.skillId) : skill;

    const agent = body.agentId ? agentById(body.agentId) : null;
    if (agent) session.agentId = agent.id;
    else if (body.agentId === null) session.agentId = null;
    const activeAgent = session.agentId ? agentById(session.agentId) : null;

    if (busy.has(session.id)) {
      sendJson(res, 409, { error: '这个对话还在生成中，请稍候' });
      return true;
    }
    busy.add(session.id);

    res.writeHead(200, {
      'Content-Type': 'application/x-ndjson; charset=utf-8',
      'Cache-Control': 'no-store, no-transform',
      'X-Accel-Buffering': 'no',
      Connection: 'keep-alive',
    });
    if (res.flushHeaders) res.flushHeaders();

    let closed = false;
    let ended = false;
    const write = (obj) => {
      // 先更新进度，再决定要不要转发给浏览器（断开了就只更新进度）
      const run = chatRuns.get(session.id);
      if (run) {
        if (obj.t === 'delta' && obj.text) {
          run.preview = (run.preview + obj.text).slice(-160);
          run.phase = '生成中';
        } else if (obj.t === 'tool') {
          run.phase = '调用 ' + (obj.name || '工具');
        } else if (obj.t === 'confirm') {
          run.phase = '等你确认';
        } else if (obj.t === 'error') {
          run.phase = '出错';
        }
      }
      if (closed || ended) return;
      try {
        res.write(JSON.stringify(obj) + '\n');
      } catch {
        closed = true;
        const r2 = chatRuns.get(session.id);
        if (r2) r2.detached = true;
      }
    };
    const heartbeat = setInterval(() => write({ t: 'ping' }), 15000);

    const controller = new AbortController();
    // 关键：关掉页面 / 切走对话时不再中止这一轮。
    // 只断开输出，服务端继续跑到结束，结果照常写进会话。
    req.on('aborted', () => {
      closed = true;
      const r = chatRuns.get(session.id);
      if (r) r.detached = true;
    });
    res.on('close', () => {
      closed = true;
      const r = chatRuns.get(session.id);
      if (r) r.detached = true;
    });

    chatAborts.set(session.id, controller);
    chatRuns.set(session.id, {
      sessionId: session.id,
      startedAt: Date.now(),
      phase: '思考中',
      preview: '',
      status: 'running',
      detached: false,
    });

    try {
      write({ t: 'start', sessionId: session.id, skillId: session.skillId, model: cfg.model });
      await runTurn({
        cfg,
        store,
        session,
        skill: activeSkill,
        agent: activeAgent,
        skills,
        text: body.text,
        files: body.files || [],
        options: {
          thinking: Boolean(body.options && body.options.thinking),
          search: Boolean(body.options && body.options.search),
          model: body.model || cfg.model,
        },
        apiKey,
        signal: controller.signal,
        emit: write,
        mcp,
      });
    } catch (err) {
      if (err && (err.name === 'AbortError' || controller.signal.aborted)) {
        write({ t: 'aborted' });
      } else {
        console.error('[chat]', err && err.message);
        write({ t: 'error', message: friendlyError(err), code: err.status || 500 });
      }
    } finally {
      clearInterval(heartbeat);
      ended = true;
      busy.delete(session.id);
      cancelled.delete(session.id);
      chatAborts.delete(session.id);
      const run = chatRuns.get(session.id);
      if (run) {
        run.status = run.phase === '出错' ? 'error' : 'done';
        run.finishedAt = Date.now();
        run.phase = run.status === 'error' ? '出错' : '已完成';
        // 留 10 分钟，前端回来能知道“刚跑完”
        const timer = setTimeout(() => {
          const cur = chatRuns.get(session.id);
          if (cur && cur.status !== 'running') chatRuns.delete(session.id);
        }, 10 * 60 * 1000);
        if (timer.unref) timer.unref();
      }
      if (!res.writableEnded) {
        try {
          res.end();
        } catch {
          /* ignore */
        }
      }
    }
    return true;
  }

  return { handle };
}

function friendlyError(err) {
  if (!err) return '未知错误';
  const msg = String(err.message || err);
  if (err.status === 401) return 'API Key 无效或已过期，请到 platform.deepseek.com 检查。';
  if (err.status === 402) return '账户余额不足，请到 DeepSeek 开放平台充值后再试。';
  if (err.status === 429) return '请求太频繁（429），等几秒再试。';
  if (err.status === 413) return '文件太大，无法上传。';
  if (/fetch failed|ENOTFOUND|ECONNREFUSED|EAI_AGAIN|network/i.test(msg)) {
    return '连不上 DeepSeek 接口，请检查网络或代理设置。';
  }
  if (/aborted|abort/i.test(msg)) return '请求已取消。';
  return msg.slice(0, 500);
}

function openInExplorer(abs, select) {
  try {
    if (process.platform === 'win32') {
      if (select && fs.existsSync(abs)) {
        spawn('explorer.exe', ['/select,' + abs], { detached: true, stdio: 'ignore' }).unref();
      } else {
        spawn('explorer.exe', [abs], { detached: true, stdio: 'ignore' }).unref();
      }
    } else if (process.platform === 'darwin') {
      spawn('open', [select ? '-R' : '', abs].filter(Boolean), { detached: true, stdio: 'ignore' }).unref();
    } else {
      spawn('xdg-open', [select ? path.dirname(abs) : abs], { detached: true, stdio: 'ignore' }).unref();
    }
  } catch {
    /* ignore */
  }
}

module.exports = { createApi, friendlyError, formatBytes };
