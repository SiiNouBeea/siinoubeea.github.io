/* ============================================================
   app.js — Excel / CSV 合并工具（网页版）
   ------------------------------------------------------------
   与原桌面版流程一致：
     阶段一  xlsx 流式转 CSV（表头按名称对齐、日期还原、长数字保精度）
     阶段二  多个 CSV 流式合并（表头一致直通 / 不一致按名称并集）
     可选    输出 .xlsx（超过 104 万行自动分表）
   中间文件写进 OPFS（浏览器私有文件系统），不占内存、不上传。
   ============================================================ */

import { openXlsx, writeXlsx, writeXlsxSheets, looksLikeHeader, alignRow } from './xlsx.js';
import { ZipWriter } from './zip.js';
import {
  CsvWriter, csvStream, csvStreamEncoded, readCsvHeader, formatBytes, formatDuration,
  repairHeaders, demojibake,
} from './csv.js';

/* ---------------- DOM ---------------- */
const $ = (id) => document.getElementById(id);
const dropZone = $('dropZone');
const taskListEl = $('taskList');
const taskHint = $('taskHint');
const importMenu = $('importMenu');
const pickBtn = $('pickBtn');
const zipRow = $('zipRow');
const logBox = $('logBox');
const barFill = document.querySelector('.bar-fill');
const stageText = $('stageText');
const pctText = $('pctText');
const btnStart = $('btnStart');
const btnCancel = $('btnCancel');
const runHint = $('runHint');
const resultPanel = $('resultPanel');
const resultBody = $('resultBody');

