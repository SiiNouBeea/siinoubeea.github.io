/* ============================================================
   csv.js — CSV 读写 / 编码处理
   ------------------------------------------------------------
   * 流式解析（引号、字段内换行、CRLF 全部支持，可跨分片）
   * 输出编码：UTF-8 / UTF-8+BOM / GBK（GBK 用 TextDecoder 反查表构建）
   * 编码嗅探：BOM → UTF-16 / UTF-8；无 BOM 则试 UTF-8，失败回落 GBK
   ============================================================ */

/* ---------------- 基础工具 ---------------- */
export function formatBytes(n) {
  n = Number(n) || 0;
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
  return (i === 0 ? n.toFixed(0) : n.toFixed(1)) + ' ' + units[i];
}

export function formatDuration(sec) {
  sec = Math.max(0, Math.floor(sec));
  if (sec < 60) return sec + ' 秒';
  if (sec < 3600) return Math.floor(sec / 60) + ' 分 ' + (sec % 60) + ' 秒';
  return Math.floor(sec / 3600) + ' 小时 ' + Math.floor((sec % 3600) / 60) + ' 分';
}

async function* readBlobChunks(blob) {
  const reader = blob.stream().getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.length) yield value;
    }
  } finally {
    try { reader.releaseLock(); } catch (_) { /* 忽略 */ }
  }
}

/* ---------------- 编码 ---------------- */
let gbkMap = null;

/** 用 TextDecoder('gbk') 反向建表：Unicode 字符 -> GBK 双字节 */
function buildGbkMap() {
  const dec = new TextDecoder('gbk');
  const map = new Map();
  const buf = new Uint8Array(2);
  for (let lead = 0x81; lead <= 0xfe; lead++) {
    for (let trail = 0x40; trail <= 0xfe; trail++) {
      if (trail === 0x7f) continue;
      buf[0] = lead;
      buf[1] = trail;
      const ch = dec.decode(buf);
      if (ch.length === 1 && ch !== '\uFFFD' && !map.has(ch)) map.set(ch, (lead << 8) | trail);
    }
  }
  return map;
}

export function encodingSupport(enc) {
  if (enc !== 'gbk') return true;
  try { new TextDecoder('gbk'); return true; } catch (_) { return false; }
}

/** 把字符串编码成 GBK 字节；无法映射的字符用 '?' 代替 */
export function encodeGbk(str) {
  if (!gbkMap) gbkMap = buildGbkMap();
  const out = new Uint8Array(str.length * 2);
  let n = 0;
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code < 0x80) { out[n++] = code; continue; }
    const g = gbkMap.get(str[i]);
    if (g === undefined) { out[n++] = 0x3f; continue; }
    out[n++] = g >> 8;
    out[n++] = g & 0xff;
  }
  return out.subarray(0, n);
}

/* ---------------- 乱码表头修复 ----------------
   有些上游系统（或中间转过一次格式的文件）会把 UTF-8 的文字按 GBK 解一遍，
   于是「统一社会信用代码」变成「缁熶竴绀句細淇＄敤浠ｇ爜」，合并时这列
   和正常那列对不上，结果右边就多出一整排乱码表头。
   这里把它按 GBK 编回字节、再按 UTF-8 解一次，能还原就还原。 */

const CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\ue000-\uf8ff]/;

/** str -> GBK 字节；遇到映射不了的字符返回 null（fill >= 0 时用它补 U+FFFD） */
function encodeGbkStrict(str, fill) {
  if (!gbkMap) gbkMap = buildGbkMap();
  const out = new Uint8Array(str.length * 3);
  let n = 0;
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code === 0xFFFD) {
      if (fill < 0) return null;
      out[n++] = fill;
      continue;
    }
    if (code < 0x80) { out[n++] = code; continue; }
    if (code === 0x20AC) { out[n++] = 0x80; continue; }   // GBK 单字节 0x80 就是 €
    const g = gbkMap.get(str[i]);
    if (g === undefined) return null;
    out[n++] = g >> 8;
    out[n++] = g & 0xff;
  }
  return out.subarray(0, n);
}

function decodeUtf8Strict(bytes) {
  try {
    const s = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    if (!s || CONTROL_RE.test(s)) return null;
    return s;
  } catch (_) {
    return null;
  }
}

