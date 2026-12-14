'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

const DEFAULTS = {
  brand: '跨境 AI 工作台',
  brandEn: 'Ecom Workbench',
  tagline: '',
  port: 7861,
  apiBase: 'https://api.deepseek.com',
  model: 'deepseek-flash',
  maxSteps: 24,
  version: '1.0.0',
  extraSkillsDirs: [],
};

function loadConfig() {
  let user = {};
  const file = path.join(ROOT, 'config.json');
  try {
    user = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch (err) {
    if (err.code !== 'ENOENT') {
      console.warn('[config] config.json 读取失败，使用默认配置：' + err.message);
    }
  }
  const cfg = { ...DEFAULTS, ...user };
  if (process.env.ECOM_API_BASE) cfg.apiBase = process.env.ECOM_API_BASE;
  if (process.env.ECOM_PORT) cfg.port = Number(process.env.ECOM_PORT) || cfg.port;
  if (process.env.ECOM_MODEL) cfg.model = process.env.ECOM_MODEL;
  cfg.port = Number.isFinite(Number(cfg.port)) ? Number(cfg.port) : DEFAULTS.port;
  cfg.apiBase = String(cfg.apiBase || DEFAULTS.apiBase).replace(/\/+$/, '');
  // 单轮工具调用步数上限：数据类任务（备货核对、周报）经常要 30+ 步，30 太小
  cfg.maxSteps = Math.max(1, Math.min(100, Number(cfg.maxSteps) || DEFAULTS.maxSteps));
  cfg.root = ROOT;

  // 技能目录：内置 skills/ 在前，extraSkillsDirs 在后（同一个 id 后面的覆盖前面的）。
  // 这样技能可以放在单独的仓库里，工作台直接读它，不用复制进来。
  const declared = cfg.extraSkillsDirs;
  let extra = Array.isArray(declared) ? declared : declared ? [declared] : [];
  if (process.env.ECOM_SKILLS_DIR) {
    extra = String(process.env.ECOM_SKILLS_DIR).split(';');
  }
  cfg.extraSkillsDirs = extra
    .filter((p) => typeof p === 'string' && p.trim())
    .map((p) => path.resolve(ROOT, p.trim()));
  cfg.skillsDirs = [path.join(ROOT, 'skills'), ...cfg.extraSkillsDirs];

  return cfg;
}

module.exports = { ROOT, loadConfig };
