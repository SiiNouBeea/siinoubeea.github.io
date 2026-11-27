/* ============================================================
   app.js — Excel / CSV 合并工具（网页版）
   ------------------------------------------------------------
   与原桌面版流程一致：
     阶段一  xlsx 流式转 CSV（表头按名称对齐、日期还原、长数字保精度）
     阶段二  多个 CSV 流式合并（表头一致直通 / 不一致按名称并集）
     可选    输出 .xlsx（超过 104 万行自动分表）
   中间文件写进 OPFS（浏览器私有文件系统），不占内存、不上传。
   ============================================================ */

import { openXlsx, writeXlsx, writeXlsxSheets, sanitizeSheetName, looksLikeHeader, alignRow } from './xlsx.js';
import { ZipWriter } from './zip.js';
import {
  CsvWriter, csvStream, csvStreamEncoded, readCsvHeader, formatBytes, formatDuration,
} from './csv.js';

/* ---------------- DOM ---------------- */
const $ = (id) => document.getElementById(id);
const dropZone = $('dropZone');
const fileListEl = $('fileList');
const folderListEl = $('folderList');
const fileHint = $('fileHint');
const logBox = $('logBox');
const barFill = document.querySelector('.bar-fill');
const stageText = $('stageText');
const pctText = $('pctText');
const btnRun = $('btnRun');
const btnToCsv = $('btnToCsv');
const btnMergeCsv = $('btnMergeCsv');
const btnBatchRun = $('btnBatchRun');
const btnCancel = $('btnCancel');
const resultPanel = $('resultPanel');
const resultBody = $('resultBody');

const state = {
  files: [],
  folders: [],       // 文件夹批量任务 [{id, name, files:[{name,size,kind,file}]}]
  busy: false,
  cancelled: false,
  seq: 0,
  store: null,       // 保留给「下载中间 CSV」用
  keepNames: null,
};

class CancelError extends Error {
  constructor() { super('已取消'); this.name = 'CancelError'; }
}

/* ---------------- 日志 ---------------- */
let userScrolledUp = false;
logBox.addEventListener('scroll', () => {
  userScrolledUp = logBox.scrollHeight - logBox.scrollTop - logBox.clientHeight > 40;
});

function pushLine(text, cls) {
  const line = document.createElement('div');
  if (cls) line.className = cls;
  line.textContent = text;
  logBox.appendChild(line);
  while (logBox.childElementCount > 3000) logBox.removeChild(logBox.firstChild);
  if (!userScrolledUp) logBox.scrollTop = logBox.scrollHeight;
}

const log = (m = '') => pushLine(m, '');
const logWarn = (m) => pushLine(m, 'log-warn');
const logErr = (m) => pushLine(m, 'log-err');

function clearLog() {
  logBox.textContent = '';
  userScrolledUp = false;
}

/* ---------------- 进度 ---------------- */
const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);

function setProgress(pct, stage) {
  const p = Math.max(0, Math.min(100, pct));
  barFill.style.width = p.toFixed(2) + '%';
  pctText.textContent = p.toFixed(0) + '%';
  if (stage) stageText.textContent = stage;
}

/* ---------------- 执行上下文 ---------------- */
const ctx = {
  from: 0,
  to: 100,
  fileIndex: 0,
  fileCount: 1,
  fileLabel: '',
  range(from, to) { this.from = from; this.to = to; },
  file(i, count, label) { this.fileIndex = i; this.fileCount = count; this.fileLabel = label; },
  sub(frac = 0, label) {
    const f = clamp01(frac);
    const overall = (this.fileIndex + f) / Math.max(1, this.fileCount);
    setProgress(this.from + (this.to - this.from) * overall,
      label || (this.fileLabel ? `${this.fileLabel}　${Math.round(f * 100)}%` : ''));
  },
  cancelled() { return state.cancelled; },
  log,
  logWarn,
  logErr,
};

/* ---------------- 文件列表 ---------------- */
const KIND_LABEL = { xlsx: 'Excel', csv: 'CSV' };

function kindOf(name) {
  const n = name.toLowerCase();
  if (n.endsWith('.xlsx') || n.endsWith('.xlsm')) return 'xlsx';
  if (n.endsWith('.csv')) return 'csv';
  if (n.endsWith('.xls')) return 'xls-old';
  return null;
}

const isTempFile = (name) => name.split('/').pop().startsWith('~$');

function addFiles(list) {
  let added = 0;
  let skipped = 0;
  const seen = new Set(state.files.map((f) => f.name + '|' + f.size));
  for (const f of list) {
    const base = f.name.split(/[\\/]/).pop();
    if (isTempFile(base)) { skipped++; continue; }
    const kind = kindOf(base);
    if (kind === 'xls-old') {
      logWarn(`跳过（老的 .xls 格式，请先另存为 .xlsx）：${base}`);
      skipped++;
      continue;
    }
    if (!kind) { skipped++; continue; }
    const key = base + '|' + f.size;
    if (seen.has(key)) { skipped++; continue; }
    seen.add(key);
    state.files.push({ id: ++state.seq, name: base, size: f.size, kind, file: f });
    added++;
  }
  renderFiles();
  if (added) log(`添加 ${added} 个文件，当前共 ${state.files.length} 个` + (skipped ? `（跳过 ${skipped} 个）` : ''));
  else if (skipped) logWarn(`没有可添加的文件（跳过 ${skipped} 个）`);
}

function renderFiles() {
  fileListEl.textContent = '';
  for (const f of state.files) {
    const li = document.createElement('li');
    li.className = 'file-item';

    const dot = document.createElement('span');
    dot.className = 'file-kind file-kind-' + f.kind;
    dot.textContent = KIND_LABEL[f.kind];

    const nm = document.createElement('span');
    nm.className = 'file-name';
    nm.textContent = f.name;
    nm.title = f.name;

    const sz = document.createElement('span');
    sz.className = 'file-size';
    sz.textContent = formatBytes(f.size);

    const del = document.createElement('button');
    del.className = 'file-del';
    del.type = 'button';
    del.setAttribute('aria-label', '移除');
    del.textContent = '×';
    del.addEventListener('click', () => {
      if (state.busy) return;
      state.files = state.files.filter((x) => x.id !== f.id);
      renderFiles();
    });

    li.append(dot, nm, sz, del);
    fileListEl.appendChild(li);
  }

  const excelCount = state.files.filter((f) => f.kind === 'xlsx').length;
  const csvCount = state.files.filter((f) => f.kind === 'csv').length;
  const total = state.files.reduce((a, f) => a + f.size, 0);
  fileHint.textContent = state.files.length
    ? `共 ${state.files.length} 个文件（Excel ${excelCount} · CSV ${csvCount}），合计 ${formatBytes(total)}`
    : '尚未选择文件，可直接把文件或文件夹拖到这里';
  dropZone.classList.toggle('has-files', state.files.length > 0);
}