/** 看起来像「UTF-8 被当成 GBK 解」的乱码 */
function looksMojibake(s) {
  if (s.indexOf('\uFFFD') >= 0) return true;              // 还有解不出来的字节
  if (/[\ue000-\uf8ff]/.test(s)) return true;             // GBK 私用区
  if (/[\uff00-\uffef]/.test(s) && /[\u4e00-\u9fff]/.test(s)) return true;  // 全角符号混在汉字里
  return false;
}

/** 单个字符串：能还原就还原，否则原样返回 */
export function demojibake(s) {
  if (!s || s.length < 2) return s;
  if (!/[\u0080-\uffff]/.test(s)) return s;
  const bytes = encodeGbkStrict(s, -1);
  if (!bytes) return s;
  const t = decodeUtf8Strict(bytes);
  return (t && t !== s) ? t : s;
}

/** 丢了字节（U+FFFD）的位置穷举补齐，返回所有能解成合法 UTF-8 的候选 */
function mojibakeCandidates(s) {
  const out = new Set();
  const holes = (s.match(/\uFFFD/g) || []).length;
  if (holes === 0) {
    const bytes = encodeGbkStrict(s, -1);
    const t = bytes && decodeUtf8Strict(bytes);
    if (t) out.add(t);
    return [...out];
  }
  if (holes > 2) return [];
  for (let a = 0; a < 256; a++) {
    if (holes === 1) {
      const bytes = encodeGbkStrict(s, a);
      const t = bytes && decodeUtf8Strict(bytes);
      if (t) out.add(t);
      continue;
    }
    for (let b = 0; b < 256; b++) {
      // 第二个洞用后面那个字节；这里按出现顺序填
      const parts = s.split('\uFFFD');
      const rebuilt = `${parts[0]}\u0000${parts[1]}\u0000${parts[2]}`;
      const bytes = encodeGbkStrictWith(rebuilt, a, b);
      const t = bytes && decodeUtf8Strict(bytes);
      if (t) out.add(t);
    }
  }
  return [...out];
}

function encodeGbkStrictWith(str, a, b) {
  const parts = str.split('\u0000');
  if (parts.length !== 3) return null;
  const segs = [parts[0], parts[1], parts[2]];
  const fills = [a, b];
  let bytes = new Uint8Array(0);
  for (let i = 0; i < 3; i++) {
    const chunk = encodeGbkStrict(segs[i], -1);
    if (!chunk) return null;
    const merged = new Uint8Array(bytes.length + chunk.length + (i < 2 ? 1 : 0));
    merged.set(bytes, 0);
    merged.set(chunk, bytes.length);
    if (i < 2) merged[bytes.length + chunk.length] = fills[i];
    bytes = merged;
  }
  return bytes;
}

/**
 * 还原一整行表头里的乱码。
 * @param {string[]} names 原始表头
 * @param {Set<string>} [extraKnown] 其他表里已经确认正常的列名（丢了字节的那种靠它认）
 * @returns {{names: string[], fixed: Set<number>, clean: Set<string>}}
 */
export function repairHeaders(names, extraKnown) {
  const out = (names || []).slice();
  const fixed = new Set();
  const known = new Set(extraKnown || []);

  const restore = (s) => {
    const t = demojibake(s);
    return t && t !== s ? t : null;
  };

  // 1) 有明确乱码特征的，直接还原
  for (let i = 0; i < out.length; i++) {
    const s = out[i];
    if (!s || !looksMojibake(s)) continue;
    const t = restore(s);
    if (t) { out[i] = t; fixed.add(i); }
  }

  // 2) 收集已经正常的名字
  for (let i = 0; i < out.length; i++) {
    if (fixed.has(i) || !out[i]) continue;
    if (!looksMojibake(out[i])) known.add(out[i]);
  }

  // 3) 没有明显特征的（纯汉字乱码）：只有还原后正好等于已知名字才认
  for (let i = 0; i < out.length; i++) {
    if (fixed.has(i)) continue;
    const s = out[i];
    if (!s) continue;
    const t = restore(s);
    if (t && known.has(t)) { out[i] = t; fixed.add(i); }
  }

  // 4) 还带着 U+FFFD 的：穷举补字节，同样只认已知名字
  for (let i = 0; i < out.length; i++) {
    if (fixed.has(i)) continue;
    const s = out[i];
    if (!s || s.indexOf('\uFFFD') < 0) continue;
    const hit = mojibakeCandidates(s).filter((x) => known.has(x));
    if (hit.length === 1) { out[i] = hit[0]; fixed.add(i); }
  }

  const clean = new Set();
  for (let i = 0; i < out.length; i++) {
    if (out[i] && !looksMojibake(out[i])) clean.add(out[i]);
  }

  return { names: out, fixed, clean };
}