const state = {
  /**
   * 导入任务，导入时归一化：
   *   { kind:'folder', name:'2025年1月', files:[...] }  -> 输出「2025年1月.xlsx」
   *   { kind:'files',  name:'导入的文件', files:[...] } -> 输出「合并结果_时间戳.xlsx」
   */
  tasks: [],
  busy: false,
  cancelled: false,
  seq: 0,
  store: null,       // 保留给「下载中间 CSV」用
  keepNames: null,
  outSink: null,
  hadDownloads: false,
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

/* ---------------- 导入：文件 / 文件夹（统一归一化成任务） ---------------- */
function kindOf(name) {
  const n = name.toLowerCase();
  if (n.endsWith('.xlsx') || n.endsWith('.xlsm')) return 'xlsx';
  if (n.endsWith('.csv')) return 'csv';
  if (n.endsWith('.xls')) return 'xls-old';
  return null;
}

const isTempFile = (name) => name.split('/').pop().startsWith('~$');
const baseNameOf = (name) => String(name).split(/[\\/]/).pop();

/** File 列表 -> 可合并的文件项（跳过临时文件、老 .xls、无关类型） */
function toFileInfos(list) {
  const files = [];
  let skipped = 0;
  for (const f of list) {
    const base = baseNameOf(f.name);
    if (isTempFile(base)) { skipped++; continue; }
    const kind = kindOf(base);
    if (kind === 'xls-old') {
      logWarn(`跳过老 .xls 格式（请先另存为 .xlsx）：${base}`);
      skipped++;
      continue;
    }
    if (!kind) { skipped++; continue; }
    files.push({ name: base, size: f.size, kind, file: f });
  }
  return { files, skipped };
}

/** 散装文件都进同一个「导入的文件」任务 */
function looseTask() {
  let t = state.tasks.find((x) => x.kind === 'files');
  if (!t) {
    t = { id: ++state.seq, kind: 'files', name: '导入的文件', files: [] };
    state.tasks.push(t);
  }
  return t;
}

function addFolderTask(name, files) {
  if (!files.length) return false;
  const dup = state.tasks.some((t) => t.kind === 'folder'
    && t.name === name && t.files.length === files.length);
  if (dup) {
    logWarn(`文件夹「${name}」已经在列表里了，跳过`);
    return false;
  }
  state.tasks.push({ id: ++state.seq, kind: 'folder', name, files });
  return true;
}

function addFiles(list) {
  const { files, skipped } = toFileInfos(list);
  if (!files.length) {
    if (skipped) logWarn(`没有可导入的文件（跳过 ${skipped} 个）`);
    return 0;
  }
  const task = looseTask();
  const seen = new Set(task.files.map((f) => f.name + '|' + f.size));
  let added = 0;
  for (const f of files) {
    const key = f.name + '|' + f.size;
    if (seen.has(key)) continue;
    seen.add(key);
    task.files.push(f);
    added++;
  }
  renderTasks();
  if (added) {
    log(`导入 ${added} 个文件，「导入的文件」现有 ${task.files.length} 个`
      + (skipped ? `（跳过 ${skipped} 个）` : ''));
  } else if (skipped) {
    logWarn(`这些文件都已经导入过了（跳过 ${skipped} 个）`);
  }
  return added;
}

/**
 * 一个文件夹归一化成任务：
 *   没有子文件夹 -> 整个文件夹一个任务（输出「文件夹名.xlsx」）
 *   有子文件夹   -> 每个含可合并文件的子文件夹各一个任务；
 *                   根目录的散装文件再单独算一个任务。
 */
function commitFolder(name, rootFileList, subdirs) {
  const root = toFileInfos(rootFileList).files;
  const subs = [];
  for (const s of subdirs) {
    const files = toFileInfos(s.files).files;
    if (files.length) subs.push({ name: s.name, files });
  }

  let added = 0;
  if (!subs.length) {
    if (addFolderTask(name, root)) added = 1;
    else if (!root.length) logWarn(`文件夹「${name}」里没有可合并的 xlsx / csv`);
    renderTasks();
    return added;
  }
  for (const s of subs) if (addFolderTask(s.name, s.files)) added++;
  if (root.length && addFolderTask(name, root)) added++;
  renderTasks();
  log(`文件夹「${name}」→ ${added} 个任务`);
  return added;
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

/** 目录选择器（showDirectoryPicker）选中的文件夹 */
async function importDirHandle(dirHandle) {
  const rootFiles = [];
  const subs = [];
  for await (const h of dirHandle.values()) {
    if (h.kind === 'file') {
      try { rootFiles.push(await h.getFile()); } catch (_) { /* 忽略 */ }
    } else if (h.kind === 'directory') {
      const files = [];
      await collectFromDirHandle(h, files);
      if (files.length) subs.push({ name: h.name, files });
    }
  }
  commitFolder(dirHandle.name, rootFiles, subs);
}

/* ---------------- 拖拽 / 选择 ---------------- */
function readDirEntries(reader) {
  return new Promise((resolve) => {
    const all = [];
    const next = () => {
      reader.readEntries((batch) => {
        if (!batch.length) return resolve(all);
        all.push(...batch);
        next();
      }, () => resolve(all));
    };
    next();
  });
}

function fileOfEntry(entry) {
  return new Promise((resolve) => entry.file((f) => resolve(f), () => resolve(null)));
}

async function collectDirEntry(dirEntry, out, depth = 0) {
  if (depth > 6) return;
  const entries = await readDirEntries(dirEntry.createReader());
  for (const en of entries) {
    if (en.isFile) {
      const f = await fileOfEntry(en);
      if (f) out.push(f);
    } else if (en.isDirectory) {
      await collectDirEntry(en, out, depth + 1);
    }
  }
}

/** 拖进来的文件夹（webkitGetAsEntry） */
async function importDirEntry(dirEntry) {
  const entries = await readDirEntries(dirEntry.createReader());
  const rootFiles = [];
  const subs = [];
  for (const en of entries) {
    if (en.isFile) {
      const f = await fileOfEntry(en);
      if (f) rootFiles.push(f);
    } else if (en.isDirectory) {
      const files = [];
      await collectDirEntry(en, files);
      if (files.length) subs.push({ name: en.name, files });
    }
  }
  commitFolder(dirEntry.name, rootFiles, subs);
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
  const loose = [];
  if (items && items.length && items[0].webkitGetAsEntry) {
    for (const it of items) {
      const en = it.webkitGetAsEntry && it.webkitGetAsEntry();
      if (!en) continue;
      if (en.isDirectory) await importDirEntry(en);
      else if (en.isFile) {
        const f = await fileOfEntry(en);
        if (f) loose.push(f);
      }
    }
  } else if (dt.files) {
    loose.push(...dt.files);
  }
  if (loose.length) addFiles(loose);
});

/* ---------------- 任务列表 ---------------- */
function taskCount() {
  return state.tasks.filter((t) => t.files.length).length;
}

function renderTasks() {
  taskListEl.textContent = '';

  for (const t of state.tasks) {
    if (!t.files.length) continue;
    const li = document.createElement('li');
    li.className = 'file-item';

    const dot = document.createElement('span');
    dot.className = 'file-kind ' + (t.kind === 'folder' ? 'file-kind-folder' : 'file-kind-task');
    dot.textContent = t.kind === 'folder' ? '📁' : '文件';

    const nm = document.createElement('span');
    nm.className = 'file-name';
    nm.textContent = t.kind === 'folder' ? t.name : `导入的文件（${t.files.length} 个）`;
    nm.title = t.name + '：' + t.files.map((f) => f.name).join('、');

    const meta = document.createElement('span');
    meta.className = 'task-meta';
    meta.textContent = t.kind === 'folder' ? `${t.files.length} 个文件` : '合并成一个';

    const del = document.createElement('button');
    del.className = 'file-del';
    del.type = 'button';
    del.setAttribute('aria-label', '移除');
    del.title = '移除这个任务';
    del.textContent = '×';
    del.addEventListener('click', () => {
      if (state.busy) return;
      state.tasks = state.tasks.filter((x) => x.id !== t.id);
      renderTasks();
    });

    li.append(dot, nm, meta, del);
    taskListEl.appendChild(li);
  }

  dropZone.classList.toggle('has-files', taskCount() > 0);
  updateDropHint();
  updateRunUi();
}

/** 拖放区里那行小字 */
function updateDropHint() {
  const hint = $('fileHint');
  if (!hint) return;
  const n = taskCount();
  if (!n) {
    hint.textContent = '尚未导入，可直接拖入文件或文件夹';
    return;
  }
  const total = state.tasks.reduce((a, t) => a + t.files.length, 0);
  hint.textContent = `已导入 ${n} 个任务、${total} 个文件`;
}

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

/** 去掉「乱码还原后多出来的重复列」，普通的重名列仍然保留 */
function dedupeHeader(names, fixed) {
  const out = [];
  const firstAt = new Map();
  for (let i = 0; i < names.length; i++) {
    const nm = names[i];
    const first = firstAt.get(nm);
    if (first !== undefined) {
      if (fixed.has(i) || fixed.has(first)) continue;   // 同一列的乱码副本
    } else {
      firstAt.set(nm, i);
    }
    out.push(nm);
  }
  return out;
}

async function mergeCsvs(items, writer, opts, meta) {
  const raws = [];
  for (const it of items) raws.push(((await readCsvHeader(it.blob, it.enc)) || []));

  /* 先把各表能确认正常的列名收集起来，再整体还原一次——
     这样「一张表正常、另一张表整片乱码」时，乱码那张也能对上 */
  const knownNames = new Set();
  for (const raw of raws) {
    for (const n of repairHeaders(raw).clean) knownNames.add(n);
  }

  const headers = [];      // 修复乱码后的表头，保持原始列位置
  const repaired = [];     // 每个 part：被还原过的列下标
  let repairedCount = 0;

  for (let p = 0; p < raws.length; p++) {
    const rep = repairHeaders(raws[p], knownNames);
    repairedCount += rep.fixed.size;
    headers.push(rep.names);
    repaired.push(rep.fixed);
  }
  if (repairedCount) {
    log(`  已修正 ${repairedCount} 个乱码表头（UTF-8 被当成 GBK 解的那种）`);
  }

  const base = headers[0];
  const allSame = !!base && headers.every((h) => h && sameArr(h, base));

  let merged;
  if (allSame) {
    merged = dedupeHeader(base, repaired[0]);
    if (merged.length !== base.length) {
      log(`  表头完全一致，忽略 ${base.length - merged.length} 个乱码重复列后直通合并`);
    } else {
      log('  表头完全一致，按列顺序直通合并');
    }
  } else {
    /* 并集；同一列被乱码写了两遍的只留一列（真的重名列仍然保留） */
    merged = [];
    const seen = new Map();     // 名字 -> { part, idx }
    for (let p = 0; p < headers.length; p++) {
      const h = headers[p] || [];
      for (let i = 0; i < h.length; i++) {
        const c = h[i];
        const prev = seen.get(c);
        if (prev) {
          const fromRepair = repaired[p].has(i) || repaired[prev.part].has(prev.idx);
          if (fromRepair) continue;
        } else {
          seen.set(c, { part: p, idx: i });
        }
        merged.push(c);
      }
    }
    log(`  表头不一致，按表头名重排后合并（并集 ${merged.length} 列）`);
  }

  /* 文本列（源文件里是强制文本 / 文本型数字）按列名求并集，写回 Excel 时保留文本格式 */
  if (meta) {
    const textSet = new Set();
    for (const it of items) {
      if (!it.textCols) continue;
      for (const c of it.textCols) textSet.add(demojibake(c));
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
   开始：一个按钮跑完全部任务
   ============================================================ */

/** 输出格式：设置里选「与原文件一致」时跟着导入内容走 */
function resolveFormat(mode) {
  if (mode === 'sheets') return 'xlsx';
  if (mode === 'per_file') return 'csv';
  const want = $('optFormat').value;
  if (want !== 'auto') return want;
  const hasXlsx = state.tasks.some((t) => t.files.some((f) => f.kind === 'xlsx'));
  return hasXlsx ? 'xlsx' : 'csv';
}

const taskLabel = (task) => (task.kind === 'folder' ? `文件夹「${task.name}」` : '导入的文件');

const taskOutputBase = (task) => (task.kind === 'folder'
  ? sanitizeFileName(task.name)
  : `合并结果_${stamp()}`);

function uniqueOutName(base, fmt, used) {
  let name = `${base}.${fmt}`;
  let k = 2;
  while (used.has(name.toLowerCase())) name = `${base}(${k++}).${fmt}`;
  used.add(name.toLowerCase());
  return name;
}

/** 阶段一：把一个任务里的文件读成可合并的 CSV 项（csv 原样直通） */
async function prepareItems(task, store, opts, parts) {
  const items = [];
  for (let j = 0; j < task.files.length; j++) {
    if (state.cancelled) throw new CancelError();
    const f = task.files[j];
    ctx.file(j, task.files.length, f.name);
    ctx.sub(0);
    log(`  · ${f.name}  (${formatBytes(f.size)})`);

    if (f.kind === 'csv') {
      items.push({
        name: f.name,
        blob: f.file,
        enc: opts.inputEncoding !== 'auto' ? opts.inputEncoding : null,
      });
      ctx.sub(1);
      continue;
    }

    const partName = `__p${task.id}_${String(j).padStart(3, '0')}_${f.name.replace(/\.(xlsx|xlsm)$/i, '')}.csv`;
    const t = await store.create(partName);
    try {
      const res = await convertXlsxToCsv(f.file, f.name, t, opts);
      await t.close();
      log(`    → ${res.rows.toLocaleString()} 行`);
      items.push({
        name: f.name,
        blob: await store.blob(partName),
        enc: opts.encoding,
        textCols: res.textCols,
      });
      if (parts) parts.push(partName);
    } catch (e) {
      try { await t.close(); } catch (_) { /* 忽略 */ }
      if (e instanceof CancelError) throw e;
      logErr(`  [失败] ${f.name} : ${e.message}`);
    }
    ctx.sub(1);
  }
  return items;
}

/** 把一段 blob 写进目标文件夹 */
async function writeBlobTo(dirHandle, name, blob) {
  const fs = await fileSink(await dirHandle.getFileHandle(name, { create: true }));
  state.outSink = fs;
  try {
    for await (const chunk of blob.stream()) await fs.sink.write(chunk);
    await fs.close();
  } catch (e) {
    await fs.abort();
    throw e;
  } finally {
    state.outSink = null;
  }
}

async function start() {
  if (state.busy) return;

  const opts = readOptions();
  const tasks = state.tasks.filter((t) => t.files.length);
  if (!tasks.length) {
    logWarn('请先导入文件或文件夹。');
    stageText.textContent = '请先导入';
    return;
  }

  const mode = opts.mergeMode;
  const fmt = resolveFormat(mode);
  const multi = tasks.length > 1;
  const wantZip = multi && mode !== 'per_file' && $('optZip').checked;

  /* ---- 输出位置：开始前一次问清楚，过程中不再弹窗 ---- */
  let dirTarget = null;
  let singleTarget = null;
  if (mode === 'per_file' || (multi && !wantZip)) {
    dirTarget = await pickOutputDir();
    if (!dirTarget) return;
  } else {
    singleTarget = await pickOutputFile(`${taskOutputBase(tasks[0])}.${fmt}`, fmt);
    if (!singleTarget) return;
  }

  /* ---- 开跑 ---- */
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
  const parts = [];

  try {
    store = await createTempStore();
    state.store = store;

    const outputs = [];
    const used = new Set();

    for (let i = 0; i < tasks.length; i++) {
      if (state.cancelled) throw new CancelError();
      const task = tasks[i];
      ctx.range((i / tasks.length) * 100, ((i + 1) / tasks.length) * 100);
      ctx.sub(0);
      log(`[${i + 1}/${tasks.length}] ${taskLabel(task)}（${task.files.length} 个文件）`);

      const items = await prepareItems(task, store, opts, opts.keepParts ? parts : null);
      if (!items.length) {
        logErr(`  ${taskLabel(task)} 没有读取成功的文件，已跳过`);
        log('');
        continue;
      }

      /* ---- 每个文件单独转换（不合并） ---- */
      if (mode === 'per_file') {
        const toDir = !!(dirTarget && dirTarget.handle);
        for (const it of items) {
          if (state.cancelled) throw new CancelError();
          const outName = uniqueOutName(it.name.replace(/\.(xlsx|xlsm|csv)$/i, ''), 'csv', used);
          if (toDir) {
            await writeBlobTo(dirTarget.handle, outName, it.blob);
          } else {
            const tmp = await store.create(outName);
            for await (const chunk of it.blob.stream()) await tmp.write(chunk);
            await tmp.close();
          }
          outputs.push({ name: outName, desc: 'CSV', store: !toDir });
          log(`  → ${outName}`);
        }
        log('');
        continue;
      }

      /* ---- 合并成一个文件 ---- */
      const outName = uniqueOutName(taskOutputBase(task), fmt, used);
      let target;
      let kind;
      if (dirTarget && dirTarget.handle && !wantZip) {
        target = { handle: await dirTarget.handle.getFileHandle(outName, { create: true }), name: outName };
        kind = 'dir';
      } else if (!multi && singleTarget) {
        target = singleTarget;
        kind = singleTarget.download ? 'download' : 'file';
      } else {
        target = { store: true, name: outName };
        kind = 'store';
      }

      const rows = mode === 'sheets'
        ? await mergeIntoSheets(target, items, store, opts)
        : await mergeInto(target, fmt, items, store, opts);

      outputs.push({ name: outName, desc: `${rows.toLocaleString()} 行`, store: kind === 'store' });
      log(`  → ${outName}：${rows.toLocaleString()} 行`);
      log('');
    }

    if (!outputs.length) throw new Error('没有任何文件处理成功，请检查源文件能否正常打开。');

    /* ---- 交付 ---- */
    if (wantZip) {
      const zipName = `合并结果_${stamp()}.zip`;
      ctx.range(95, 100);
      setProgress(95, `打包 ${outputs.length} 个文件为 ZIP…`);
      const blob = await buildZip(store, outputs.map((o) => ({ name: o.name, storeName: o.name })), zipName);
      downloadBlob(blob, zipName);
      log(`已生成 ${zipName}（${formatBytes(blob.size)}，含 ${outputs.length} 个文件）并开始下载`);
      showResult([{ name: zipName, desc: `${outputs.length} 个文件 · ${formatBytes(blob.size)}` }], '完成（ZIP）');
    } else if (dirTarget && dirTarget.handle) {
      log(`已把 ${outputs.length} 个文件写入所选文件夹。`);
      showResult(outputs.map((o) => ({ name: o.name, desc: o.desc })), '完成');
    } else {
      const pending = outputs.filter((o) => o.store);
      for (const o of pending) {
        downloadBlob(await store.blob(o.name), o.name);
        await sleep(300);
      }
      if (pending.length > 1) log('已逐个触发下载（浏览器可能会询问是否允许下载多个文件）。');
      showResult(outputs.map((o) => ({ name: o.name, desc: o.desc })), '完成');
    }

    if (opts.keepParts && parts.length) {
      state.keepNames = parts.slice();
      log(`已保留 ${parts.length} 个中间 CSV，可在下方逐个下载。`);
      showResult(parts.map((n) => ({ name: n, desc: '中间 CSV', temp: true })), '完成（含中间文件）');
    }

    setProgress(100, '完成');
    const secs = (performance.now() - t0) / 1000;
    log('='.repeat(52));
    log(`完成：${outputs.length} 个输出，用时 ${formatDuration(secs)}`);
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

/* ---------------- 按钮状态 / 提示 ---------------- */
function setBusy(busy) {
  document.body.classList.toggle('is-busy', busy);
  btnCancel.hidden = !busy;
  btnCancel.disabled = !busy;
  pickBtn.disabled = busy;
  $('clearAll').disabled = busy;
  updateRunUi();
}

function updateRunUi() {
  const n = taskCount();
  const mode = $('optMerge').value;
  const multi = n > 1;

  zipRow.hidden = !multi || mode === 'per_file';
  if (zipRow.hidden) $('optZip').checked = false;

  btnStart.disabled = state.busy || n === 0;
  $('clearAll').hidden = n === 0;

  if (!n) {
    taskHint.textContent = '还没有导入任务。拖文件或文件夹进来，或点「导入」。';
    runHint.textContent = '先导入文件或文件夹。';
    return;
  }

  const totalFiles = state.tasks.reduce((a, t) => a + t.files.length, 0);
  taskHint.textContent = `共 ${n} 个任务、${totalFiles} 个文件。`
    + (multi ? '每个任务会输出一个文件。' : '');

  if (mode === 'per_file') {
    runHint.textContent = '点开始后会先让你选保存文件夹，一个文件输出一个 CSV。';
  } else if (multi) {
    runHint.textContent = $('optZip').checked
      ? '点开始后直接打包成一个 ZIP 下载。'
      : '点开始后会先让你选保存文件夹，每个任务一个文件写进去。';
  } else {
    runHint.textContent = '点开始后会先让你选保存位置。';
  }
}

/* ---------------- 导入菜单 ---------------- */
function openImportMenu(open) {
  const show = open === undefined ? importMenu.hidden : open;
  importMenu.hidden = !show;
  pickBtn.setAttribute('aria-expanded', show ? 'true' : 'false');
}

pickBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  if (state.busy) return;
  openImportMenu();
});
importMenu.addEventListener('click', (e) => e.stopPropagation());
document.addEventListener('click', () => openImportMenu(false));
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') openImportMenu(false);
});

$('pickFiles').addEventListener('click', () => {
  openImportMenu(false);
  $('inputFiles').click();
});
$('pickFolder').addEventListener('click', () => {
  openImportMenu(false);
  pickWholeFolder();
});
$('pickFolder').title = '选中的文件夹作为一个任务；里面如果有子文件夹，每个子文件夹各算一个任务';

async function pickWholeFolder() {
  if (canPickDir()) {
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
      await importDirHandle(handle);
    } catch (e) {
      logErr('读取文件夹失败：' + (e.message || e));
    }
    return;
  }
  $('inputFolder').click();
}

$('inputFiles').addEventListener('change', (e) => {
  addFiles([...e.target.files]);
  e.target.value = '';
});

/**
 * <input webkitdirectory> 拿到的是一棵文件树：按相对路径的第一层拆成
 * 「根目录文件 + 各子文件夹」，和拖文件夹的行为保持一致。
 */
$('inputFolder').addEventListener('change', (e) => {
  const files = [...e.target.files];
  e.target.value = '';
  if (!files.length) return;

  const rootFiles = [];
  const subMap = new Map();
  let folderName = '';
  for (const f of files) {
    const rel = f.webkitRelativePath || f.name;
    const parts = rel.split('/');
    folderName = folderName || parts[0];
    if (parts.length <= 2) {
      rootFiles.push(f);
    } else {
      const sub = parts[1];
      if (!subMap.has(sub)) subMap.set(sub, []);
      subMap.get(sub).push(f);
    }
  }
  const subs = [...subMap.entries()].map(([name, list]) => ({ name, files: list }));
  commitFolder(folderName || '导入的文件夹', rootFiles, subs);
});

$('clearAll').addEventListener('click', () => {
  if (state.busy) return;
  state.tasks = [];
  renderTasks();
});

btnStart.addEventListener('click', start);
btnCancel.addEventListener('click', () => {
  state.cancelled = true;
  btnCancel.disabled = true;
  stageText.textContent = '正在取消…';
});
$('clearLog').addEventListener('click', clearLog);

/* ---------------- 设置联动 ---------------- */
function updateFormatHint() {
  const mode = $('optMerge').value;
  const hint = $('formatHint');
  const mergeHint = $('mergeHint');
  if (mode === 'sheets') {
    mergeHint.textContent = '每个文件一张工作表，表名 = 文件名';
    hint.textContent = '按 sheet 页合并固定输出 Excel';
  } else if (mode === 'per_file') {
    mergeHint.textContent = '不合并，一个文件一个 CSV';
    hint.textContent = '单独转换固定输出 CSV';
  } else {
    mergeHint.textContent = '所有文件按列名对齐后接在一起';
    hint.textContent = '导入 xlsx 就出 xlsx，导入 csv 就出 csv';
  }
}

$('optMerge').addEventListener('change', () => {
  const mode = $('optMerge').value;
  const fmt = $('optFormat');
  if (mode === 'sheets') {
    fmt.value = 'xlsx';
    fmt.disabled = true;
  } else if (mode === 'per_file') {
    fmt.value = 'csv';
    fmt.disabled = true;
  } else {
    fmt.disabled = false;
  }
  updateFormatHint();
  updateRunUi();
});
$('optFormat').addEventListener('change', updateFormatHint);
$('optZip').addEventListener('change', updateRunUi);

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
  if (!canPickDir()) {
    $('pickFolder').textContent = '选择文件夹（用浏览器目录选择，不支持则用拖入）';
  }
}

initCapability();
updateFormatHint();
renderTasks();
log('就绪。导入文件或文件夹，选好设置，点「开始」就好。全部在本机浏览器内完成，文件不会上传。');