/* ---------------- 文件夹批量任务 ---------------- */
function renderFolders() {
  folderListEl.textContent = '';
  for (const t of state.folders) {
    const li = document.createElement('li');
    li.className = 'file-item';

    const dot = document.createElement('span');
    dot.className = 'file-kind file-kind-folder';
    dot.textContent = '📁';

    const nm = document.createElement('span');
    nm.className = 'file-name';
    nm.textContent = `${t.name}（${t.files.length} 个文件）`;
    nm.title = t.name + '：' + t.files.map((f) => f.name).join('、');

    const del = document.createElement('button');
    del.className = 'file-del';
    del.type = 'button';
    del.setAttribute('aria-label', '移除');
    del.textContent = '×';
    del.addEventListener('click', () => {
      if (state.busy) return;
      state.folders = state.folders.filter((x) => x.id !== t.id);
      renderFolders();
    });

    li.append(dot, nm, del);
    folderListEl.appendChild(li);
  }

  const total = state.folders.reduce((a, t) => a + t.files.length, 0);
  const hint = $('folderHint');
  if (hint) {
    hint.textContent = state.folders.length
      ? `共 ${state.folders.length} 个文件夹、${total} 个文件；每个文件夹合并成一个「文件夹名.xlsx」`
      : '尚未添加文件夹（也可把文件夹直接拖进上方拖放区）';
  }
}

function addFolder(name, fileList) {
  const items = [];
  let skipped = 0;
  for (const f of fileList) {
    const base = f.name.split(/[\\/]/).pop();
    if (isTempFile(base)) { skipped++; continue; }
    const kind = kindOf(base);
    if (!kind) { skipped++; continue; }
    if (kind === 'xls-old') {
      logWarn(`跳过（老的 .xls 格式）：${name}/${base}`);
      skipped++;
      continue;
    }
    items.push({ name: base, size: f.size, kind, file: f });
  }
  if (!items.length) {
    logWarn(`文件夹「${name}」里没有可合并的 xlsx / csv 文件` + (skipped ? `（跳过 ${skipped} 个）` : ''));
    return;
  }
  const dup = state.folders.some((t) => t.name === name && t.files.length === items.length);
  if (dup) { logWarn(`文件夹「${name}」已添加过，跳过`); return; }
  state.folders.push({ id: ++state.seq, name, files: items });
  renderFolders();
  log(`已添加文件夹「${name}」（${items.length} 个文件${skipped ? `，跳过 ${skipped} 个` : ''}）`);
}

async function collectFromDirHandle(dir, out, depth = 0) {
  if (depth > 6) return;
  for await (const h of dir.values()) {
    if (h.kind === 'file') {
      try { out.push(await h.getFile()); } catch (_) { /* 忽略单个文件错误 */ }
    } else if (h.kind === 'directory') {
      await collectFromDirHandle(h, out, depth + 1);
    }
  }
}

/* ---------------- 拖拽 / 选择 ---------------- */
function collectEntry(entry, out, depth = 0) {
  return new Promise((resolve) => {
    if (!entry || depth > 6) return resolve();
    if (entry.isFile) {
      entry.file((f) => { out.push(f); resolve(); }, () => resolve());
      return;
    }
    if (entry.isDirectory) {
      const reader = entry.createReader();
      const all = [];
      const readBatch = () => {
        reader.readEntries(async (batch) => {
          if (!batch.length) {
            for (const e of all) await collectEntry(e, out, depth + 1);
            resolve();
            return;
          }
          all.push(...batch);
          readBatch();
        }, () => resolve());
      };
      readBatch();
      return;
    }
    resolve();
  });
}

['dragenter', 'dragover'].forEach((ev) => {
  dropZone.addEventListener(ev, (e) => { e.preventDefault(); dropZone.classList.add('dragging'); });
});
['dragleave', 'drop'].forEach((ev) => {
  dropZone.addEventListener(ev, (e) => { e.preventDefault(); dropZone.classList.remove('dragging'); });
});
dropZone.addEventListener('drop', async (e) => {
  const dt = e.dataTransfer;
  if (!dt || state.busy) return;
  const items = dt.items;
  if (items && items.length && items[0].webkitGetAsEntry) {
    const entries = [];
    for (const it of items) {
      const en = it.webkitGetAsEntry && it.webkitGetAsEntry();
      if (en) entries.push(en);
    }
    // 文件夹 → 每个顶层文件夹一个批量任务；文件 → 平铺列表
    const flat = [];
    let folderCount = 0;
    for (const en of entries) {
      if (en.isDirectory) {
        const out = [];
        await collectEntry(en, out);
        if (out.length) { addFolder(en.name, out); folderCount++; }
      } else if (en.isFile) {
        await collectEntry(en, flat);
      }
    }
    if (flat.length) addFiles(flat);
    if (folderCount) log(`拖入的 ${folderCount} 个文件夹已加入「文件夹批量合并」，其文件不再进入普通列表。`);
  } else if (dt.files) {
    addFiles([...dt.files]);
  }
});

/* ---------------- 临时存储（OPFS 优先，失败回落内存） ---------------- */
class MemoryStore {
  constructor() { this.map = new Map(); }
  async create(name) {
    const chunks = [];
    let size = 0;
    this.map.set(name, chunks);
    return {
      name,
      write: async (u8) => { chunks.push(u8.slice()); size += u8.length; },
      close: async () => {},
      get size() { return size; },
    };
  }
  async blob(name) { return new Blob(this.map.get(name) || [], { type: 'text/csv' }); }
  async dispose() { this.map.clear(); }
}

class OpfsStore {
  constructor(dir) { this.dir = dir; }
  async create(name) {
    const fh = await this.dir.getFileHandle(name, { create: true });
    const w = await fh.createWritable();
    let size = 0;
    let closed = false;
    return {
      name,
      write: async (u8) => { await w.write(u8); size += u8.length; },
      close: async () => { if (!closed) { closed = true; await w.close(); } },
      get size() { return size; },
    };
  }
  async blob(name) {
    const fh = await this.dir.getFileHandle(name);
    return fh.getFile();
  }
  async dispose() {
    try {
      for await (const [name] of this.dir.entries()) {
        try { await this.dir.removeEntry(name, { recursive: true }); } catch (_) { /* 忽略 */ }
      }
    } catch (_) { /* 忽略 */ }
  }
}

async function createTempStore() {
  if (navigator.storage && navigator.storage.getDirectory) {
    try {
      const root = await navigator.storage.getDirectory();
      const dir = await root.getDirectoryHandle('excel-merge-tmp', { create: true });
      const store = new OpfsStore(dir);
      await store.dispose();
      return store;
    } catch (e) {
      console.warn('OPFS 不可用，改用内存临时区', e);
    }
  }
  return new MemoryStore();
}

/* ---------------- 输出目标 ---------------- */
function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

const canPickFile = () => typeof window.showSaveFilePicker === 'function';
const canPickDir = () => typeof window.showDirectoryPicker === 'function';