const utf8Encoder = new TextEncoder();

/** 嗅探文本编码（只看头部足够判断） */
export async function detectEncoding(blob) {
  const headLen = Math.min(blob.size, 64 * 1024);
  const head = new Uint8Array(await blob.slice(0, headLen).arrayBuffer());
  if (head.length >= 3 && head[0] === 0xEF && head[1] === 0xBB && head[2] === 0xBF) return 'utf-8-sig';
  if (head.length >= 2 && head[0] === 0xFF && head[1] === 0xFE) return 'utf-16le';
  if (head.length >= 2 && head[0] === 0xFE && head[1] === 0xFF) return 'utf-16be';

  // UTF-16 无 BOM 检测：数据库工具的「Unicode」导出常没有 BOM。
  // 文本特征是大量 0x00 字节（ASCII/中文的高位或低位字节恒为 0）。
  if (head.length >= 16) {
    const n = Math.min(head.length - (head.length % 2), 512);
    let evenZero = 0;
    let oddZero = 0;
    for (let i = 0; i < n; i++) {
      if (head[i] === 0) { if (i % 2 === 0) evenZero++; else oddZero++; }
    }
    if (oddZero / n > 0.25 || evenZero / n > 0.25) {
      // 用可读性评分决定 LE / BE（UTF-16LE：ASCII 字节在偶位）
      const sample = head.subarray(0, n);
      const score = (s) => (s.match(/[\u4e00-\u9fff\u3000-\u303f\uff00-\uffefA-Za-z0-9,.;:%()（）-]/g) || []).length / s.length;
      const le = score(new TextDecoder('utf-16le').decode(sample));
      const be = score(new TextDecoder('utf-16be').decode(sample));
      return le >= be ? 'utf-16le' : 'utf-16be';
    }
  }

  // 去掉末尾可能被截断的多字节序列，避免误判
  const probe = head.subarray(0, Math.max(0, head.length - 4));
  let utf8Text = null;
  try {
    utf8Text = new TextDecoder('utf-8', { fatal: true }).decode(probe);
  } catch (_) { /* 不是合法 UTF-8 */ }

  if (utf8Text !== null) {
    // GBK 陷阱字防御：约 9% 的 GBK 汉字字节组合恰好是合法 UTF-8。
    // 被 UTF-8 误读后会产生 C1 控制字符（U+007F-U+009F）或私用区字符，
    // 正常中文文本不会有它们 —— 但偶尔有（比如表头里混了乱码字符），
    // 所以只在「这类字符占比很高、常见汉字很少」时才判成 GBK，
    // 免得把好好的 UTF-8 文件整篇解坏。
    const suspicious = (utf8Text.match(/[\u007f-\u009f\ue000-\uf8ff]/g) || []).length;
    if (suspicious) {
      const total = utf8Text.length || 1;
      const cjk = (utf8Text.match(/[\u4e00-\u9fff]/g) || []).length;
      if (suspicious / total > 0.2 && cjk / total < 0.5) return 'gbk';
    }
    return 'utf-8';
  }

  try { new TextDecoder('gbk'); return 'gbk'; } catch (_) { return 'utf-8'; }
}

/** 按编码流式解码成字符串分片 */
export async function* decodedChunks(blob, encoding) {
  let dec;
  const label = encoding === 'utf-8-sig' ? 'utf-8' : encoding;
  try {
    dec = new TextDecoder(label);
  } catch (_) {
    dec = new TextDecoder('utf-8');
  }
  for await (const c of readBlobChunks(blob)) {
    const s = dec.decode(c, { stream: true });
    if (s) yield s;
  }
  const rest = dec.decode();
  if (rest) yield rest;
}

