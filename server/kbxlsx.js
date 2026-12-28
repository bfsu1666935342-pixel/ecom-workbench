'use strict';
/**
 * 知识库 Excel（.xlsx）导出/导入 —— 零依赖实现（只用 Node 内置 zlib）。
 *
 * 导出：toXlsx(items) → Buffer
 * 导入：parseRows(buffer) → { rows: [{ rowNo, id, category, content, note, effective, expires, source }] }
 *
 * 只做这里需要的功能：内联字符串、共享字符串、数字、日期（序列号/文本）、多工作表、表头冻结。
 */
const zlib = require('zlib');

// ------------------------------------------------------------------ ZIP

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function zip(files) {
  const chunks = [];
  const central = [];
  let offset = 0;
  const now = new Date();
  const dosTime = ((now.getHours() & 0x1f) << 11) | ((now.getMinutes() & 0x3f) << 5) | (Math.floor(now.getSeconds() / 2) & 0x1f);
  const dosDate = (((now.getFullYear() - 1980) & 0x7f) << 9) | (((now.getMonth() + 1) & 0x0f) << 5) | (now.getDate() & 0x1f);

  for (const f of files) {
    const nameBuf = Buffer.from(f.name, 'utf8');
    const data = Buffer.isBuffer(f.data) ? f.data : Buffer.from(String(f.data), 'utf8');
    const comp = zlib.deflateRawSync(data);
    const crc = crc32(data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 文件名
    local.writeUInt16LE(8, 8); // deflate
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(comp.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    chunks.push(local, nameBuf, comp);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0x0800, 8);
    cd.writeUInt16LE(8, 10);
    cd.writeUInt16LE(dosTime, 12);
    cd.writeUInt16LE(dosDate, 14);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(comp.length, 20);
    cd.writeUInt32LE(data.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt16LE(0, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt16LE(0, 34);
    cd.writeUInt16LE(0, 36);
    cd.writeUInt32LE(0, 38);
    cd.writeUInt32LE(offset, 42);
    central.push(cd, nameBuf);

    offset += 30 + nameBuf.length + comp.length;
  }

  const centralBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);
  return Buffer.concat([...chunks, centralBuf, end]);
}

function unzip(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('不是有效的 xlsx（找不到 zip 目录）');
  const count = buf.readUInt16LE(eocd + 10);
  let cdOff = buf.readUInt32LE(eocd + 16);
  const files = new Map();
  for (let n = 0; n < count; n += 1) {
    if (buf.readUInt32LE(cdOff) !== 0x02014b50) throw new Error('xlsx 内部结构损坏');
    const method = buf.readUInt16LE(cdOff + 10);
    const compSize = buf.readUInt32LE(cdOff + 20);
    const nameLen = buf.readUInt16LE(cdOff + 28);
    const extraLen = buf.readUInt16LE(cdOff + 30);
    const commentLen = buf.readUInt16LE(cdOff + 32);
    const localOff = buf.readUInt32LE(cdOff + 42);
    const name = buf.slice(cdOff + 46, cdOff + 46 + nameLen).toString('utf8');
    const lNameLen = buf.readUInt16LE(localOff + 26);
    const lExtraLen = buf.readUInt16LE(localOff + 28);
    const dataStart = localOff + 30 + lNameLen + lExtraLen;
    const comp = buf.slice(dataStart, dataStart + compSize);
    let data;
    if (method === 0) data = comp;
    else if (method === 8) data = zlib.inflateRawSync(comp);
    else throw new Error('xlsx 用了不支持的压缩方式：' + method);
    files.set(name, data);
    cdOff += 46 + nameLen + extraLen + commentLen;
  }
  return files;
}

// ------------------------------------------------------------------ XML

const XML_HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';

function escXml(v) {
  return String(v == null ? '' : v)
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function decXml(v) {
  return String(v == null ? '' : v)
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function colName(i) {
  let s = '';
  let n = i + 1;
  while (n > 0) {
    const r = (n - 1) % 26;
    s = String.fromCharCode(65 + r) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

function colIndex(letters) {
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

function parseTextRuns(xml) {
  let out = '';
  const re = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
  let m;
  while ((m = re.exec(xml))) out += decXml(m[1]);
  return out;
}

// ------------------------------------------------------------------ 写 xlsx

const STYLES =
  XML_HEAD +
  '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
  '<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts>' +
  '<fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill>' +
  '<fill><patternFill patternType="solid"><fgColor rgb="FFF2F2F4"/><bgColor indexed="64"/></patternFill></fill></fills>' +
  '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>' +
  '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
  '<cellXfs count="3">' +
  '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
  '<xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/>' +
  '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf>' +
  '</cellXfs>' +
  '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>' +
  '</styleSheet>';

function sheetXml(sheet) {
  const cols = sheet.columns || [];
  const rows = sheet.rows || [];
  const colXml = cols.length
    ? '<cols>' +
      cols
        .map((c, i) => '<col min="' + (i + 1) + '" max="' + (i + 1) + '" width="' + (c.width || 14) + '" customWidth="1"/>')
        .join('') +
      '</cols>'
    : '';
  const out = [];
  out.push('<row r="1">');
  cols.forEach((c, i) => {
    out.push('<c r="' + colName(i) + '1" s="1" t="inlineStr"><is><t xml:space="preserve">' + escXml(c.header) + '</t></is></c>');
  });
  out.push('</row>');
  rows.forEach((row, ri) => {
    const r = ri + 2;
    out.push('<row r="' + r + '">');
    cols.forEach((c, ci) => {
      const v = row[ci];
      if (v === null || v === undefined || v === '') return;
      const style = c.wrap ? ' s="2"' : '';
      if (typeof v === 'number' && Number.isFinite(v)) {
        out.push('<c r="' + colName(ci) + r + '"' + style + '><v>' + v + '</v></c>');
      } else {
        out.push(
          '<c r="' + colName(ci) + r + '"' + style + ' t="inlineStr"><is><t xml:space="preserve">' + escXml(v) + '</t></is></c>'
        );
      }
    });
    out.push('</row>');
  });
  const views =
    '<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>';
  return (
    XML_HEAD +
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
    views +
    colXml +
    '<sheetData>' +
    out.join('') +
    '</sheetData></worksheet>'
  );
}

function buildXlsx(sheets) {
  const files = [];
  const sheetOverrides = [];
  const workbookSheets = [];
  const rels = [];
  sheets.forEach((s, i) => {
    const id = i + 1;
    sheetOverrides.push(
      '<Override PartName="/xl/worksheets/sheet' + id + '.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>'
    );
    workbookSheets.push('<sheet name="' + escXml(s.name) + '" sheetId="' + id + '" r:id="rId' + id + '"/>');
    rels.push(
      '<Relationship Id="rId' + id + '" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet' + id + '.xml"/>'
    );
  });
  const stylesRid = sheets.length + 1;
  rels.push(
    '<Relationship Id="rId' + stylesRid + '" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>'
  );
  files.push({
    name: '[Content_Types].xml',
    data:
      XML_HEAD +
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
      sheetOverrides.join('') +
      '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
      '</Types>',
  });
  files.push({
    name: '_rels/.rels',
    data:
      XML_HEAD +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
      '</Relationships>',
  });
  files.push({
    name: 'xl/workbook.xml',
    data:
      XML_HEAD +
      '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
      '<sheets>' +
      workbookSheets.join('') +
      '</sheets></workbook>',
  });
  files.push({
    name: 'xl/_rels/workbook.xml.rels',
    data: XML_HEAD + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' + rels.join('') + '</Relationships>',
  });
  files.push({ name: 'xl/styles.xml', data: STYLES });
  sheets.forEach((s, i) => files.push({ name: 'xl/worksheets/sheet' + (i + 1) + '.xml', data: sheetXml(s) }));
  return zip(files);
}

// ------------------------------------------------------------------ 读 xlsx

function parseSharedStrings(xml) {
  const out = [];
  if (!xml) return out;
  const re = /<si\b[^>]*>([\s\S]*?)<\/si>/g;
  let m;
  while ((m = re.exec(xml))) out.push(parseTextRuns(m[1]));
  return out;
}

function parseSheetXml(xml, shared) {
  const rows = [];
  const rowRe = /<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/g;
  let rm;
  let auto = 0;
  while ((rm = rowRe.exec(xml))) {
    auto += 1;
    const attrs = rm[1] || '';
    const inner = rm[2] || '';
    const rAttr = (attrs.match(/\br="(\d+)"/) || [])[1];
    const number = rAttr ? Number(rAttr) : auto;
    const cells = [];
    let lastCol = -1;
    const cellRe = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;
    let cm;
    while ((cm = cellRe.exec(inner))) {
      const cattrs = cm[1] || '';
      const body = cm[2] || '';
      const ref = (cattrs.match(/\br="([A-Z]+)\d+"/) || [])[1];
      const col = ref ? colIndex(ref) : lastCol + 1;
      lastCol = col;
      const t = (cattrs.match(/\bt="([^"]*)"/) || [])[1] || '';
      const vRaw = (body.match(/<v\b[^>]*>([\s\S]*?)<\/v>/) || [])[1];
      let val;
      if (t === 's') {
        const idx = Number(vRaw);
        val = shared[idx] !== undefined ? shared[idx] : '';
      } else if (t === 'inlineStr') {
        val = parseTextRuns(body);
      } else if (t === 'str') {
        val = decXml(vRaw || '');
      } else if (t === 'b') {
        val = String(vRaw || '').trim() === '1';
      } else if (t === 'e') {
        val = decXml(vRaw || '');
      } else {
        if (vRaw === undefined) val = '';
        else if (String(vRaw).trim() !== '' && Number.isFinite(Number(vRaw))) val = Number(vRaw);
        else val = decXml(vRaw);
      }
      cells[col] = val;
    }
    const arr = [];
    for (let i = 0; i < cells.length; i += 1) arr[i] = cells[i] === undefined ? '' : cells[i];
    rows.push({ number, cells: arr });
  }
  return rows;
}

function readXlsx(buf) {
  const files = unzip(buf);
  const text = (name) => {
    const b = files.get(name);
    return b ? b.toString('utf8') : '';
  };
  const shared = parseSharedStrings(text('xl/sharedStrings.xml'));

  const relMap = {};
  const relXml = text('xl/_rels/workbook.xml.rels');
  const relRe = /<Relationship\b[^>]*>/g;
  let m;
  while ((m = relRe.exec(relXml))) {
    const tag = m[0];
    const id = (tag.match(/\bId="([^"]+)"/) || [])[1];
    const target = (tag.match(/\bTarget="([^"]+)"/) || [])[1];
    if (id && target) relMap[id] = target;
  }

  const sheets = [];
  const wb = text('xl/workbook.xml');
  const sheetRe = /<sheet\b[^>]*>/g;
  while ((m = sheetRe.exec(wb))) {
    const tag = m[0];
    const name = decXml((tag.match(/\bname="([^"]*)"/) || [])[1] || '');
    const rid = (tag.match(/\br:id="([^"]+)"/) || [])[1] || '';
    let target = relMap[rid] || '';
    if (!target) target = 'worksheets/sheet' + (sheets.length + 1) + '.xml';
    target = target.replace(/^\/+/, '').replace(/^\.\//, '');
    const path = target.startsWith('xl/') ? target : 'xl/' + target;
    sheets.push({ name, path });
  }
  if (!sheets.length) {
    for (const name of files.keys()) {
      if (/^xl\/worksheets\/sheet\d+\.xml$/.test(name)) sheets.push({ name: name.split('/').pop(), path: name });
    }
  }
  return sheets.map((s) => {
    const xml = text(s.path);
    return { name: s.name, rows: xml ? parseSheetXml(xml, shared) : [] };
  });
}

// ------------------------------------------------------------------ 知识库映射

const pad2 = (n) => String(n).padStart(2, '0');

function fmtTime(ms) {
  const n = Number(ms);
  if (!n) return '';
  const d = new Date(n);
  if (Number.isNaN(d.getTime())) return '';
  return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
}

const HEADERS = [
  { key: 'id', header: '编号', width: 24 },
  { key: 'category', header: '分类', width: 12 },
  { key: 'content', header: '内容', width: 60, wrap: true },
  { key: 'note', header: '备注', width: 30, wrap: true },
  { key: 'effective', header: '生效', width: 13 },
  { key: 'expires', header: '失效', width: 13 },
  { key: 'source', header: '来源', width: 12 },
  { key: 'createdAt', header: '创建时间', width: 18 },
  { key: 'updatedAt', header: '更新时间', width: 18 },
];

const GUIDE = [
  ['编号', '导出时自动生成；导入时用它匹配原条目。改内容请保留编号；新加一行可不填编号（或留空）→ 当作新增'],
  ['分类', '选品 / Listing / 广告 / 仓储备货 / 售后 / 工作流 / 其他（其它值会归到「其他」）'],
  ['内容', '必填，一条一条规则，最多 2000 字'],
  ['备注', '可留空'],
  ['生效', '格式 YYYY-MM-DD；留空 = 立即生效'],
  ['失效', '格式 YYYY-MM-DD；留空 = 不过期；不能早于生效'],
  ['来源', '手写 / 对话总结 / 报告摘录'],
  ['创建时间', '只读，导入时忽略'],
  ['更新时间', '只读，导入时忽略'],
];

const GUIDE_ROWS = [
  ['导入规则', '有编号且在知识库里 → 更新该条；没有编号或编号不存在 → 新增一条；表里没有的条目不会被删除'],
  ['导出范围', '当前知识库所有未删除的条目（含未生效、已过期）'],
].concat(GUIDE.map(([k, v]) => ['字段 · ' + k, v]));

const FIELD_ALIASES = {
  编号: 'id',
  id: 'id',
  ID: 'id',
  分类: 'category',
  category: 'category',
  内容: 'content',
  content: 'content',
  备注: 'note',
  note: 'note',
  生效: 'effective',
  生效时间: 'effective',
  生效日期: 'effective',
  effective: 'effective',
  失效: 'expires',
  失效时间: 'expires',
  失效日期: 'expires',
  expires: 'expires',
  来源: 'source',
  source: 'source',
  创建时间: 'createdAt',
  createdAt: 'createdAt',
  更新时间: 'updatedAt',
  updatedAt: 'updatedAt',
};

function toXlsx(items) {
  const rows = (items || []).map((it) => [
    it.id,
    it.category,
    it.content,
    it.note || '',
    it.effective || '',
    it.expires || '',
    it.source || '手写',
    fmtTime(it.createdAt),
    fmtTime(it.updatedAt),
  ]);
  return buildXlsx([
    { name: '知识库', columns: HEADERS, rows },
    {
      name: '填写说明',
      columns: [
        { header: '项目', width: 18 },
        { header: '说明', width: 92, wrap: true },
      ],
      rows: GUIDE_ROWS,
    },
  ]);
}

function serialToDate(n) {
  const days = Math.floor(Number(n));
  const ms = (days - 25569) * 86400000;
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return '';
  return d.getUTCFullYear() + '-' + pad2(d.getUTCMonth() + 1) + '-' + pad2(d.getUTCDate());
}

function normDate(v) {
  if (v === null || v === undefined || v === '') return '';
  if (typeof v === 'number') {
    if (v > 20000 && v < 80000) return serialToDate(v);
    return String(v);
  }
  const s = String(v).trim();
  if (!s) return '';
  const m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[ T].*)?$/);
  if (m) return m[1] + '-' + pad2(m[2]) + '-' + pad2(m[3]);
  if (/^\d{5}(\.\d+)?$/.test(s)) return serialToDate(Number(s));
  return s;
}

function parseRows(buf) {
  if (!Buffer.isBuffer(buf)) buf = Buffer.from(buf || []);
  if (buf.length < 4 || buf[0] !== 0x50 || buf[1] !== 0x4b) {
    throw Object.assign(new Error('不是有效的 .xlsx 文件（请在 Excel/WPS 里另存为 .xlsx 再试）'), { status: 400 });
  }
  let sheets;
  try {
    sheets = readXlsx(buf);
  } catch (err) {
    throw Object.assign(new Error('xlsx 解析失败：' + err.message), { status: 400 });
  }
  if (!sheets.length) throw Object.assign(new Error('xlsx 里没有工作表'), { status: 400 });
  const sheet = sheets.find((s) => s.name === '知识库') || sheets[0];

  let headerIdx = -1;
  let colMap = null;
  for (let i = 0; i < Math.min(sheet.rows.length, 8); i += 1) {
    const cells = sheet.rows[i].cells || [];
    const map = {};
    cells.forEach((v, ci) => {
      const key = FIELD_ALIASES[String(v == null ? '' : v).trim()];
      if (key) map[ci] = key;
    });
    if (Object.values(map).includes('content')) {
      headerIdx = i;
      colMap = map;
      break;
    }
  }
  if (headerIdx < 0 || !colMap) {
    throw Object.assign(new Error('表头里找不到「内容」列——请用页面「导出 Excel」得到的文件来改'), { status: 400 });
  }

  const rows = [];
  for (let i = headerIdx + 1; i < sheet.rows.length; i += 1) {
    const row = sheet.rows[i];
    const cells = row.cells || [];
    const rec = { rowNo: row.number || i + 1, id: '', category: '', content: '', note: '', effective: '', expires: '', source: '' };
    let any = false;
    for (const [ci, key] of Object.entries(colMap)) {
      if (key === 'createdAt' || key === 'updatedAt') continue;
      let v = cells[Number(ci)];
      if (v === undefined || v === null) v = '';
      if (key === 'effective' || key === 'expires') v = normDate(v);
      else v = String(v);
      if (String(v).trim() !== '') any = true;
      rec[key] = v;
    }
    if (!any) continue;
    rows.push(rec);
  }
  return { rows };
}

module.exports = { toXlsx, parseRows, readXlsx, buildXlsx, unzip, zip };