async function pickOutputFile(suggestName, fmt) {
  if (canPickFile()) {
    try {
      const handle = await window.showSaveFilePicker({
        suggestedName: suggestName,
        types: [fmt === 'xlsx'
          ? { description: 'Excel 工作簿', accept: { 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': ['.xlsx'] } }
          : { description: 'CSV 文件', accept: { 'text/csv': ['.csv'] } }],
      });
      return { handle, name: handle.name, download: false };
    } catch (e) {
      if (e && (e.name === 'AbortError' || e.name === 'NotAllowedError')) return null;
      throw e;
    }
  }
  return { handle: null, name: suggestName, download: true };
}

async function pickOutputDir() {
  if (canPickDir()) {
    try {
      const handle = await window.showDirectoryPicker({ mode: 'readwrite' });
      return { handle, download: false };
    } catch (e) {
      if (e && (e.name === 'AbortError' || e.name === 'NotAllowedError')) return null;
      throw e;
    }
  }
  return { handle: null, download: true };
}

async function fileSink(fileHandle) {
  const w = await fileHandle.createWritable();
  let closed = false;
  return {
    sink: { write: (u8) => w.write(u8) },
    close: async () => { if (!closed) { closed = true; await w.close(); } },
    abort: async () => { if (!closed) { closed = true; try { await w.abort(); } catch (_) { /* 忽略 */ } } },
  };
}

function downloadBlob(blob, name) {
  state.hadDownloads = true;
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 120000);
}

/* ---------------- 选项 / 小工具 ---------------- */
function readOptions() {
  return {
    mergeMode: $('optMerge') ? $('optMerge').value : 'append',
    sheetMode: $('optSheet').value,
    dateMode: $('optDate').value,
    encoding: $('optEncoding').value,
    inputEncoding: $('optInEnc') ? $('optInEnc').value : 'auto',
    outFormat: $('optFormat').value,
    addSource: $('optSource').checked,
    keepParts: $('optParts').checked,
  };
}

/**
 * 生成某个源的行迭代器。
 * - 外部文件：按「输入编码」选项（auto = 嗅探）
 * - 工具自己写出的中间文件：直接用写出时的编码，绝不嗅探
 */
function rowsOf(blob, knownEnc, opts) {
  if (knownEnc) return csvStreamEncoded(blob, knownEnc);
  const forced = opts && opts.inputEncoding && opts.inputEncoding !== 'auto' ? opts.inputEncoding : null;
  return forced ? csvStreamEncoded(blob, forced) : csvStream(blob);
}

function sameArr(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

const withSource = (row, name, addSource) => (addSource ? row.concat([name]) : row);
const shortName = (s, n) => (s.length > n ? s.slice(0, n) + '…' : s.padEnd(n));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 文件名里不能出现的字符替换成下划线 */
const sanitizeFileName = (s) =>
  (String(s).replace(/[\\\/:*?"<>|]/g, '_').replace(/\s+/g, ' ').trim() || '合并结果');

/* ============================================================
   阶段一：单个 xlsx -> CSV
   ============================================================ */
async function convertXlsxToCsv(file, entryName, sink, opts) {
  const book = await openXlsx(file);
  let sheets = book.sheets;
  if (opts.sheetMode === 'first') sheets = sheets.slice(0, 1);
  if (!sheets.length) throw new Error('文件里没有工作表');

  let estTotal = 0;
  for (const sh of sheets) estTotal += await book.declaredRows(sh.path);

  const writer = new CsvWriter(sink, opts.encoding);
  let baseHeader = null;
  let totalRows = 0;
  let done = 0;
  let sheetRows = 0;

  // 每列里「文本型数字」（强制文本 / 文本格式的纯数字）有多少格、非空多少格。
  // 某一列的这类格子过半，就把整列当作文本列，写回 Excel 时不再转数值，
  // 否则 0012 会变成 12、长单号会变成 4.77E+17。
  const colText = [];
  const colFilled = [];
  const countMask = (row, mask) => {
    if (!mask) return;
    for (let i = 0; i < row.length; i++) {
      if (row[i] === '' || row[i] == null) continue;
      colFilled[i] = (colFilled[i] || 0) + 1;
      if (mask[i] === 1) colText[i] = (colText[i] || 0) + 1;
    }
  };

  for (const sh of sheets) {
    if (ctx.cancelled()) throw new CancelError();
    let first = true;
    let sheetHeader = baseHeader;
    let count = 0;

    for await (const { row, mask } of book.sheetRowsWithMask(sh.path, opts.dateMode)) {
      if (ctx.cancelled()) throw new CancelError();
      done++;
      if (done % 5000 === 0) ctx.sub(estTotal ? done / estTotal : 0);
      if (!row.length || !row.some((v) => v !== '')) continue;

      if (first) {
        first = false;
        if (baseHeader === null) {
          if (looksLikeHeader(row)) {
            baseHeader = row.slice();
            sheetHeader = baseHeader;
            await writer.writeRow(withSource(baseHeader, entryName, opts.addSource));
            continue;
          }
          baseHeader = row.map((_, i) => '列' + (i + 1));
          sheetHeader = baseHeader;
          await writer.writeRow(withSource(baseHeader, entryName, opts.addSource));
          log(`    注意：${sh.name} 首行不像表头，已按列号生成列名`);
          countMask(row, mask);
          await writer.writeRow(withSource(row.slice(), entryName, opts.addSource));
          count++;
          continue;
        }
        if (looksLikeHeader(row)) {
          if (row.length === baseHeader.length && !sameArr(row, baseHeader)) {
            log(`    注意：${sh.name} 表头与首个工作表不同，已按表头名对齐`);
          }
          sheetHeader = row.slice();
          continue;
        }
        sheetHeader = baseHeader;
        const aligned = alignRow(row, sheetHeader, baseHeader);
        countMask(aligned, alignRow(mask || [], sheetHeader, baseHeader));
        await writer.writeRow(withSource(aligned, entryName, opts.addSource));
        count++;
        continue;
      }

      const dataRow = alignRow(row, sheetHeader, baseHeader);
      countMask(dataRow, alignRow(mask || [], sheetHeader, baseHeader));
      await writer.writeRow(withSource(dataRow, entryName, opts.addSource));
      count++;
    }

    log(`  ${shortName(sh.name, 20)} ${String(count).padStart(9)} 行`);
    totalRows += count;
    sheetRows += 1;
  }

  await writer.close();
  if (baseHeader === null) throw new Error('没有读到任何表头（文件可能是空的）');

  const textCols = baseHeader.filter((name, i) =>
    colText[i] > 0 && colText[i] * 2 >= (colFilled[i] || 0));

  return { rows: totalRows, bytes: writer.bytes, sheets: sheetRows, textCols };
}

/* ============================================================
   阶段二：合并多个 CSV
   ============================================================ */
async function mergeCsvs(items, writer, opts, meta) {
  const headers = [];
  for (const it of items) headers.push(await readCsvHeader(it.blob));

  const base = headers[0];
  const allSame = !!base && headers.every((h) => h && sameArr(h, base));

  let merged;
  if (allSame) {
    merged = base.slice();
    log('  表头完全一致，按列顺序直通合并');
  } else {
    merged = [];
    for (const h of headers) {
      if (!h) continue;
      for (const c of h) if (!merged.includes(c)) merged.push(c);
    }
    log(`  表头不一致，按表头名重排后合并（并集 ${merged.length} 列）`);
  }

  /* 文本列（源文件里是强制文本 / 文本型数字）按列名求并集，写回 Excel 时保留文本格式 */
  if (meta) {
    const textSet = new Set();
    for (const it of items) {
      if (!it.textCols) continue;
      for (const c of it.textCols) textSet.add(c);
    }
    meta.textCols = merged.filter((c) => textSet.has(c));
  }

  await writer.writeRow(withSource(merged, '', opts.addSource));

  let total = 0;
  for (let i = 0; i < items.length; i++) {
    if (ctx.cancelled()) throw new CancelError();
    ctx.file(i, items.length, items[i].name);
    ctx.sub(0);

    const h = headers[i] || [];
    const mapping = merged.map((c) => h.indexOf(c));
    let first = true;
    let n = 0;

    for await (const row of rowsOf(items[i].blob, items[i].enc, opts)) {
      if (ctx.cancelled()) throw new CancelError();
      if (first) { first = false; ctx.sub(0.05); continue; }
      if (!row.length || !row.some((v) => v !== '')) continue;
      const out = new Array(mapping.length);
      for (let k = 0; k < mapping.length; k++) {
        const idx = mapping[k];
        out[k] = (idx >= 0 && idx < row.length) ? row[idx] : '';
      }
      await writer.writeRow(withSource(out, items[i].name, opts.addSource));
      n++;
      if (n % 20000 === 0) ctx.sub(0.5, `${shortName(items[i].name, 22)} 已 ${n.toLocaleString()} 行`);
    }
    total += n;
    log(`  ${shortName(items[i].name, 30)} ${String(n).padStart(9)} 行`);
    ctx.sub(1);
  }
  return total;
}

/* ============================================================
   合并结果 -> 目标（CSV 直写 / 先合并再写 xlsx）
   ============================================================ */
async function mergeInto(target, fmt, items, store, opts) {
  if (fmt === 'xlsx') {
    const tmpName = '__merged_tmp.csv';
    const tmp = await store.create(tmpName);
    const writer = new CsvWriter(tmp, opts.encoding);
    const meta = {};
    const rows = await mergeCsvs(items, writer, opts, meta);
    await writer.close();
    await tmp.close();
    log(`  合并完成 ${rows.toLocaleString()} 行，正在写入 Excel…`);
    if (meta.textCols && meta.textCols.length) {
      log(`  保留文本格式的列（${meta.textCols.length}）：${meta.textCols.slice(0, 6).join('、')}`
        + (meta.textCols.length > 6 ? ' 等' : ''));
    }
    ctx.range(80, 100);

    const srcBlob = await store.blob(tmpName);
    const onProg = (n) => setProgress(
      80 + 20 * Math.min(0.99, n / Math.max(rows, 1)),
      `写入 Excel：${n.toLocaleString()} 行`,
    );

    if (target.download) {
      const outTmp = await store.create('__out.xlsx');
      await writeXlsx(outTmp, csvStreamEncoded(srcBlob, opts.encoding), {
        shouldCancel: () => state.cancelled,
        onProgress: onProg,
        textCols: meta.textCols,
      });
      await outTmp.close();
      downloadBlob(await store.blob('__out.xlsx'), target.name);
      log(`  已生成 ${target.name} 并开始下载`);
    } else if (target.store) {
      const outTmp = await store.create(target.name);
      await writeXlsx(outTmp, csvStreamEncoded(srcBlob, opts.encoding), {
        shouldCancel: () => state.cancelled,
        onProgress: onProg,
        textCols: meta.textCols,
      });
      await outTmp.close();
    } else {
      const fs = await fileSink(target.handle);
      state.outSink = fs;
      try {
        const res = await writeXlsx(fs.sink, csvStreamEncoded(srcBlob, opts.encoding), {
          shouldCancel: () => state.cancelled,
          onProgress: onProg,
          textCols: meta.textCols,
        });
        await fs.close();
        log(`  Excel 写入完成：${res.sheets} 个工作表`);
      } catch (e) {
        await fs.abort();
        throw e;
      } finally {
        state.outSink = null;
      }
    }
    return rows;
  }

  /* ---- 输出 CSV ---- */
  if (target.download) {
    const tmp = await store.create('__out.csv');
    const writer = new CsvWriter(tmp, opts.encoding);
    const rows = await mergeCsvs(items, writer, opts);
    await writer.close();
    await tmp.close();
    downloadBlob(await store.blob('__out.csv'), target.name);
    return rows;
  }

  if (target.store) {
    const tmp = await store.create(target.name);
    const writer = new CsvWriter(tmp, opts.encoding);
    const rows = await mergeCsvs(items, writer, opts);
    await writer.close();
    await tmp.close();
    return rows;
  }

  const fs = await fileSink(target.handle);
  state.outSink = fs;
  try {
    const writer = new CsvWriter(fs.sink, opts.encoding);
    const rows = await mergeCsvs(items, writer, opts);
    await writer.close();
    await fs.close();
    return rows;
  } catch (e) {
    await fs.abort();
    throw e;
  } finally {
    state.outSink = null;
  }
}

/* ============================================================
   按 sheet 页合并：每个文件一张工作表（表名 = 文件名）
   ============================================================ */
async function mergeIntoSheets(target, items, store, opts) {
  const used = new Set();
  const sheets = items.map((it, idx) => ({
    name: it.name.replace(/\.(xlsx|xlsm|csv)$/i, ''),
    textCols: it.textCols || [],
    rows: (async function* () {
      ctx.sub(idx / Math.max(1, items.length), `写入 ${shortName(it.name, 22)}`);
      yield* rowsOf(it.blob, it.enc, opts);
      ctx.sub((idx + 1) / Math.max(1, items.length), `完成 ${shortName(it.name, 22)}`);
    })(),
  }));

  const doWrite = (sink) => writeXlsxSheets(sink, sheets, {
    shouldCancel: () => state.cancelled,
  });

  if (target.store) {
    const outTmp = await store.create(target.name);
    const res = await doWrite(outTmp);
    await outTmp.close();
    return res.rows;
  }

  if (target.download) {
    const outTmp = await store.create('__out.xlsx');
    const res = await doWrite(outTmp);
    await outTmp.close();
    downloadBlob(await store.blob('__out.xlsx'), target.name);
    log(`  已生成 ${target.name}（${res.sheets} 个工作表）并开始下载`);
    return res.rows;
  }

  const fs = await fileSink(target.handle);
  state.outSink = fs;
  try {
    const res = await doWrite(fs.sink);
    await fs.close();
    log(`  Excel 写入完成：${res.sheets} 个工作表（${sheetNamesText(res.names)}）`);
    return res.rows;
  } catch (e) {
    await fs.abort();
    throw e;
  } finally {
    state.outSink = null;
  }
}

const sheetNamesText = (names) => names.slice(0, 6).join('、') + (names.length > 6 ? ` 等 ${names.length} 个` : '');

/* ============================================================
   把多个临时文件打包成一个 ZIP
   ============================================================ */
async function buildZip(store, outputs, zipName) {
  const t = await store.create(zipName);
  const zw = new ZipWriter({ write: (u8) => t.write(u8) });
  for (const o of outputs) {
    await zw.begin(o.name);
    const blob = await store.blob(o.storeName);
    for await (const chunk of blob.stream()) await zw.write(chunk);
    await zw.end();
  }
  await zw.finish();
  await t.close();
  return store.blob(zipName);
}

/* ============================================================
   主流程
   ============================================================ */
async function runJob(mode) {
  if (state.busy) return;

  const opts = readOptions();
  const files = state.files.slice();

  if (!files.length) {
    logWarn('提示：请先添加要处理的文件。');
    stageText.textContent = '请先添加文件';
    return;
  }
  if (mode === 'merge_csv') {
    if (files.some((f) => f.kind !== 'csv')) {
      logWarn('「仅合并已有 CSV」只能处理 .csv 文件；含 Excel 请用「转换并合并」。');
      return;
    }
  } else if (files.some((f) => f.kind === 'csv')) {
    logWarn('所选文件里包含 CSV；合并 CSV 请点「仅合并已有 CSV」。');
    return;
  }

  /* 按来源文件分 sheet 页（仅 xlsx 输出；CSV 输出下退回数据追加） */
  let sheetsMode = opts.mergeMode === 'sheets' && mode !== 'to_csv';
  if (sheetsMode && mode === 'merge_csv') {
    logWarn('「仅合并已有 CSV」不支持按 sheet 页（sheet 页属于 Excel 概念），已按数据追加合并。');
    sheetsMode = false;
  }
  if (sheetsMode && opts.outFormat !== 'xlsx') {
    log('按 sheet 页合并只支持 Excel 输出，本次已自动切换为 .xlsx。');
  }

  /* ---- 先选输出位置（借用户点击的有效期，和桌面版「另存为」一致） ---- */
  const outFmt = ((opts.outFormat === 'xlsx' || sheetsMode) && mode !== 'to_csv') ? 'xlsx' : 'csv';
  let target = null;
  let dirTarget = null;
  if (mode === 'to_csv') {
    dirTarget = await pickOutputDir();
    if (!dirTarget) return;
  } else {
    const nm = outFmt === 'xlsx' ? `合并结果_${stamp()}.xlsx` : `合并结果_${stamp()}.csv`;
    target = await pickOutputFile(nm, outFmt);
    if (!target) return;
  }

  /* ---- 开始 ---- */
  state.busy = true;
  state.cancelled = false;
  state.outSink = null;
  state.hadDownloads = false;
  hideResult();
  clearLog();
  setBusy(true);
  ctx.range(0, 100);
  setProgress(0, '准备中…');

  const t0 = performance.now();
  let store = null;

  try {
    store = await createTempStore();
    state.store = store;

    /* ========== 仅转 CSV ========== */
    if (mode === 'to_csv') {
      ctx.range(0, 100);
      log(`逐个转成 CSV（不合并），共 ${files.length} 个文件`);
      log('');

      const outputs = [];
      let totalRows = 0;
      let ok = 0;

      for (let i = 0; i < files.length; i++) {
        if (state.cancelled) throw new CancelError();
        const f = files[i];
        const csvName = f.name.replace(/\.(xlsx|xlsm)$/i, '') + '.csv';
        ctx.file(i, files.length, f.name);
        ctx.sub(0);
        log(`[${i + 1}/${files.length}] ${f.name}  (${formatBytes(f.size)})`);

        let handle = null;
        let temp = null;
        try {
          let sink;
          if (dirTarget.handle) {
            handle = await fileSink(await dirTarget.handle.getFileHandle(csvName, { create: true }));
            sink = handle.sink;
          } else {
            temp = await store.create(csvName);
            sink = temp;
          }
          const res = await convertXlsxToCsv(f.file, f.name, sink, opts);
          if (handle) await handle.close();
          else await temp.close();
          totalRows += res.rows;
          ok++;
          outputs.push({ name: csvName, rows: res.rows, temp: !dirTarget.handle });
          log(`  → ${res.rows.toLocaleString()} 行：${csvName}`);
        } catch (e) {
          if (handle) await handle.abort();
          else if (temp) { try { await temp.close(); } catch (_) { /* 忽略 */ } }
          if (e instanceof CancelError) throw e;
          logErr(`  [失败] ${f.name} : ${e.message}`);
        }
        ctx.sub(1);
        log('');
      }

      if (!ok) throw new Error('没有任何文件转换成功，请检查源文件能否正常打开。');

      setProgress(100, '完成');
      log(`完成：${ok} 个文件，合计 ${totalRows.toLocaleString()} 行，用时 ${formatDuration((performance.now() - t0) / 1000)}`);

      if (!dirTarget.handle) {
        for (const o of outputs) {
          downloadBlob(await store.blob(o.name), o.name);
          await new Promise((r) => setTimeout(r, 400));
        }
        log('已逐个触发下载（浏览器可能会询问是否允许下载多个文件）。');
        state.keepNames = outputs.map((o) => o.name);
      } else {
        log('已写入所选文件夹。');
      }

      showResult(outputs.map((o) => ({
        name: o.name, desc: `${o.rows.toLocaleString()} 行`, temp: o.temp,
      })), '转换完成');
      return;
    }

    /* ========== 阶段一 ========== */
    let items = [];
    let partFiles = [];

    if (mode === 'merge_csv') {
      const srcEnc = opts.inputEncoding !== 'auto' ? opts.inputEncoding : null;
      items = files.map((f) => ({ name: f.name, blob: f.file, enc: srcEnc }));
      log(`共 ${files.length} 个 CSV，开始合并`);
      log('');
    } else {
      ctx.range(0, 55);
      log(`阶段 1/2：把 ${files.length} 个 xlsx 转成 CSV（中间文件写入浏览器临时区）`);
      log('');

      let stage1Rows = 0;
      for (let i = 0; i < files.length; i++) {
        if (state.cancelled) throw new CancelError();
        const f = files[i];
        ctx.file(i, files.length, f.name);
        ctx.sub(0);
        log(`[${i + 1}/${files.length}] ${f.name}  (${formatBytes(f.size)})`);

        const partName = `${String(i + 1).padStart(3, '0')}_${f.name.replace(/\.(xlsx|xlsm)$/i, '')}.csv`;
        const t = await store.create(partName);
        try {
          const res = await convertXlsxToCsv(f.file, f.name, t, opts);
          await t.close();
          log(`  → 小计 ${res.rows.toLocaleString()} 行，${formatBytes(res.bytes)}`);
          partFiles.push({ name: partName, textCols: res.textCols });
          stage1Rows += res.rows;
        } catch (e) {
          try { await t.close(); } catch (_) { /* 忽略 */ }
          if (e instanceof CancelError) throw e;
          logErr(`  [失败] ${f.name} : ${e.message}`);
        }
        ctx.sub(1);
        log('');
      }

      if (!partFiles.length) throw new Error('没有任何文件转换成功，请检查源文件能否正常打开。');
      log(`阶段 1 完成：${partFiles.length} 个 CSV，合计 ${stage1Rows.toLocaleString()} 行`);
      log('');

      for (const p of partFiles) {
        items.push({ name: p.name, blob: await store.blob(p.name), enc: opts.encoding, textCols: p.textCols });
      }
    }

    /* ========== 阶段二 ========== */
    ctx.range(55, 80);
    ctx.file(0, 1, '合并中');
    setProgress(55, `阶段 2/2：${sheetsMode ? `按 sheet 页合并 ${items.length} 个文件` : `合并 ${items.length} 个 CSV`}`);
    log(sheetsMode
      ? `阶段 2/2：按 sheet 页合并 ${items.length} 个文件（每个文件一张工作表，表名 = 文件名）`
      : `阶段 2/2：合并 ${items.length} 个 CSV`);

    const mergedRows = sheetsMode
      ? await mergeIntoSheets(target, items, store, opts)
      : await mergeInto(target, outFmt, items, store, opts);
    log('');

    if (sheetsMode && target.handle) {
      // 写 handle 的场景已在 mergeIntoSheets 里记录表名
    } else if (sheetsMode) {
      log(`  工作表：${items.length} 张（表名 = 文件名）`);
    }

    setProgress(100, '完成');
    const secs = (performance.now() - t0) / 1000;
    log('='.repeat(52));
    log(`完成：${mergedRows.toLocaleString()} 行，用时 ${formatDuration(secs)}`);
    log(`输出：${target.name}${target.download ? '（已下载到本机）' : ''}`);
    log('='.repeat(52));

    /* ---- 中间文件 ---- */
    if (mode === 'full' && opts.keepParts) {
      log(`已保留 ${partFiles.length} 个中间 CSV，可在下方逐个下载。`);
      state.keepNames = partFiles.map((p) => p.name);
      showResult(partFiles.map((p) => ({ name: p.name, desc: '中间 CSV', temp: true })), '完成（含中间文件）');
    } else {
      showResult([{ name: target.name, desc: `${mergedRows.toLocaleString()} 行` }], '完成');
    }
  } catch (e) {
    if (e instanceof CancelError || state.cancelled) {
      setProgress(0, '已取消');
      log('');
      logWarn('已取消。');
    } else {
      console.error(e);
      setProgress(0, '失败');
      log('');
      logErr('[错误] ' + (e && e.message ? e.message : String(e)));
      logErr('可以换个文件再试；如果每次都失败，把这段日志发给作者看看。');
    }
  } finally {
    if (state.outSink) { try { await state.outSink.abort(); } catch (_) { /* 忽略 */ } state.outSink = null; }
    const keep = state.keepNames && state.keepNames.length;
    if (store && !keep) {
      // 刚触发过下载：浏览器读取 blob URL 是异步的，稍等再清理临时区，避免下载内容缺失
      if (state.hadDownloads) await sleep(3000);
      try { await store.dispose(); } catch (_) { /* 忽略 */ }
      state.store = null;
    }
    state.busy = false;
    setBusy(false);
  }
}

/* ============================================================
   文件夹批量合并：每个文件夹 -> 一个合并文件（文件名 = 文件夹名）
   可勾选打包为 ZIP
   ============================================================ */
async function runBatch() {
  if (state.busy) return;

  const opts = readOptions();
  let mergeMode = opts.mergeMode;
  let outFmt = opts.outFormat === 'xlsx' ? 'xlsx' : 'csv';
  const folders = state.folders.filter((t) => t.files.length);
  const wantZip = $('optZip') && $('optZip').checked;

  if (!folders.length) {
    logWarn('提示：请先添加至少一个文件夹（按钮添加或直接拖进来）。');
    stageText.textContent = '请先添加文件夹';
    return;
  }
  if (mergeMode === 'sheets' && outFmt !== 'xlsx') {
    outFmt = 'xlsx';
    log('按 sheet 页合并只能输出 Excel，已自动切换为 .xlsx。');
  }

  /* ---- 输出方式：ZIP 打包 / 选目标文件夹 / 逐个下载 ---- */
  let dirHandle = null;
  if (!wantZip && canPickDir()) {
    const picked = await pickOutputDir();
    if (!picked) return;
    dirHandle = picked.handle || null;
  }

  state.busy = true;
  state.cancelled = false;
  state.outSink = null;
  state.hadDownloads = false;
  hideResult();
  clearLog();
  setBusy(true);
  ctx.range(0, 100);
  setProgress(0, '准备中…');

  const t0 = performance.now();
  let store = null;

  try {
    store = await createTempStore();
    const outputs = [];
    const usedOutNames = new Set();

    for (let i = 0; i < folders.length; i++) {
      if (state.cancelled) throw new CancelError();
      const folder = folders[i];
      ctx.range((i / folders.length) * 100, ((i + 1) / folders.length) * 100);
      ctx.file(0, folder.files.length, folder.name);
      ctx.sub(0);

      log(`[${i + 1}/${folders.length}] 文件夹「${folder.name}」 — ${folder.files.length} 个文件`);

      /* ---- 阶段一：xlsx 转 CSV（csv 直接用原文件） ---- */
      const items = [];
      for (let j = 0; j < folder.files.length; j++) {
        if (state.cancelled) throw new CancelError();
        const f = folder.files[j];
        ctx.file(j, folder.files.length, f.name);
        ctx.sub(0);

        if (f.kind === 'csv') {
          items.push({ name: f.name, blob: f.file, enc: opts.inputEncoding !== 'auto' ? opts.inputEncoding : null });
          ctx.sub(1);
          continue;
        }

        const partName = `__b${i}_p${String(j).padStart(3, '0')}_${f.name.replace(/\.(xlsx|xlsm)$/i, '')}.csv`;
        const t = await store.create(partName);
        try {
          const res = await convertXlsxToCsv(f.file, f.name, t, opts);
          await t.close();
          items.push({
            name: f.name,
            blob: await store.blob(partName),
            enc: opts.encoding,
            textCols: res.textCols,
          });
        } catch (e) {
          try { await t.close(); } catch (_) { /* 忽略 */ }
          if (e instanceof CancelError) throw e;
          logErr(`  [失败] ${f.name} : ${e.message}`);
        }
        ctx.sub(1);
      }

      if (!items.length) {
        logErr(`  文件夹「${folder.name}」没有合并成功的文件，已跳过`);
        continue;
      }

      /* ---- 输出名 = 文件夹名，重名自动加序号 ---- */
      let outName = sanitizeFileName(folder.name) + '.' + outFmt;
      let k = 2;
      while (usedOutNames.has(outName.toLowerCase())) {
        outName = `${sanitizeFileName(folder.name)}(${k++}).${outFmt}`;
      }
      usedOutNames.add(outName.toLowerCase());

      /* ---- 阶段二：合并 ---- */
      log(`  合并方式：${mergeMode === 'sheets' ? '每个文件一个 sheet 页（表名 = 文件名）' : '数据追加'} → ${outName}`);
      let target;
      if (dirHandle) {
        target = { handle: await dirHandle.getFileHandle(outName, { create: true }), name: outName };
      } else {
        target = { store: true, name: outName };
      }

      const rows = mergeMode === 'sheets'
        ? await mergeIntoSheets(target, items, store, opts)
        : await mergeInto(target, outFmt, items, store, opts);

      outputs.push({ name: outName, storeName: outName, rows, folder: folder.name });
      log(`  → ${outName}：${rows.toLocaleString()} 行`);
      ctx.sub(1);
      log('');
    }

    if (!outputs.length) throw new Error('没有任何文件夹合并成功。');

    /* ---- 交付 ---- */
    if (wantZip) {
      const zipName = `合并结果_${stamp()}.zip`;
      ctx.range(95, 100);
      ctx.file(0, 1, '打包 ZIP');
      setProgress(95, `打包 ${outputs.length} 个文件为 ZIP…`);
      const blob = await buildZip(store, outputs, zipName);
      downloadBlob(blob, zipName);
      log(`已生成 ${zipName}（${formatBytes(blob.size)}，含 ${outputs.length} 个合并文件）并开始下载`);
      showResult([{ name: zipName, desc: `${outputs.length} 个文件 · ${formatBytes(blob.size)}` }], '批量合并完成（ZIP）');
    } else if (dirHandle) {
      log(`已把 ${outputs.length} 个文件写入所选文件夹。`);
      showResult(outputs.map((o) => ({ name: o.name, desc: `${o.rows.toLocaleString()} 行 · ${o.folder}` })), '批量合并完成');
    } else {
      for (const o of outputs) {
        downloadBlob(await store.blob(o.storeName), o.name);
        await sleep(400);
      }
      log('已逐个触发下载（浏览器可能会询问是否允许下载多个文件）。');
      showResult(outputs.map((o) => ({ name: o.name, desc: `${o.rows.toLocaleString()} 行` })), '批量合并完成');
    }

    setProgress(100, '完成');
    const secs = (performance.now() - t0) / 1000;
    log('='.repeat(52));
    log(`全部完成：${outputs.length} 个文件夹，用时 ${formatDuration(secs)}`);
    log('='.repeat(52));
  } catch (e) {
    if (e instanceof CancelError || state.cancelled) {
      setProgress(0, '已取消');
      log('');
      logWarn('已取消。');
    } else {
      console.error(e);
      setProgress(0, '失败');
      log('');
      logErr('[错误] ' + (e && e.message ? e.message : String(e)));
    }
  } finally {
    if (state.outSink) { try { await state.outSink.abort(); } catch (_) { /* 忽略 */ } state.outSink = null; }
    if (store) {
      // 刚触发过下载：浏览器读取 blob URL 是异步的，稍等再清理临时区
      if (state.hadDownloads) await sleep(3000);
      try { await store.dispose(); } catch (_) { /* 忽略 */ }
      state.store = null;
    }
    state.busy = false;
    setBusy(false);
  }
}

/* ---------------- 结果面板 ---------------- */
function hideResult() {
  resultPanel.hidden = true;
  resultBody.textContent = '';
  state.keepNames = null;
}

function showResult(items, title) {
  resultPanel.hidden = false;
  resultBody.textContent = '';

  const h = document.createElement('p');
  h.className = 'result-title';
  h.textContent = title;
  resultBody.appendChild(h);

  for (const it of items) {
    const row = document.createElement('div');
    row.className = 'result-row';

    const name = document.createElement('span');
    name.className = 'result-name';
    name.textContent = it.name;

    const desc = document.createElement('span');
    desc.className = 'result-desc';
    desc.textContent = it.desc || '';

    row.append(name, desc);

    if (it.temp) {
      const btn = document.createElement('button');
      btn.className = 'btn btn-secondary btn-sm';
      btn.type = 'button';
      btn.textContent = '下载';
      btn.addEventListener('click', async () => {
        if (!state.store) return;
        try {
          downloadBlob(await state.store.blob(it.name), it.name);
        } catch (e) {
          logErr('下载失败：' + e.message);
        }
      });
      row.appendChild(btn);
    }
    resultBody.appendChild(row);
  }
}

/* ---------------- 按钮状态 ---------------- */
function setBusy(busy) {
  btnRun.disabled = busy;
  btnToCsv.disabled = busy;
  btnMergeCsv.disabled = busy;
  if (btnBatchRun) btnBatchRun.disabled = busy;
  btnCancel.disabled = !busy;
  document.body.classList.toggle('is-busy', busy);
}

/* ---------------- 事件绑定 ---------------- */
$('pickFiles').addEventListener('click', () => $('inputFiles').click());
$('pickFolder').addEventListener('click', () => $('inputFolder').click());
$('pickCsv').addEventListener('click', () => $('inputCsv').click());
$('clearFiles').addEventListener('click', () => {
  if (state.busy) return;
  state.files = [];
  renderFiles();
});

$('inputFiles').addEventListener('change', (e) => { addFiles([...e.target.files]); e.target.value = ''; });
$('inputFolder').addEventListener('change', (e) => { addFiles([...e.target.files]); e.target.value = ''; });
$('inputCsv').addEventListener('change', (e) => { addFiles([...e.target.files]); e.target.value = ''; });

btnRun.addEventListener('click', () => runJob('full'));
btnToCsv.addEventListener('click', () => runJob('to_csv'));
btnMergeCsv.addEventListener('click', () => runJob('merge_csv'));
if (btnBatchRun) btnBatchRun.addEventListener('click', runBatch);
btnCancel.addEventListener('click', () => {
  state.cancelled = true;
  btnCancel.disabled = true;
  stageText.textContent = '正在取消…';
});
$('clearLog').addEventListener('click', clearLog);

if ($('pickBatchFolder')) {
  $('pickBatchFolder').addEventListener('click', async () => {
    if (state.busy) return;
    if (!canPickDir()) {
      logWarn('当前浏览器不支持「选择文件夹」按钮（需要 Chrome / Edge）。可以把文件夹直接拖进上面的拖放区，效果一样。');
      return;
    }
    let handle;
    try {
      handle = await window.showDirectoryPicker();
    } catch (e) {
      if (e && e.name !== 'AbortError' && e.name !== 'NotAllowedError') {
        logErr('选择文件夹失败：' + (e.message || e));
      }
      return;
    }
    try {
      // 扫描直接子文件夹（含可合并文件的才列出）+ 本层散装文件
      const subs = [];
      const rootFiles = [];
      for await (const h of handle.values()) {
        if (h.kind === 'file') {
          try { rootFiles.push(await h.getFile()); } catch (_) { /* 忽略 */ }
        } else if (h.kind === 'directory') {
          const files = [];
          await collectFromDirHandle(h, files);
          if (files.some((f) => {
            const k = kindOf(f.name.split(/[\\/]/).pop());
            return k && k !== 'xls-old';
          })) {
            subs.push({ handle: h, name: h.name, files });
          }
        }
      }
      if (!subs.length) {
        // 没有子文件夹：按老行为直接把整个文件夹作为一个任务
        addFolder(handle.name, rootFiles);
        return;
      }
      openSubFolderModal(handle, subs, rootFiles);
    } catch (e) {
      logErr('读取文件夹失败：' + (e.message || e));
    }
  });
  $('clearFolders').addEventListener('click', () => {
    if (state.busy) return;
    state.folders = [];
    renderFolders();
  });
}

/* ---- 子文件夹勾选弹窗 ---- */
function openSubFolderModal(parent, subs, rootFiles) {
  state.pendingSubs = { parent, subs, rootFiles };
  const mergeableRoot = rootFiles.some((f) => {
    const k = kindOf(f.name.split(/[\\/]/).pop());
    return k && k !== 'xls-old';
  });

  $('sfmParent').textContent =
    `「${parent.name}」下有 ${subs.length} 个含 xlsx / csv 的子文件夹，勾选要加入的（可全选）：`;

  const list = $('sfmList');
  list.textContent = '';
  for (const s of subs) {
    const label = document.createElement('label');
    label.className = 'sfm-item';

    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.className = 'sfm-check';
    cb.checked = true;
    cb.dataset.name = s.name;

    const nm = document.createElement('span');
    nm.className = 'sfm-name';
    nm.textContent = s.name;
    nm.title = s.name + '：' + s.files.map((f) => f.name).join('、');

    const cnt = document.createElement('span');
    cnt.className = 'sfm-count';
    cnt.textContent = s.files.length + ' 个文件';

    label.append(cb, nm, cnt);
    list.appendChild(label);
  }

  const rootCheck = $('sfmIncludeRoot');
  rootCheck.checked = false;
  rootCheck.disabled = !mergeableRoot;
  $('sfmRootLabel').textContent = mergeableRoot
    ? `把「${parent.name}」里的散装文件（${rootFiles.filter((f) => kindOf(f.name.split(/[\\/]/).pop())).length} 个）也作为一个合并任务`
    : '当前文件夹里没有散装的可合并文件';

  $('subFolderModal').classList.remove('hidden');
}

function closeSubFolderModal() {
  $('subFolderModal').classList.add('hidden');
  state.pendingSubs = null;
}

function setupSubFolderModal() {
  if (!$('subFolderModal')) return;
  const close = () => closeSubFolderModal();
  $('sfmClose').addEventListener('click', close);
  $('sfmCancel').addEventListener('click', close);
  $('subFolderModal').addEventListener('click', (e) => {
    if (e.target === $('subFolderModal')) close();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !$('subFolderModal').classList.contains('hidden')) close();
  });

  $('sfmToggleAll').addEventListener('click', () => {
    const boxes = [...document.querySelectorAll('#sfmList .sfm-check')];
    const allChecked = boxes.every((b) => b.checked);
    boxes.forEach((b) => { b.checked = !allChecked; });
  });

  $('sfmConfirm').addEventListener('click', () => {
    const pending = state.pendingSubs;
    if (!pending) return close();
    const checked = [...document.querySelectorAll('#sfmList .sfm-check')]
      .filter((b) => b.checked)
      .map((b) => b.dataset.name);
    let added = 0;
    for (const s of pending.subs) {
      if (checked.includes(s.name)) {
        const before = state.folders.length;
        addFolder(s.name, s.files);
        if (state.folders.length > before) added++;
      }
    }
    if ($('sfmIncludeRoot').checked && !$('sfmIncludeRoot').disabled) {
      const before = state.folders.length;
      addFolder(pending.parent.name, pending.rootFiles);
      if (state.folders.length > before) added++;
    }
    log(added
      ? `已从「${pending.parent.name}」加入 ${added} 个合并任务`
      : '没有勾选任何项');
    close();
  });
}
setupSubFolderModal();

$('optFormat').addEventListener('change', updateFormatHint);
$('optSheet').addEventListener('change', updateFormatHint);
if ($('optMerge')) {
  $('optMerge').addEventListener('change', () => {
    if ($('optMerge').value === 'sheets' && $('optFormat').value !== 'xlsx') {
      $('optFormat').value = 'xlsx';
    }
    updateFormatHint();
  });
}

function updateFormatHint() {
  const fmt = $('optFormat').value;
  const mm = $('optMerge') ? $('optMerge').value : 'append';
  const hint = $('formatHint');
  if (mm === 'sheets') {
    hint.textContent = '按 sheet 页合并：输出固定为 Excel 工作簿，每个文件一张表（表名 = 文件名）';
  } else {
    hint.textContent = fmt === 'xlsx'
      ? 'Excel：单表上限 104 万行，超出自动分表'
      : 'CSV：无行数上限，推荐';
  }
}

/* ---------------- 能力检测 ---------------- */
function initCapability() {
  const miss = [];
  if (typeof DecompressionStream !== 'function') miss.push('DecompressionStream');
  if (typeof CompressionStream !== 'function') miss.push('CompressionStream');
  const capTip = $('capTip');
  if (miss.length) {
    capTip.hidden = false;
    capTip.textContent = `当前浏览器缺少 ${miss.join(' / ')}，无法解析 xlsx。请改用 Chrome / Edge 103+ 或新版 Safari、Firefox。`;
  }
  const saveTip = $('saveTip');
  if (saveTip && !canPickFile()) {
    saveTip.hidden = false;
    saveTip.textContent = '当前浏览器不支持「先选保存位置」，结果会直接下载到默认下载目录；用 Chrome / Edge 可以像桌面版一样先选路径。';
  }
}

initCapability();
updateFormatHint();
renderFiles();
renderFolders();
log('就绪。支持三种玩法：普通合并（追加 / 按 sheet 页）、仅转 CSV、文件夹批量合并（可打包 ZIP）。全部在本机浏览器内完成，文件不会上传。');