/* ---------------- CSV 解析（流式状态机） ---------------- */
const SPECIAL_RE = /[\r\n,"]/g;

/**
 * @param {AsyncIterable<string>} chunks
 * @returns {AsyncGenerator<string[]>} 每次产出一行（数组）
 */
export async function* parseCsvStream(chunks) {
  let field = '';
  let row = [];
  let inQuotes = false;

  for await (const s of chunks) {
    const n = s.length;
    let i = 0;
    while (i < n) {
      if (inQuotes) {
        const q = s.indexOf('"', i);
        if (q < 0) { field += s.slice(i); i = n; break; }
        field += s.slice(i, q);
        if (s[q + 1] === '"') { field += '"'; i = q + 2; }
        else { inQuotes = false; i = q + 1; }
        continue;
      }
      SPECIAL_RE.lastIndex = i;
      const m = SPECIAL_RE.exec(s);
      if (!m) { field += s.slice(i); i = n; break; }
      const p = m.index;
      if (p > i) field += s.slice(i, p);
      const ch = s[p];
      if (ch === '"') { inQuotes = true; i = p + 1; }
      else if (ch === ',') { row.push(field); field = ''; i = p + 1; }
      else if (ch === '\r') { i = p + 1; }
      else { row.push(field); field = ''; yield row; row = []; i = p + 1; }
    }
  }
  if (field !== '' || row.length) {
    row.push(field);
    yield row;
  }
}

/** 只读表头（第一行）。给了 encoding 就按它解，不再嗅探 */
export async function readCsvHeader(blob, encoding) {
  const enc = encoding || await detectEncoding(blob);
  const it = parseCsvStream(decodedChunks(blob, enc));
  try {
    const first = await it.next();
    return first.done ? null : first.value;
  } finally {
    try { await it.return(); } catch (_) { /* 忽略 */ }
  }
}

export function csvStream(blob) {
  return (async function* () {
    const enc = await detectEncoding(blob);
    yield* parseCsvStream(decodedChunks(blob, enc));
  })();
}

/** 按指定编码读取（用于工具自己写出的中间文件，不做嗅探） */
export function csvStreamEncoded(blob, encoding) {
  return (async function* () {
    yield* parseCsvStream(decodedChunks(blob, encoding));
  })();
}

/* ---------------- CSV 写出 ---------------- */
function escapeField(v) {
  const s = v == null ? '' : String(v);
  if (s.indexOf('"') >= 0 || s.indexOf(',') >= 0 || s.indexOf('\n') >= 0 || s.indexOf('\r') >= 0) {
    return '"' + s.replace(/"/g, '""') + '"';
  }
  return s;
}

export const CSV_ENCODINGS = {
  'utf-8': 'UTF-8（无 BOM，推荐用于系统导入）',
  'utf-8-sig': 'UTF-8 带 BOM（Excel 双击不乱码）',
  'gbk': 'GBK（老系统 / Excel 另存习惯）',
};

export class CsvWriter {
  /**
   * @param {{write:(u8:Uint8Array)=>Promise<void>}} sink
   * @param {string} encoding 'utf-8' | 'utf-8-sig' | 'gbk'
   */
  constructor(sink, encoding = 'utf-8') {
    this.sink = sink;
    this.encoding = encoding;
    this.buf = '';
    this.started = false;
    this.rows = 0;
    this.bytes = 0;
  }

  async writeRow(cells) {
    let line = '';
    for (let i = 0; i < cells.length; i++) {
      if (i) line += ',';
      line += escapeField(cells[i]);
    }
    this.buf += line + '\n';
    this.rows++;
    if (this.buf.length >= (1 << 19)) await this.flush();
  }

  async flush() {
    if (!this.buf) return;
    const pending = this.buf;
    this.buf = '';
    let out;
    if (this.encoding === 'gbk') {
      out = encodeGbk(pending);
    } else {
      const s = (!this.started && this.encoding === 'utf-8-sig') ? '\uFEFF' + pending : pending;
      out = utf8Encoder.encode(s);
    }
    this.started = true;
    this.bytes += out.length;
    await this.sink.write(out);
  }

  async close() {
    await this.flush();
  }
}
