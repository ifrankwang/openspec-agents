#!/usr/bin/env node
/**
 * session-evidence.mjs — 编排会话证据导出与三层下钻
 *
 * 设计约束：
 * - 只用 Node 内置模块；zstd 优先 node:zlib，失败回退 zstd 命令行。
 * - export 的 stdout 只输出一行摘要；错误走 stderr 并非零退出。
 * - 缓存只写系统临时目录，目录 0700、文件 0600，原子写 + lock。
 * - 默认脱敏；脱敏发生在“写 store/index”的统一边界。
 * - show 才输出分层内容，按 storeOffset/storeLength 读取，避免全量解析。
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SUPPORTED_HARNESSES = ['dsh', 'opencode'];
const SCHEMA_VERSION = 1;
const DEFAULT_MAX_CHARS = 200000;
const MAX_DEPTH = 5;
const STEPS_ANOMALY_THRESHOLD = 30;
const LOCK_STALE_MS = 30000;
const LOCK_WAIT_MS = 5000;

const CACHE_ROOT = process.env.OPX_SESSION_EVIDENCE_CACHE
  ? path.resolve(process.env.OPX_SESSION_EVIDENCE_CACHE)
  : path.join(os.tmpdir(), 'opx-session-evidence');
const EXPORTS_DIR = path.join(CACHE_ROOT, 'exports');
const LOCKS_DIR = path.join(CACHE_ROOT, 'locks');

const DSH_FILE_PREFERENCE = [
  'session.v4.jsonl.zstd',
  'session.v4.jsonl',
  'session.jsonl.zstd',
  'session.jsonl',
];

const DSH_KNOWN_UNMODELED = new Set([
  'agent-preset/selected',
  'subagent/descriptor',
  'sandbox/mode',
  'approval/policy',
  'permission/preset',
  'working-directory/change',
  'request/header',
  'request/context',
  'subagent/catalog',
  'compaction/start',
  'compaction/end',
  'context/compacted',
  'usage/update',
]);

const SECRET_KEYS = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'password',
  'passwd',
  'secret',
  'token',
  'access_token',
  'refresh_token',
  'apikey',
  'api_key',
  'api-key',
  'x-api-key',
  'credential',
  'credentials',
]);

const TEXT_PATTERNS = [
  /Bearer\s+\S+/g,
  /\bsk-[A-Za-z0-9_-]{16,}/g,
  /\bghp_[A-Za-z0-9]{20,}/g,
  /\bgh[ousr]_[A-Za-z0-9]{20,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
];

const KIND_LETTER = {
  user: 'u',
  assistant: 'a',
  tool: 'c',
  opx: 'c',
  inject: 'n',
  system: 'n',
  command: 'n',
  job: 'n',
  todo: 'n',
  team: 'n',
  title: 'n',
  error: 'n',
};

const L1_CAP = {
  user: 1200,
  assistant: 1400,
  opx: 3000,
  tool: 200,
  default: 200,
};

class CliError extends Error {}

function fail(message) {
  throw new CliError(message);
}

function out(text) {
  process.stdout.write(`${text}\n`);
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function ensurePrivateDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    /* 权限位在部分文件系统上不可用，忽略 */
  }
}

function atomicWriteFile(file, data) {
  ensurePrivateDir(path.dirname(file));
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmp, data, { mode: 0o600 });
  try {
    fs.chmodSync(tmp, 0o600);
  } catch {
    /* ignore */
  }
  fs.renameSync(tmp, file);
}

function withLock(name, fn) {
  ensurePrivateDir(LOCKS_DIR);
  const lockFile = path.join(LOCKS_DIR, `${String(name).replace(/[^\w.-]/g, '_')}.lock`);
  const deadline = Date.now() + LOCK_WAIT_MS;
  let fd = null;
  while (fd === null) {
    try {
      fd = fs.openSync(lockFile, 'wx', 0o600);
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      try {
        const st = fs.statSync(lockFile);
        if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
          fs.unlinkSync(lockFile);
          continue;
        }
      } catch {
        /* 锁已被释放 */
      }
      if (Date.now() > deadline) {
        fail(`缓存目录被占用（lock=${lockFile}），请稍后重试或删除该锁文件`);
      }
      sleepSync(50);
    }
  }
  try {
    fs.writeSync(fd, String(process.pid));
  } finally {
    fs.closeSync(fd);
  }
  try {
    return fn();
  } finally {
    try {
      fs.unlinkSync(lockFile);
    } catch {
      /* ignore */
    }
  }
}

function byteLength(text) {
  return Buffer.byteLength(text, 'utf8');
}

function clip(text, max) {
  const s = String(text == null ? '' : text);
  return s.length > max ? s.slice(0, max) : s;
}

function oneLine(text) {
  return String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
}

function firstLine(text) {
  return oneLine(String(text == null ? '' : text).split('\n')[0]);
}

function isOpx(name) {
  return typeof name === 'string' && name.startsWith('opx_');
}

function textOfContent(content) {
  if (content == null) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((block) => {
        if (typeof block === 'string') return block;
        if (block && typeof block.text === 'string') return block.text;
        if (block && typeof block.type === 'string') return `[${block.type}]`;
        return '';
      })
      .filter(Boolean)
      .join('\n\n');
  }
  if (typeof content === 'object') {
    if (typeof content.text === 'string') return content.text;
    return JSON.stringify(content);
  }
  return String(content);
}

function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

function hashContent(content) {
  return crypto.createHash('sha1').update(stableStringify(content)).digest('hex');
}

function prettyArgs(raw) {
  if (raw == null || raw === '') return '(无)';
  if (typeof raw === 'string') {
    try {
      return JSON.stringify(JSON.parse(raw), null, 2);
    } catch {
      return raw;
    }
  }
  try {
    return JSON.stringify(raw, null, 2);
  } catch {
    return String(raw);
  }
}

function structuredFields(raw) {
  let value;
  try {
    value = typeof raw === 'string' ? JSON.parse(raw) : raw;
  } catch {
    return '';
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return '';
  const fields = [];
  for (const [key, val] of Object.entries(value)) {
    if (fields.length >= 12) break;
    if (key === '_agent') continue;
    let text;
    if (val === null || ['string', 'number', 'boolean'].includes(typeof val)) text = String(val);
    else if (Array.isArray(val)) text = `[${val.length}]`;
    else text = '{…}';
    fields.push(`${key}=${clip(oneLine(text), 80)}`);
  }
  return fields.length ? `字段: ${fields.join(' ')}` : '';
}

function sanitizeString(text, redactor) {
  if (!redactor.on) return text;
  let result = text;
  let touched = false;
  for (const pattern of TEXT_PATTERNS) {
    result = result.replace(pattern, () => {
      redactor.replacements += 1;
      touched = true;
      return '[REDACTED]';
    });
  }
  if (touched) redactor.nodes += 1;
  return result;
}

function sanitizeDeep(value, redactor) {
  if (typeof value === 'string') return sanitizeString(value, redactor);
  if (Array.isArray(value)) return value.map((item) => sanitizeDeep(item, redactor));
  if (value && typeof value === 'object') {
    const result = {};
    for (const [key, val] of Object.entries(value)) {
      if (redactor.on && SECRET_KEYS.has(key.toLowerCase())) {
        result[key] = '[REDACTED]';
        redactor.replacements += 1;
        redactor.nodes += 1;
        continue;
      }
      result[key] = sanitizeDeep(val, redactor);
    }
    return result;
  }
  return value;
}

function exportDirPath(exportId) {
  if (!/^[A-Za-z0-9._-]+$/.test(String(exportId))) {
    fail(`非法 exportId：${exportId}`);
  }
  const resolved = path.resolve(EXPORTS_DIR, String(exportId));
  if (path.dirname(resolved) !== path.resolve(EXPORTS_DIR)) {
    fail(`非法 exportId：${exportId}`);
  }
  return resolved;
}

function readIndex(exportId) {
  const dir = exportDirPath(exportId);
  const file = path.join(dir, 'index.json');
  if (!fs.existsSync(file)) {
    fail(`exportId 不存在：${exportId}；请先用 export 生成索引（缓存目录：${EXPORTS_DIR}）`);
  }
  let index;
  try {
    index = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    fail(`索引损坏（${file}）：${err.message}；请重新 export`);
  }
  if (!index || index.schema !== SCHEMA_VERSION || !Array.isArray(index.sessions)) {
    fail(`索引格式不兼容（${file}）；请重新 export`);
  }
  for (const source of index.source || []) {
    if (!source || !source.path) continue;
    if (!fs.existsSync(source.path)) {
      fail(`索引已过期：源会话文件不存在（${source.path}）；请重新 export`);
    }
    const st = fs.statSync(source.path);
    if (st.mtimeMs !== source.mtimeMs || st.size !== source.size) {
      fail(`索引已过期：源会话文件已变更（${source.path}）；请重新 export`);
    }
  }
  return index;
}

function readStoreEntry(index, entry) {
  const file = path.join(exportDirPath(index.exportId), 'store.jsonl');
  if (!fs.existsSync(file)) {
    fail(`索引缺少 store 文件（${file}）；请重新 export`);
  }
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(entry.storeLength);
    fs.readSync(fd, buf, 0, entry.storeLength, entry.storeOffset);
    const text = buf.toString('utf8').trim();
    return JSON.parse(text);
  } finally {
    fs.closeSync(fd);
  }
}

function isZstdBuffer(buf) {
  return buf.length >= 4 && buf[0] === 0x28 && buf[1] === 0xb5 && buf[2] === 0x2f && buf[3] === 0xfd;
}

function countZstdFrames(buf) {
  let count = 0;
  for (let i = 0; i + 3 < buf.length; i += 1) {
    if (buf[i] === 0x28 && buf[i + 1] === 0xb5 && buf[i + 2] === 0x2f && buf[i + 3] === 0xfd) count += 1;
  }
  return count;
}

function decodeSessionFile(file) {
  const buf = fs.readFileSync(file);
  if (!isZstdBuffer(buf)) {
    return { text: buf.toString('utf8'), tailTruncated: false };
  }
  try {
    return { text: zlib.zstdDecompressSync(buf).toString('utf8'), tailTruncated: false };
  } catch (err) {
    const fallback = spawnSync('zstd', ['-dc', file], { maxBuffer: 1024 * 1024 * 1024 });
    if (fallback.error || fallback.status !== 0) {
      const frames = countZstdFrames(buf);
      const detail = fallback.error
        ? fallback.error.message
        : (fallback.stderr ? fallback.stderr.toString() : `exit=${fallback.status}`);
      fail(
        `zstd 解码失败（${file}）：${err.message}；回退 zstd -dc 也失败：${detail}；` +
          `文件含 ${frames} 个帧头，可能存在中段损坏，拒绝伪装为完整会话`,
      );
    }
    return { text: fallback.stdout.toString('utf8'), tailTruncated: true };
  }
}

function readDshSessionFile(file) {
  const decoded = decodeSessionFile(file);
  const text = decoded.text;
  const trimmed = text.trim();
  if (trimmed.startsWith('{')) {
    try {
      const whole = JSON.parse(trimmed);
      if (whole && Array.isArray(whole.messages) && !whole.type) {
        fail(`文件结构是 OpenCode 导出（messages 数组），与 --harness dsh 不符；请改用 --harness opencode`);
      }
    } catch (err) {
      if (err instanceof CliError) throw err;
    }
  }
  const lines = text.split('\n');
  const records = [];
  const anomalies = [];
  let byteOffset = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const lineBytes = byteLength(line) + 1;
    if (!line.trim()) {
      byteOffset += lineBytes;
      continue;
    }
    let record;
    try {
      record = JSON.parse(line);
    } catch (err) {
      if (decoded.tailTruncated && i === lines.length - 1) {
        anomalies.push(`tailTruncated：丢弃尾部不完整行（第 ${i + 1} 行）`);
        break;
      }
      fail(`会话文件第 ${i + 1} 行（字节 ${byteOffset}）不是合法 JSON：${err.message}`);
    }
    records.push(record);
    byteOffset += lineBytes;
  }
  if (records.length === 0) fail(`会话文件为空：${file}`);
  const header = records[0];
  if (!header || header.type !== 'session') {
    fail(`文件结构不是 DSH 会话（首行缺少 type=session 头）：${file}；如为 OpenCode 导出请使用 --harness opencode`);
  }
  if (header.version !== 4) {
    fail(`不支持 DSH 会话 version ${header.version == null ? '(缺失)' : header.version}：仅支持 version 4（${file}）`);
  }
  return { header, events: records.slice(1), tailTruncated: decoded.tailTruncated, anomalies };
}

function dshHome() {
  return process.env.DSH_HOME ? path.resolve(process.env.DSH_HOME) : path.join(os.homedir(), '.dsh');
}

function firstSessionFile(dir) {
  for (const name of DSH_FILE_PREFERENCE) {
    const file = path.join(dir, name);
    if (fs.existsSync(file)) return file;
  }
  return null;
}

function resolveDshSession(id) {
  const root = path.join(dshHome(), 'sessions');
  if (!fs.existsSync(root)) {
    fail(`DSH 会话目录不存在：${root}；可用环境变量 DSH_HOME 指定 DSH 数据目录`);
  }
  const normalized = String(id).replace(/^session-/, '');
  const hits = [];
  for (const bucket of fs.readdirSync(root, { withFileTypes: true })) {
    if (!bucket.isDirectory()) continue;
    const bucketDir = path.join(root, bucket.name);
    let entries;
    try {
      entries = fs.readdirSync(bucketDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const name = entry.name;
      if (
        !(
          name === id ||
          name === normalized ||
          `session-${name}` === String(id) ||
          `session-${normalized}` === name
        )
      ) {
        continue;
      }
      const dir = path.join(bucketDir, name);
      const file = firstSessionFile(dir);
      if (file) hits.push({ dir, file, sessionId: name });
    }
  }
  if (hits.length === 0) {
    fail(`未找到 DSH 会话：${id}（已搜索 ${root}）；请确认会话 id，或改用 --file 指定会话文件`);
  }
  if (hits.length > 1) {
    fail(
      `会话 id 匹配到多个候选，请改用 --file 消歧：\n${hits
        .map((hit) => `- ${hit.sessionId}: ${hit.file}`)
        .join('\n')}`,
    );
  }
  return hits[0];
}

function turnForFactory(turnsByN, currentRef) {
  return (data) => {
    const n = data && Number.isInteger(data.turn) ? data.turn : currentRef.turn ? currentRef.turn.n : 1;
    if (!turnsByN.has(n)) turnsByN.set(n, { n, steps: 0, items: [], anomalies: [] });
    return turnsByN.get(n);
  };
}

function checkOpxItem(turn, item) {
  const result = String(item.resultText || '');
  const args = String(item.argsRaw || '');
  const isSubmit = /(^|_)submit$/.test(String(item.name || ''));
  if (
    isSubmit &&
    (item.isError ||
      /verdict\s*[=:]\s*"?failed\b|提交被拒|被拒绝|rejected|驳回/i.test(result))
  ) {
    turn.anomalies.push(`opx提交异常:${item.name}`);
  }
  if (/checkpoint_decision\s*[=:]\s*"?(continue|giveup)/i.test(args) || /checkpoint_decision\s*[=:]\s*"?(continue|giveup)/i.test(result)) {
    const match = (args.match(/checkpoint_decision\s*[=:]\s*"?(continue|giveup)/i) ||
      result.match(/checkpoint_decision\s*[=:]\s*"?(continue|giveup)/i));
    turn.anomalies.push(`检查点:${match ? match[1] : 'unknown'}`);
  }
  try {
    const parsed = JSON.parse(args);
    const adjudications = parsed && parsed.recheck_adjudications;
    if (Array.isArray(adjudications) && adjudications.some((a) => a && a.verdict === 'rejected')) {
      turn.anomalies.push('opx复核驳回');
    }
  } catch {
    /* 参数不是 JSON 时忽略 */
  }
}

function processDshEvents(events) {
  const userIndex = new Map();
  for (const ev of events) {
    if (ev.type === 'user/message' && ev.data && ev.data.id) {
      userIndex.set(ev.data.id, hashContent(ev.data.content));
    }
  }

  const turnsByN = new Map();
  const currentRef = { turn: null };
  const turnFor = (data) => {
    const n = data && Number.isInteger(data.turn) ? data.turn : currentRef.turn ? currentRef.turn.n : 1;
    if (!turnsByN.has(n)) turnsByN.set(n, { n, steps: 0, items: [], anomalies: [] });
    return turnsByN.get(n);
  };
  const add = (turn, item) => {
    turn.items.push(item);
    return item;
  };

  const toolIndex = new Map();
  const ptcIndex = new Map();
  const commandIndex = new Map();
  const jobIndex = new Map();
  const childIds = [];
  const anomalies = [];
  let unrendered = 0;
  let title = null;

  for (const ev of events) {
    const type = ev.type;
    const data = ev.data || {};
    switch (type) {
      case 'session':
        break;
      case 'turn/start': {
        const turn = turnFor(data);
        currentRef.turn = turn;
        break;
      }
      case 'turn/end': {
        const turn = turnFor(data);
        if (data.reason && data.reason.kind && data.reason.kind !== 'completed') {
          turn.endReason = data.reason.kind;
        }
        break;
      }
      case 'step/start': {
        const turn = turnFor(data);
        turn.steps += 1;
        break;
      }
      case 'step/end':
        break;
      case 'user/message': {
        const turn = turnFor(data);
        const kind = data.source && data.source.kind === 'user' ? 'user' : 'inject';
        add(turn, {
          kind,
          name: (data.source && data.source.kind) || 'unknown',
          text: textOfContent(data.content),
          meta: { source: data.source, role: data.role, id: data.id },
        });
        break;
      }
      case 'system/message': {
        const turn = turnFor(data);
        add(turn, {
          kind: 'system',
          name: 'system',
          text: textOfContent(data.message && data.message.content),
          meta: { role: 'system' },
        });
        break;
      }
      case 'assistant/message': {
        const turn = turnFor(data);
        const content = Array.isArray(data.message && data.message.content) ? data.message.content : [];
        const text = content
          .filter((block) => block.type === 'text')
          .map((block) => block.text || '')
          .filter(Boolean)
          .join('\n\n');
        const reasoning = content
          .filter((block) => block.type === 'reasoning')
          .map((block) => block.text || '')
          .filter(Boolean)
          .join('\n\n');
        add(turn, {
          kind: 'assistant',
          name: 'assistant',
          text,
          reasoning,
          meta: {
            usage: data.usage || null,
            provider: data.message && data.message.source ? data.message.source.provider : null,
            model: data.message && data.message.source ? data.message.source.model : null,
            step: data.step,
          },
        });
        break;
      }
      case 'tool/call': {
        const turn = turnFor(data);
        const item = {
          kind: isOpx(data.name) ? 'opx' : 'tool',
          name: data.name || 'tool',
          argsRaw: data.arguments == null ? '' : data.arguments,
          resultText: '',
          isError: false,
          meta: { callId: data.callId, step: data.step },
        };
        if (data.callId) toolIndex.set(data.callId, item);
        add(turn, item);
        break;
      }
      case 'tool/result': {
        const callId =
          (data.message && data.message.source && data.message.source.callId) ||
          (data.message && data.message.toolCallId) ||
          data.toolCallId;
        const item = toolIndex.get(callId);
        const text = textOfContent(data.message && data.message.content);
        const isError = Boolean(data.message && data.message.isError);
        const turn = turnFor(data);
        if (item) {
          item.resultText = text;
          item.isError = isError;
        } else {
          add(turn, {
            kind: 'tool',
            name: 'tool-result(orphan)',
            argsRaw: '',
            resultText: text,
            isError,
            meta: { callId },
          });
          turn.anomalies.push(`孤立工具结果:${callId || '?'}`);
        }
        if (item && item.kind === 'opx') checkOpxItem(turn, item);
        if (item && isError) turn.anomalies.push(`工具报错:${item.name}`);
        break;
      }
      case 'tool/ptc-dispatch-start': {
        const turn = turnFor(data);
        const sub = {
          kind: isOpx(data.name) ? 'opx' : 'tool',
          name: data.name || 'tool',
          argsRaw: JSON.stringify(data.arguments == null ? {} : data.arguments),
          resultText: '',
          isError: false,
          meta: { ptc: true, subCallId: data.subCallId },
        };
        const parent = toolIndex.get(data.parentCallId) || toolIndex.get(data.rootCallId);
        if (parent) {
          if (!parent.subItems) parent.subItems = [];
          parent.subItems.push(sub);
        } else {
          add(turn, sub);
        }
        if (data.subCallId) ptcIndex.set(data.subCallId, sub);
        break;
      }
      case 'tool/ptc-dispatch': {
        const text = textOfContent(data.content);
        const isError = Boolean(data.isError);
        const sub = ptcIndex.get(data.subCallId);
        if (sub) {
          sub.resultText = text;
          sub.isError = isError;
        } else {
          const fallback = {
            kind: isOpx(data.name) ? 'opx' : 'tool',
            name: data.name || 'tool',
            argsRaw: JSON.stringify(data.arguments == null ? {} : data.arguments),
            resultText: text,
            isError,
            meta: { ptc: true, subCallId: data.subCallId },
          };
          const parent = toolIndex.get(data.parentCallId) || toolIndex.get(data.rootCallId);
          if (parent) {
            if (!parent.subItems) parent.subItems = [];
            parent.subItems.push(fallback);
          } else {
            add(turnFor(data), fallback);
          }
        }
        break;
      }
      case 'agent/inbox/spliced': {
        const turn = turnFor(data);
        const inserted = Array.isArray(data.inserted) ? data.inserted : [];
        if (inserted.length === 0) {
          if (data.removedCount > 0) {
            add(turn, {
              kind: 'inject',
              name: 'inbox/removed',
              text: `removedCount=${data.removedCount} target=${data.target || '?'}`,
              meta: { target: data.target, removedCount: data.removedCount },
            });
          }
          break;
        }
        for (const ins of inserted) {
          let keep = true;
          let conflict = false;
          if (ins && ins.id && userIndex.has(ins.id)) {
            if (hashContent(ins.content) === userIndex.get(ins.id)) {
              keep = false;
            } else {
              conflict = true;
            }
          }
          if (!keep) continue;
          add(turn, {
            kind: 'inject',
            name: `inbox/${(ins && ins.source && ins.source.kind) || 'unknown'}`,
            text: textOfContent(ins && ins.content),
            meta: {
              source: ins && ins.source,
              role: ins && ins.role,
              id: ins && ins.id,
              target: data.target,
              dedupeConflict: conflict,
            },
          });
          if (conflict) turn.anomalies.push(`dedupeConflict:${ins.id}`);
        }
        break;
      }
      case 'command/run': {
        const turn = turnFor(data);
        const item = {
          kind: 'command',
          name: data.name || 'command',
          argsRaw: data.args || '',
          resultText: '',
          isError: false,
          meta: { commandId: data.commandId, source: data.source },
        };
        commandIndex.set(data.commandId, item);
        add(turn, item);
        break;
      }
      case 'command/done': {
        const item = commandIndex.get(data.commandId);
        if (item) {
          item.resultText = data.text || '';
          item.doneKind = data.kind;
          if (data.kind && !/success|ok|completed/i.test(String(data.kind))) item.isError = true;
        }
        break;
      }
      case 'job/registered': {
        const turn = turnFor(data);
        const item = {
          kind: 'job',
          name: data.label || data.kind || 'job',
          argsRaw: JSON.stringify({
            owner: data.owner,
            kind: data.kind,
            toolCall: data.toolCall,
            startedAt: data.startedAt,
          }),
          resultText: '',
          isError: false,
          meta: { jobId: data.jobId },
        };
        jobIndex.set(data.jobId, item);
        add(turn, item);
        break;
      }
      case 'job/settled': {
        const item = jobIndex.get(data.jobId);
        if (item) {
          item.resultText = JSON.stringify({
            status: data.status,
            cause: data.cause,
            detail: data.detail,
            finishedAt: data.finishedAt,
          });
          if (data.status && !/success|ok|completed|done/i.test(String(data.status))) item.isError = true;
        }
        break;
      }
      case 'todo/write': {
        const turn = turnFor(data);
        const todos = Array.isArray(data.todos) ? data.todos : [];
        add(turn, {
          kind: 'todo',
          name: 'todo/write',
          text: todos.map((todo) => `- [${todo.status || '?'}] ${todo.content || ''}`).join('\n'),
          meta: { todos },
        });
        break;
      }
      case 'team/member':
      case 'team/task': {
        const turn = turnFor(data);
        add(turn, {
          kind: 'team',
          name: type,
          text: JSON.stringify(data, null, 2),
          meta: null,
        });
        break;
      }
      case 'session/title': {
        title = data.title || title;
        const turn = turnFor(data);
        add(turn, { kind: 'title', name: 'session/title', text: data.title || '', meta: null });
        break;
      }
      case 'subagent/catalog': {
        if (data.childId) childIds.push(data.childId);
        unrendered += 1;
        break;
      }
      default: {
        if (DSH_KNOWN_UNMODELED.has(type)) {
          unrendered += 1;
        } else if (ev.ignorable === true) {
          unrendered += 1;
        } else {
          unrendered += 1;
          if (anomalies.length < 200) {
            anomalies.push(
              `未识别事件:${type}（seq=${ev.seq == null ? '?' : ev.seq}）`,
            );
          }
        }
      }
    }
  }

  const turns = [...turnsByN.values()].sort((a, b) => a.n - b.n);
  for (const turn of turns) {
    if (turn.steps > STEPS_ANOMALY_THRESHOLD) turn.anomalies.push(`单轮步数=${turn.steps}`);
    if (turn.endReason) turn.anomalies.push(`turn结束=${turn.endReason}`);
    const counts = new Map();
    for (const item of turn.items) {
      if (item.kind !== 'tool' && item.kind !== 'opx') continue;
      const key = `${item.name}|${String(item.argsRaw || '')}`;
      counts.set(key, (counts.get(key) || 0) + 1);
    }
    for (const [key, count] of counts) {
      if (count > 1) turn.anomalies.push(`重复调用 ${key.split('|')[0]}×${count}`);
    }
    const dedup = new Set(turn.anomalies);
    turn.anomalies = [...dedup];
  }

  return { turns, childIds: [...new Set(childIds)], title, unrenderedEvents: unrendered, anomalies };
}

function buildDshModel({ sessionId, file }) {
  let entry;
  if (file) {
    const resolved = path.resolve(file);
    if (!fs.existsSync(resolved)) fail(`会话文件不存在：${resolved}`);
    entry = { file: resolved, sessionId: null };
  } else {
    entry = resolveDshSession(sessionId);
  }

  const sessions = [];
  const anomalies = [];
  const sources = [];
  const queue = [{ ...entry, depth: 0 }];
  const visited = new Set();
  let prefixIndex = 0;
  let rootSessionId = null;
  let totalEvents = 0;

  while (queue.length) {
    const current = queue.shift();
    const prefix = `s${++prefixIndex}`;
    const parsed = readDshSessionFile(current.file);
    const header = parsed.header;
    const sid = header.id || current.sessionId || path.basename(path.dirname(current.file));
    if (visited.has(sid)) {
      anomalies.push(`${prefix} 会话成环，已跳过：${sid}`);
      continue;
    }
    visited.add(sid);
    if (!rootSessionId) rootSessionId = sid;

    const processed = processDshEvents(parsed.events);
    for (const note of parsed.anomalies) anomalies.push(`${prefix} ${note}`);
    if (parsed.tailTruncated) {
      anomalies.push(`${prefix} tailTruncated：zstd 回退解码，文件尾部可能不完整`);
    }
    for (const note of processed.anomalies) anomalies.push(`${prefix} ${note}`);

    totalEvents += parsed.events.length;
    const stat = fs.statSync(current.file);
    sources.push({ path: current.file, mtimeMs: stat.mtimeMs, size: stat.size });

    sessions.push({
      prefix,
      sessionId: sid,
      file: current.file,
      header,
      title: processed.title,
      turns: processed.turns,
      unrenderedEvents: processed.unrenderedEvents,
      missing: false,
      childrenNotAvailable: false,
      emptySession: false,
    });

    for (const childId of processed.childIds) {
      if (current.depth + 1 > MAX_DEPTH) {
        anomalies.push(`${prefix} 子会话深度超过 ${MAX_DEPTH}，已停止下钻：${childId}`);
        continue;
      }
      let childEntry = null;
      try {
        childEntry = resolveDshSession(childId);
      } catch {
        childEntry = null;
      }
      if (!childEntry) {
        anomalies.push(`${prefix} childMissing：找不到子会话文件 ${childId}`);
        sessions.push({
          prefix: `s${++prefixIndex}`,
          sessionId: childId,
          file: null,
          header: {},
          title: null,
          turns: [],
          unrenderedEvents: 0,
          missing: true,
          childrenNotAvailable: false,
          emptySession: false,
        });
        continue;
      }
      queue.push({ ...childEntry, depth: current.depth + 1 });
    }
  }

  return {
    harness: 'dsh',
    sessionId: rootSessionId,
    sources,
    sessions,
    anomalies,
    events: totalEvents,
  };
}

function buildOpenCodeModel({ sessionId, file }) {
  let text = '';
  let sourcePath = null;
  let effectiveId = sessionId || null;

  if (file) {
    sourcePath = path.resolve(file);
    if (!fs.existsSync(sourcePath)) fail(`会话文件不存在：${sourcePath}`);
    const decoded = decodeSessionFile(sourcePath);
    text = decoded.text;
  } else {
    const result = spawnSync('opencode', ['export', sessionId], {
      encoding: 'utf8',
      maxBuffer: 1024 * 1024 * 1024,
    });
    if (result.error) {
      fail(
        `无法执行 opencode export（${result.error.message}）；请确认 OpenCode CLI 可用，` +
          `或先用 opencode export <id> 输出 JSON 再用 --file 指定`,
      );
    }
    if (result.status !== 0) {
      fail(
        `opencode export 失败（退出码 ${result.status}）：${String(result.stderr || '').trim().slice(0, 500)}；` +
          `可改用 --file 指定导出 JSON`,
      );
    }
    text = result.stdout || '';
    if (!text.trim()) {
      fail('opencode export 返回空内容，不能视为完整会话；可改用 --file 指定导出 JSON');
    }
  }

  let doc;
  try {
    doc = JSON.parse(text);
  } catch (err) {
    const hint = text.includes('"type":"session"') ? '；该内容疑似 DSH JSONL 会话，请改用 --harness dsh' : '';
    fail(`不是合法 JSON：${err.message}${sourcePath ? `（${sourcePath}）` : ''}${hint}`);
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc) || !Array.isArray(doc.messages)) {
    fail(
      `文件结构不是 OpenCode 导出：顶层缺少 messages 数组${
        sourcePath ? `（${sourcePath}）` : ''
      }；如为 DSH 会话请使用 --harness dsh`,
    );
  }

  effectiveId = (doc.info && doc.info.id) || doc.sessionID || effectiveId || path.basename(sourcePath || 'opencode-session');

  const sessions = [];
  const anomalies = [];
  const turns = [];
  const unrenderedTypes = {};
  let unrenderedParts = 0;
  let current = null;
  let turnNo = 0;
  const childHints = new Set();

  if (doc.messages.length === 0) {
    sessions.push({
      prefix: 's1',
      sessionId: effectiveId,
      file: sourcePath,
      header: { origin: 'main' },
      title: null,
      turns: [],
      missing: false,
      childrenNotAvailable: true,
      emptySession: true,
      unrenderedEvents: 0,
    });
  } else {
    for (let mi = 0; mi < doc.messages.length; mi += 1) {
      const message = doc.messages[mi];
      if (!message || typeof message !== 'object') fail(`messages[${mi}] 不是对象`);
      if (!Array.isArray(message.parts)) {
        fail(`messages[${mi}] 缺少 parts 数组（role=${message.role || '?'}）`);
      }
      const role = message.role;
      if (role === 'user' || !current) {
        turnNo += 1;
        current = { n: turnNo, steps: 0, items: [], anomalies: [] };
        turns.push(current);
      }

      let assistantText = [];
      let assistantReasoning = [];
      const flushAssistant = () => {
        if (!assistantText.length && !assistantReasoning.length) return;
        current.items.push({
          kind: 'assistant',
          name: 'assistant',
          text: assistantText.join('\n\n'),
          reasoning: assistantReasoning.join('\n\n'),
          meta: null,
        });
        assistantText = [];
        assistantReasoning = [];
      };

      for (let pi = 0; pi < message.parts.length; pi += 1) {
        const part = message.parts[pi];
        if (!part || typeof part !== 'object') fail(`messages[${mi}].parts[${pi}] 不是对象`);
        if (typeof part.type !== 'string' || !part.type) {
          fail(`messages[${mi}].parts[${pi}] 缺少 type`);
        }
        switch (part.type) {
          case 'text': {
            if (typeof part.text !== 'string') {
              fail(`messages[${mi}].parts[${pi}] 的 text part 缺少 text 字符串`);
            }
            if (role === 'user') {
              current.items.push({ kind: 'user', name: 'user', text: part.text, meta: null });
            } else {
              assistantText.push(part.text);
            }
            break;
          }
          case 'reasoning': {
            if (typeof part.text !== 'string') {
              fail(`messages[${mi}].parts[${pi}] 的 reasoning part 缺少 text 字符串`);
            }
            if (role === 'user') {
              current.items.push({ kind: 'assistant', name: 'reasoning', text: '', reasoning: part.text, meta: null });
            } else {
              assistantReasoning.push(part.text);
            }
            break;
          }
          case 'tool': {
            flushAssistant();
            const name = part.tool || part.name || 'tool';
            const state = part.state && typeof part.state === 'object' ? part.state : null;
            const hasStateInput = state && Object.prototype.hasOwnProperty.call(state, 'input');
            const hasStateOutput = state && Object.prototype.hasOwnProperty.call(state, 'output');
            const hasTopInput = Object.prototype.hasOwnProperty.call(part, 'input');
            const hasTopOutput = Object.prototype.hasOwnProperty.call(part, 'output');
            if (!hasStateInput && !hasStateOutput && !hasTopInput && !hasTopOutput) {
              current.items.push({
                kind: isOpx(name) ? 'opx' : 'tool',
                name,
                argsRaw: '',
                resultText: '该 tool part 缺少 state.input/output 或 input/output',
                isError: true,
                meta: { invalidToolPart: true },
              });
              current.anomalies.push(`toolPartInvalid:${name}`);
              break;
            }
            const input = hasStateInput ? state.input : hasTopInput ? part.input : undefined;
            const output = hasStateOutput ? state.output : hasTopOutput ? part.output : undefined;
            const isError = Boolean(
              (state && (state.status === 'error' || state.isError)) || part.isError,
            );
            current.items.push({
              kind: isOpx(name) ? 'opx' : 'tool',
              name,
              argsRaw: input === undefined ? '' : typeof input === 'string' ? input : JSON.stringify(input, null, 2),
              resultText:
                output === undefined
                  ? isError
                    ? String((state && state.error) || part.error || '工具报错')
                    : ''
                  : typeof output === 'string'
                    ? output
                    : JSON.stringify(output, null, 2),
              isError,
              meta: null,
            });
            break;
          }
          default: {
            unrenderedParts += 1;
            unrenderedTypes[part.type] = (unrenderedTypes[part.type] || 0) + 1;
          }
        }
      }
      flushAssistant();

      try {
        for (const match of JSON.stringify(message).matchAll(/\bses_[A-Za-z0-9]+/g)) {
          childHints.add(match[0]);
        }
      } catch {
        /* 忽略 */
      }
    }

    sessions.push({
      prefix: 's1',
      sessionId: effectiveId,
      file: sourcePath,
      header: { origin: 'main' },
      title: null,
      turns,
      missing: false,
      childrenNotAvailable: true,
      emptySession: false,
      unrenderedEvents: 0,
      unrenderedParts,
      unrenderedPartTypes: unrenderedTypes,
      childHints: [...childHints],
    });
  }

  return {
    harness: 'opencode',
    sessionId: effectiveId,
    sources: sourcePath ? [{ path: sourcePath, mtimeMs: fs.statSync(sourcePath).mtimeMs, size: fs.statSync(sourcePath).size }] : [],
    sessions,
    anomalies,
    events: doc.messages.length,
  };
}

function itemTitle(item) {
  switch (item.kind) {
    case 'user':
      return '用户消息';
    case 'assistant':
      return '助手消息';
    case 'inject':
      return `注入(${item.name || 'unknown'})`;
    case 'system':
      return '系统消息';
    case 'opx':
      return `opx ${item.name}`;
    case 'tool':
      return `工具 ${item.name}`;
    case 'command':
      return `命令 ${item.name}`;
    case 'job':
      return `任务 ${item.name}`;
    case 'todo':
      return '待办写入';
    case 'team':
      return `团队 ${item.name}`;
    case 'title':
      return '会话标题';
    default:
      return item.kind;
  }
}

function renderItemText(item) {
  switch (item.kind) {
    case 'assistant': {
      const parts = [];
      if (item.text) parts.push(item.text);
      if (item.reasoning) parts.push(`--- 内部思考 ---\n${item.reasoning}`);
      if (item.meta && item.meta.usage) {
        parts.push(`--- usage ---\n${JSON.stringify(item.meta.usage)}`);
      }
      return parts.join('\n\n') || '(空助手消息)';
    }
    case 'opx':
    case 'tool': {
      const parts = [`状态: ${item.isError ? 'error' : 'ok'}`];
      parts.push(`参数:\n${prettyArgs(item.argsRaw)}`);
      if (item.resultText) parts.push(`结果:\n${item.resultText}`);
      return parts.join('\n\n');
    }
    case 'command': {
      const parts = [];
      if (item.argsRaw) parts.push(`参数: ${item.argsRaw}`);
      parts.push(`结果:\n${item.resultText || '(无输出)'}`);
      return parts.join('\n\n');
    }
    case 'job': {
      return `作业信息:\n${item.argsRaw}\n\n结果:\n${item.resultText || '(未结束)'}`;
    }
    default:
      return item.text || '';
  }
}

function buildRecord(item) {
  const record = {
    id: item.id,
    kind: item.kind,
    name: item.name || null,
    title: itemTitle(item),
    text: item.kind === 'assistant' ? item.text || '' : renderItemText(item),
  };
  if (item.kind === 'assistant') {
    record.reasoning = item.reasoning || '';
  }
  if (item.kind === 'opx' || item.kind === 'tool' || item.kind === 'command') {
    record.args = prettyArgs(item.argsRaw);
    record.result = item.resultText || '';
    record.isError = Boolean(item.isError);
  }
  if (item.meta) record.meta = item.meta;
  if (item.subItems && item.subItems.length) {
    record.subItemIds = item.subItems.map((sub) => sub.id);
  }
  return record;
}

function previewOf(record) {
  switch (record.kind) {
    case 'opx': {
      const fields = structuredFields(record.args);
      const args = clip(record.args || '', 2000);
      const result = clip(record.result || '', 1000);
      return [fields, `参数: ${args}`, `结果: ${result}`].filter(Boolean).join('\n');
    }
    case 'tool': {
      const args = clip(oneLine(record.args || '(无)'), 200);
      const status = record.isError
        ? `错误: ${firstLine(record.result || '工具报错')}`
        : record.result
          ? '状态: ok'
          : '状态: 未返回';
      return `${record.name} | 参数: ${args} | ${status}`;
    }
    case 'assistant': {
      const text = clip(record.text || '', 1200);
      const reasoning = clip(record.reasoning || '', 200);
      return `文本: ${text}${reasoning ? `\n思考: ${reasoning}` : ''}`;
    }
    case 'user':
      return clip(record.text || '', 1200);
    default:
      return clip(record.text || '', 200);
  }
}

function capFor(kind) {
  return L1_CAP[kind] || L1_CAP.default;
}

function assignIdsAndSummaries(model) {
  for (const session of model.sessions) {
    session.turns.forEach((turn, turnIndex) => {
      turn.id = `${session.prefix}.t${turnIndex + 1}`;
      const counters = { u: 0, a: 0, c: 0, n: 0 };
      for (const item of turn.items) {
        const letter = KIND_LETTER[item.kind] || 'n';
        counters[letter] += 1;
        item.id = `${turn.id}.${letter}${counters[letter]}`;
        if (item.subItems && item.subItems.length) {
          item.subItems.forEach((sub, subIndex) => {
            sub.id = `${item.id}.${subIndex + 1}`;
          });
        }
      }
    });
  }
}

function makeExportId(model) {
  const short =
    String(model.sessionId || 'session')
      .replace(/^session-/, '')
      .replace(/[^A-Za-z0-9_-]/g, '')
      .slice(0, 24) || 'session';
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+$/, '').replace('T', '');
  return `${model.harness}-${short}-${stamp}-${crypto.randomBytes(3).toString('hex')}`;
}

function assembleExport(model, exportId, redactionOn) {
  assignIdsAndSummaries(model);
  const redactor = { on: redactionOn, replacements: 0, nodes: 0 };
  const storeLines = [];
  let storeOffset = 0;
  const itemsOverDefaultCap = [];
  const indexSessions = [];
  const allAnomalies = [];
  let totalTurns = 0;
  let totalItems = 0;

  const addEntry = (item, itemCounters) => {
    const record = buildRecord(item);
    const sanitized = sanitizeDeep(record, redactor);
    const text = sanitized.text || '';
    const preview = previewOf(sanitized);
    const line = `${JSON.stringify(sanitized)}\n`;
    const length = byteLength(line);
    itemCounters.items += 1;
    totalItems += 1;
    const measuredLength =
      sanitized.kind === 'assistant' ? text.length + String(sanitized.reasoning || '').length : text.length;
    const entry = {
      id: sanitized.id,
      kind: sanitized.kind,
      name: sanitized.name || null,
      title: sanitized.title || '',
      preview,
      storeOffset,
      storeLength: length,
      chars: measuredLength,
      overDefaultCap: measuredLength > capFor(sanitized.kind),
    };
    if (entry.overDefaultCap) itemsOverDefaultCap.push(entry.id);
    storeLines.push(line);
    storeOffset += length;
    item._sanitized = sanitized;
    if (item.subItems && item.subItems.length) {
      entry.subItems = item.subItems.map((sub) => addEntry(sub, itemCounters));
    }
    return entry;
  };

  for (const session of model.sessions) {
    const turnsOut = [];
    for (const turn of session.turns) {
      totalTurns += 1;
      const counters = { items: 0 };
      const entries = turn.items.map((item) => addEntry(item, counters));
      let tools = 0;
      let opx = 0;
      const countKinds = (entry) => {
        if (entry.kind === 'tool') tools += 1;
        if (entry.kind === 'opx') opx += 1;
        if (entry.subItems) entry.subItems.forEach(countKinds);
      };
      entries.forEach(countKinds);

      const userItem = turn.items.find((item) => item.kind === 'user');
      const assistantItems = turn.items.filter((item) => item.kind === 'assistant');
      const lastAssistant = assistantItems[assistantItems.length - 1];
      const userText = userItem && userItem._sanitized ? userItem._sanitized.text || '' : '';
      const assistantText =
        lastAssistant && lastAssistant._sanitized ? lastAssistant._sanitized.text || '' : '';

      const turnAnomalies = (turn.anomalies || []).map((note) => sanitizeString(String(note), redactor));
      for (const note of turnAnomalies) allAnomalies.push(`${turn.id}: ${note}`);

      turnsOut.push({
        id: turn.id,
        n: turn.n,
        steps: turn.steps,
        items: entries,
        anomalies: turnAnomalies,
        user: clip(oneLine(userText), 120),
        assistant: clip(oneLine(assistantText), 160),
        counts: { tools, opx },
      });
    }

    const sessionAnomalies = [];
    if (session.missing) sessionAnomalies.push('childMissing：未找到子会话文件');
    if (session.childrenNotAvailable) sessionAnomalies.push('childrenNotAvailable=true（该产品单文件导出不含子会话）');
    if (session.emptySession) sessionAnomalies.push('emptySession=true（会话没有任何消息）');
    if (session.unrenderedEvents) sessionAnomalies.push(`unrenderedEvents=${session.unrenderedEvents}`);
    if (session.unrenderedParts) sessionAnomalies.push(`unrenderedParts=${session.unrenderedParts}`);
    for (const note of sessionAnomalies) allAnomalies.push(`${session.prefix}: ${note}`);

    const header = sanitizeDeep(
      {
        createdAt: session.header ? session.header.createdAt : null,
        cwd: session.header ? session.header.cwd : null,
        parentSession: session.header ? session.header.parentSession : null,
        origin: session.header ? session.header.origin : null,
        delegationDepth: session.header ? session.header.delegationDepth : null,
        agentPreset: session.header ? session.header.agentPreset : null,
        title: session.title || null,
      },
      redactor,
    );

    indexSessions.push({
      prefix: session.prefix,
      sessionId: session.sessionId,
      file: session.file,
      missing: Boolean(session.missing),
      childrenNotAvailable: Boolean(session.childrenNotAvailable),
      emptySession: Boolean(session.emptySession),
      unrenderedEvents: session.unrenderedEvents || 0,
      unrenderedParts: session.unrenderedParts || 0,
      childHints: session.childHints || [],
      header,
      turns: turnsOut,
      anomalies: sessionAnomalies,
    });
  }

  const index = {
    schema: SCHEMA_VERSION,
    exportId,
    harness: model.harness,
    session: model.sessionId,
    createdAt: Date.now(),
    source: model.sources,
    redaction: { on: Boolean(redactionOn), replacements: 0, nodes: 0 },
    counts: {
      turns: totalTurns,
      events: model.events,
      children: Math.max(0, model.sessions.length - 1),
      items: totalItems,
    },
    itemsOverDefaultCap,
    anomalies: allAnomalies,
    sessions: indexSessions,
  };
  index.redaction.replacements = redactor.replacements;
  index.redaction.nodes = redactor.nodes;

  return { index, store: storeLines.join('') };
}

function cleanOlderThanRaw(days) {
  if (!fs.existsSync(EXPORTS_DIR)) return 0;
  const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
  let removed = 0;
  for (const name of fs.readdirSync(EXPORTS_DIR)) {
    const dir = path.join(EXPORTS_DIR, name);
    let stat;
    try {
      stat = fs.statSync(dir);
    } catch {
      continue;
    }
    if (!stat.isDirectory()) continue;
    let createdAt = stat.mtimeMs;
    try {
      const index = JSON.parse(fs.readFileSync(path.join(dir, 'index.json'), 'utf8'));
      if (index && index.createdAt) createdAt = index.createdAt;
    } catch {
      /* 无索引的陈旧目录按 mtime 处理 */
    }
    if (createdAt < cutoff) {
      fs.rmSync(dir, { recursive: true, force: true });
      removed += 1;
    }
  }
  return removed;
}

function cmdExport(opts) {
  const harness = opts['--harness'];
  const sessionId = opts['--session-id'];
  const file = opts['--file'];
  const redact = !opts['--no-redact'];
  const autoClean = !opts['--no-auto-clean'];
  const cleanDays =
    opts['--clean-older-than'] == null ? 7 : intOption(opts['--clean-older-than'], '--clean-older-than');

  const model =
    harness === 'dsh'
      ? buildDshModel({ sessionId, file })
      : buildOpenCodeModel({ sessionId, file });

  const exportId = makeExportId(model);
  const { index, store } = assembleExport(model, exportId, redact);
  const dir = exportDirPath(exportId);
  ensurePrivateDir(EXPORTS_DIR);
  ensurePrivateDir(dir);

  withLock('cache', () => {
    atomicWriteFile(path.join(dir, 'store.jsonl'), store);
    atomicWriteFile(path.join(dir, 'index.json'), `${JSON.stringify(index, null, 1)}\n`);
    if (autoClean) cleanOlderThanRaw(cleanDays);
  });

  if (!redact) {
    process.stderr.write(
      'warning: 脱敏已关闭（--no-redact）。输出可能包含明文凭证，仅限可信的临时调试环境使用。\n',
    );
  }

  const redactedText = index.redaction.on ? String(index.redaction.replacements) : 'off';
  out(
    `exportId=${exportId} harness=${index.harness} session=${index.session} turns=${index.counts.turns} ` +
      `events=${index.counts.events} children=${index.counts.children} anomalies=${index.anomalies.length} ` +
      `redacted=${redactedText} redaction=${index.redaction.on ? 'on' : 'off'} cache=${dir}`,
  );
}

function findTurn(index, turnId) {
  for (const session of index.sessions) {
    const turn = session.turns.find((candidate) => candidate.id === turnId);
    if (turn) return { session, turn };
  }
  return null;
}

function findItem(index, itemId) {
  const search = (entries) => {
    for (const entry of entries) {
      if (entry.id === itemId) return entry;
      if (entry.subItems) {
        const nested = search(entry.subItems);
        if (nested) return nested;
      }
    }
    return null;
  };
  for (const session of index.sessions) {
    for (const turn of session.turns) {
      const found = search(turn.items);
      if (found) return { session, turn, entry: found };
    }
  }
  return null;
}

function countEntries(entries) {
  return entries.reduce((sum, entry) => sum + 1 + (entry.subItems ? countEntries(entry.subItems) : 0), 0);
}

function printLayer0(index) {
  const lines = [];
  lines.push(`# 会话证据 L0 — harness=${index.harness} session=${index.session}`);
  lines.push(
    `turns=${index.counts.turns} children=${index.counts.children} events=${index.counts.events} ` +
      `anomalies=${index.anomalies.length} redacted=${index.redaction.on ? index.redaction.replacements : 'off'}`,
  );
  lines.push('');
  lines.push('## 轮次');
  const root = index.sessions[0];
  if (!root || root.turns.length === 0) {
    lines.push('(无轮次)');
  } else {
    for (const turn of root.turns) {
      const flags = [];
      if (turn.counts.tools) flags.push(`工具=${turn.counts.tools}`);
      if (turn.counts.opx) flags.push(`opx=${turn.counts.opx}`);
      if (turn.anomalies.length) flags.push(`异常=${turn.anomalies.join(';')}`);
      lines.push(
        `${turn.id} | 用户: ${turn.user || '(无)'} | 助手: ${turn.assistant || '(无)'} | ${flags.join(' ') || '无调用'}`,
      );
    }
  }
  lines.push('');
  lines.push('## 辅助会话');
  const children = index.sessions.slice(1);
  if (children.length === 0) {
    if (index.sessions.some((session) => session.childrenNotAvailable)) {
      lines.push('- 该产品单文件导出不含子会话（childrenNotAvailable=true）');
    } else {
      lines.push('- 无');
    }
  } else {
    for (const child of children) {
      const detail = child.missing ? '未找到子会话文件' : `${child.turns.length} 轮`;
      lines.push(
        `- ${child.prefix} ${child.sessionId} | ${detail} | origin=${child.header.origin || '?'} ` +
          `preset=${child.header.agentPreset || '?'}`,
      );
    }
  }
  const childHints = index.sessions.flatMap((session) => session.childHints || []);
  if (childHints.length) {
    lines.push(`- 子会话引用（仅提示，未展开）：${childHints.slice(0, 10).join(', ')}`);
  }
  for (const session of index.sessions) {
    for (const note of session.anomalies) {
      lines.push(`- ${session.prefix} ${note}`);
    }
  }
  lines.push('');
  lines.push(
    `itemsOverDefaultCap=${index.itemsOverDefaultCap.length}` +
      (index.itemsOverDefaultCap.length
        ? `（${index.itemsOverDefaultCap.slice(0, 10).join(', ')}${index.itemsOverDefaultCap.length > 10 ? ' …' : ''}）`
        : ''),
  );
  out(lines.join('\n'));
}

function printTurn(index, turnId) {
  const found = findTurn(index, turnId);
  if (!found) {
    fail(`未找到轮次 ${turnId}；请用 show --layer 0 查看可用轮次，或重新 export`);
  }
  const { turn } = found;
  const lines = [
    `# ${turn.id} 明细 — harness=${index.harness} redaction=${index.redaction.on ? 'on' : 'off'} ` +
      `条目=${countEntries(turn.items)} 步数=${turn.steps}`,
  ];
  const emit = (entry, depth) => {
    const indent = '  '.repeat(depth);
    lines.push(`${indent}- [${entry.id}] ${entry.kind}${entry.name ? ` ${entry.name}` : ''}`);
    const body = String(entry.preview || '').split('\n');
    for (const line of body) lines.push(`${indent}  ${line}`);
    if (entry.subItems) entry.subItems.forEach((sub) => emit(sub, depth + 1));
  };
  turn.items.forEach((entry) => emit(entry, 0));
  if (turn.anomalies.length) {
    lines.push('');
    lines.push(`异常: ${turn.anomalies.join('; ')}`);
  }
  out(lines.join('\n'));
}

function printItem(index, itemId, opts) {
  const found = findItem(index, itemId);
  if (!found) {
    fail(`未找到条目 ${itemId}；请用 show --turn <turnId> 查看可用条目，或重新 export`);
  }
  const record = readStoreEntry(index, found.entry);
  const full =
    record.kind === 'assistant' && record.reasoning
      ? `${record.text || ''}\n\n--- 内部思考 ---\n${record.reasoning}`
      : String(record.text || '');
  const maxChars =
    opts['--max-chars'] == null ? DEFAULT_MAX_CHARS : intOption(opts['--max-chars'], '--max-chars');
  const tail = opts['--tail'] == null ? null : intOption(opts['--tail'], '--tail');
  const offset = opts['--offset'] == null ? null : intOption(opts['--offset'], '--offset');

  let start = 0;
  let limit = maxChars;
  if (tail !== null) {
    limit = Math.min(tail, maxChars);
    start = Math.max(0, full.length - limit);
  } else if (offset !== null) {
    start = offset;
    limit = Math.min(maxChars, Math.max(0, full.length - start));
  } else {
    limit = Math.min(maxChars, full.length);
  }
  const body = full.slice(start, start + limit);
  const isFull = start === 0 && body.length === full.length;
  const redactionLabel = index.redaction.on ? '脱敏处为 [REDACTED]' : '脱敏已关闭';
  const title = isFull
    ? `全量（${redactionLabel}）`
    : `片段 [${start},${start + body.length}) / 共 ${full.length} 字符（${redactionLabel}）`;
  out(
    `# 条目 ${record.id}（${record.kind}${record.name ? ` ${record.name}` : ''}）— ${title}\n\n${body}`,
  );
}

function cmdShow(opts, index) {
  if (opts['--layer'] != null) {
    if (String(opts['--layer']) !== '0') fail('show 目前只支持 --layer 0');
    printLayer0(index);
    return;
  }
  if (opts['--turn'] != null) {
    printTurn(index, opts['--turn']);
    return;
  }
  if (opts['--item'] != null) {
    printItem(index, opts['--item'], opts);
    return;
  }
  fail('show 需要 --layer 0、--turn <turnId>、--item <itemId> 之一');
}

function cmdClean(opts) {
  const exportId = opts['--export'];
  const olderThan = opts['--older-than'];
  if (exportId == null && olderThan == null) {
    fail('clean 需要 --export <exportId> 或 --older-than <天数>');
  }
  withLock('cache', () => {
    if (exportId != null) {
      const dir = exportDirPath(exportId);
      if (!fs.existsSync(dir)) fail(`exportId 不存在：${exportId}`);
      fs.rmSync(dir, { recursive: true, force: true });
      out(`removed=${exportId}`);
      return;
    }
    const days = intOption(olderThan, '--older-than');
    const removed = cleanOlderThanRaw(days);
    out(`removed=${removed} olderThan=${days}d`);
  });
}

function intOption(value, name) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < 0) {
    fail(`${name} 需要非负整数，收到：${value}`);
  }
  return number;
}

function parseArgs(argv) {
  const parsed = { _: [] };
  const valueFlags = new Set([
    '--harness',
    '--session-id',
    '--file',
    '--export',
    '--layer',
    '--turn',
    '--item',
    '--max-chars',
    '--tail',
    '--offset',
    '--clean-older-than',
    '--older-than',
  ]);
  const boolFlags = new Set(['--no-redact', '--no-auto-clean', '--self-test', '--help']);
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (boolFlags.has(arg)) {
      parsed[arg] = true;
      continue;
    }
    if (valueFlags.has(arg)) {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) fail(`参数 ${arg} 缺少值`);
      parsed[arg] = value;
      i += 1;
      continue;
    }
    if (arg.startsWith('--')) fail(`未知参数 ${arg}`);
    parsed._.push(arg);
  }
  return parsed;
}

function validateExport(opts) {
  if (!opts['--harness']) {
    fail('缺少 --harness：请指定会话产品类型（当前支持：dsh、opencode）');
  }
  if (!SUPPORTED_HARNESSES.includes(opts['--harness'])) {
    fail(
      `不支持的 harness：${opts['--harness']}；当前支持：${SUPPORTED_HARNESSES.join('、')}，` +
        '不支持的产品直接报错，不跨产品混查',
    );
  }
  const hasSession = opts['--session-id'] != null;
  const hasFile = opts['--file'] != null;
  if (!hasSession && !hasFile) {
    fail('缺少会话定位：--session-id 与 --file 必须二选一');
  }
  if (hasSession && hasFile) {
    fail('--session-id 与 --file 不能同时传入：二选一');
  }
}

function validateShow(opts) {
  if (!opts['--export']) fail('缺少 --export：请传入 export 输出的 exportId');
  const forms = [opts['--layer'] != null, opts['--turn'] != null, opts['--item'] != null].filter(Boolean);
  if (forms.length !== 1) {
    fail('show 需要且只能指定 --layer 0、--turn <turnId>、--item <itemId> 之一');
  }
  if (opts['--tail'] != null && opts['--offset'] != null) {
    fail('--tail 与 --offset 互斥：只能选一个');
  }
  if ((opts['--tail'] != null || opts['--offset'] != null) && opts['--item'] == null) {
    fail('--tail 与 --offset 只能与 --item 一起使用');
  }
  if (opts['--layer'] != null && String(opts['--layer']) !== '0') {
    fail('show 目前只支持 --layer 0');
  }
}

function printHelp() {
  out(
    [
      '用法：',
      '  node scripts/session-evidence.mjs export --harness dsh --session-id <id> [--no-redact] [--no-auto-clean] [--clean-older-than 7]',
      '  node scripts/session-evidence.mjs export --harness dsh --file <path> [...]',
      '  node scripts/session-evidence.mjs export --harness opencode --session-id <ses_id> [...]',
      '  node scripts/session-evidence.mjs export --harness opencode --file <path> [...]',
      '  node scripts/session-evidence.mjs show --export <exportId> --layer 0',
      '  node scripts/session-evidence.mjs show --export <exportId> --turn <turnId>',
      '  node scripts/session-evidence.mjs show --export <exportId> --item <itemId> [--max-chars N] [--tail N | --offset N]',
      '  node scripts/session-evidence.mjs clean --export <exportId>',
      '  node scripts/session-evidence.mjs clean --older-than 7',
      '  node scripts/session-evidence.mjs --self-test',
    ].join('\n'),
  );
}

/* ----------------------------- self test ----------------------------- */

function selfTest() {
  const results = [];
  const assert = (name, condition, detail = '') => {
    results.push({ name, ok: Boolean(condition), detail: condition ? '' : detail });
  };

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'opx-session-evidence-selftest-'));
  const dshHome = path.join(tmp, 'dsh');
  const cache = path.join(tmp, 'cache');
  const script = fileURLToPath(import.meta.url);

  const run = (args, envOverride = {}) => {
    const result = spawnSync(process.execPath, [script, ...args], {
      encoding: 'utf8',
      env: { ...process.env, DSH_HOME: dshHome, OPX_SESSION_EVIDENCE_CACHE: cache, ...envOverride },
    });
    return { code: result.status, out: result.stdout || '', err: result.stderr || '' };
  };

  const writeSession = (relativeDir, lines) => {
    const dir = path.join(dshHome, 'sessions', '--selftest--', relativeDir);
    ensurePrivateDir(dir);
    const text = `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`;
    let buffer;
    try {
      buffer = zlib.zstdCompressSync(Buffer.from(text, 'utf8'));
    } catch {
      const compressed = spawnSync('zstd', ['-c'], { input: text });
      if (compressed.status !== 0) throw new Error('自测无法压缩 zstd 数据');
      buffer = compressed.stdout;
    }
    fs.writeFileSync(path.join(dir, 'session.v4.jsonl.zstd'), buffer);
  };

  try {
    const ROOT = 'dsh-im-session-rootabc';
    const CHILD = '11111111-1111-4111-8111-111111111111';
    const DUP = 'u-dup-0001';
    const SECRET = 'sk-abcdefghijklmnop123456';

    writeSession(ROOT, [
      {
        type: 'session',
        version: 4,
        id: ROOT,
        createdAt: 1,
        cwd: '/tmp/selftest',
        origin: 'main',
        delegationDepth: 0,
      },
      {
        type: 'subagent/catalog',
        seq: 1,
        data: { version: 1, childId: CHILD, childCreatedAt: 2, mode: 'continuable', label: '辅助会话', name: 'helper' },
      },
      { type: 'turn/start', seq: 2, data: { turn: 1 } },
      { type: 'step/start', seq: 3, data: { turn: 1, step: 1 } },
      {
        type: 'system/message',
        seq: 4,
        data: { turn: 1, step: 1, message: { role: 'system', content: [{ type: 'text', text: 'system rules' }] } },
      },
      {
        type: 'agent/inbox/spliced',
        seq: 5,
        data: {
          target: 'next-turn',
          start: 0,
          inserted: [
            {
              content: [{ type: 'text', text: '注入的工作目录变更' }],
              source: { kind: 'working-directory' },
              role: 'user',
              id: DUP,
            },
          ],
        },
      },
      {
        type: 'user/message',
        seq: 6,
        data: {
          content: [{ type: 'text', text: '注入的工作目录变更' }],
          source: { kind: 'working-directory' },
          role: 'user',
          id: DUP,
        },
      },
      {
        type: 'user/message',
        seq: 7,
        data: {
          content: [{ type: 'text', text: '请检查会话证据链路，确认脱敏与去重生效' }],
          source: { kind: 'user' },
          role: 'user',
          id: 'u-human',
        },
      },
      {
        type: 'agent/inbox/spliced',
        seq: 8,
        data: { target: 'next-step', start: 0, inserted: [], removedCount: 2 },
      },
      {
        type: 'assistant/message',
        seq: 9,
        data: {
          turn: 1,
          step: 1,
          message: {
            role: 'assistant',
            content: [
              { type: 'text', text: '我先查状态' },
              { type: 'reasoning', text: '需要先看 opx 状态再决定' },
              { type: 'tool-call', id: 'call_opx', name: 'opx_status', arguments: '{}' },
            ],
          },
          usage: { inputTokens: 10, outputTokens: 2 },
          stream: [],
        },
      },
      {
        type: 'tool/call',
        seq: 10,
        data: {
          turn: 1,
          step: 1,
          callId: 'call_opx',
          name: 'opx_status',
          arguments: '{"change_id":"demo","_agent":"openspec-developer"}',
        },
      },
      {
        type: 'tool/result',
        seq: 11,
        data: {
          turn: 1,
          step: 1,
          message: {
            role: 'tool',
            source: { kind: 'tool', callId: 'call_opx' },
            toolCallId: 'call_opx',
            content: [{ type: 'text', text: '# 当前轮到你执行\n**变更**: demo\n**step**: implement' }],
            isError: false,
            id: 'res-opx',
          },
        },
      },
      {
        type: 'tool/call',
        seq: 12,
        data: {
          turn: 1,
          step: 1,
          callId: 'call_bash',
          name: 'bash',
          arguments: JSON.stringify({ command: `curl -H 'Authorization: Bearer ${SECRET}' https://example.invalid` }),
        },
      },
      {
        type: 'tool/result',
        seq: 13,
        data: {
          turn: 1,
          step: 1,
          message: {
            role: 'tool',
            source: { kind: 'tool', callId: 'call_bash' },
            toolCallId: 'call_bash',
            content: [{ type: 'text', text: `total 0\nAuthorization: Bearer ${SECRET}\napi_key=${SECRET}` }],
            isError: false,
            id: 'res-bash',
          },
        },
      },
      {
        type: 'command/run',
        seq: 14,
        data: { commandId: 'cmd1', name: 'status', args: '', source: 'user' },
      },
      {
        type: 'command/done',
        seq: 15,
        data: { commandId: 'cmd1', kind: 'success', text: 'ok', sourceEventSeq: 14 },
      },
      { type: 'step/end', seq: 16, data: { turn: 1, step: 1 } },
      { type: 'turn/end', seq: 17, data: { turn: 1, reason: { kind: 'completed' } } },
      {
        type: 'session/title',
        seq: 18,
        data: { title: '证据链路验证', messageSeqs: [7], source: { kind: 'fallback' } },
      },
    ]);

    writeSession(CHILD, [
      {
        type: 'session',
        version: 4,
        id: CHILD,
        createdAt: 3,
        cwd: '/tmp/selftest',
        parentSession: `session-${ROOT}`,
        origin: 'subagent',
        delegationDepth: 1,
        agentPreset: 'openspec-developer',
      },
      { type: 'turn/start', seq: 1, data: { turn: 1 } },
      {
        type: 'user/message',
        seq: 2,
        data: { content: [{ type: 'text', text: '子会话任务' }], source: { kind: 'user' }, role: 'user', id: 'c-u1' },
      },
      {
        type: 'assistant/message',
        seq: 3,
        data: {
          turn: 1,
          step: 1,
          message: { role: 'assistant', content: [{ type: 'text', text: '子会话结论' }] },
          usage: null,
          stream: [],
        },
      },
      { type: 'turn/end', seq: 4, data: { turn: 1, reason: { kind: 'completed' } } },
    ]);

    // 多候选：同名 session 目录出现在两个 bucket
    for (const bucket of ['--selftest-a--', '--selftest-b--']) {
      const dir = path.join(dshHome, 'sessions', bucket, 'dupe-session');
      ensurePrivateDir(dir);
      const text = `${JSON.stringify({ type: 'session', version: 4, id: 'dupe-session', createdAt: 1 })}\n`;
      fs.writeFileSync(path.join(dir, 'session.v4.jsonl.zstd'), zlib.zstdCompressSync(Buffer.from(text, 'utf8')));
    }

    // 1) export 一行
    const exported = run(['export', '--harness', 'dsh', '--session-id', ROOT]);
    assert('DSH export 退出码 0', exported.code === 0, exported.err);
    const summary = exported.out.trim();
    assert('export 只输出一行', summary.split('\n').length === 1, exported.out);
    assert(
      'export 摘要字段齐全',
      /exportId=/.test(summary) &&
        /harness=dsh/.test(summary) &&
        /turns=2/.test(summary) &&
        /children=1/.test(summary) &&
        /redacted=[1-9]/.test(summary) &&
        /redaction=on/.test(summary),
      summary,
    );
    assert('export 摘要无明文密钥', !summary.includes(SECRET), summary);
    const exportId = (summary.match(/exportId=([^\s]+)/) || [])[1];

    // 2) L0
    const layer0 = run(['show', '--export', exportId, '--layer', '0']);
    assert('L0 退出码 0', layer0.code === 0, layer0.err);
    assert('L0 有轮次清单', layer0.out.includes('s1.t1'), layer0.out);
    assert('L0 有辅助会话一行', /- s2 11111111-1111-4111-8111-111111111111/.test(layer0.out), layer0.out);
    assert('L0 不展开推理全文', !layer0.out.includes('需要先看 opx 状态再决定'), layer0.out);

    // 3) L1 turn
    const turn1 = run(['show', '--export', exportId, '--turn', 's1.t1']);
    assert('turn 退出码 0', turn1.code === 0, turn1.err);
    assert('turn 显示 opx 结构化字段', turn1.out.includes('opx_status') && turn1.out.includes('change_id=demo'), turn1.out);
    assert('turn 普通工具一行含 bash', turn1.out.includes('bash'), turn1.out);
    assert('turn 含注入条目', turn1.out.includes('working-directory'), turn1.out);
    const dupCount = (turn1.out.match(/注入的工作目录变更/g) || []).length;
    assert('spliced 重复 inserted 只出现一次', dupCount === 1, `出现 ${dupCount} 次`);
    assert('removedCount 事件保留', turn1.out.includes('removedCount=2'), turn1.out);

    // 4) L2 item：助手 reasoning + 密钥脱敏
    const assistantItem = run(['show', '--export', exportId, '--item', 's1.t1.a1']);
    assert('助手条目含内部思考', assistantItem.out.includes('内部思考') && assistantItem.out.includes('需要先看 opx 状态再决定'), assistantItem.out);
    const bashItem = run(['show', '--export', exportId, '--item', 's1.t1.c2']);
    assert('工具条目密钥已脱敏', bashItem.out.includes('[REDACTED]') && !bashItem.out.includes(SECRET), bashItem.out);
    assert('L2 标题标注全量与脱敏', bashItem.out.includes('全量（脱敏处为 [REDACTED]）'), bashItem.out);

    // 5) --no-redact
    const cache2 = path.join(tmp, 'cache-noredact');
    const noRedact = run(['export', '--harness', 'dsh', '--session-id', ROOT, '--no-redact'], {
      OPX_SESSION_EVIDENCE_CACHE: cache2,
    });
    assert('--no-redact 退出码 0', noRedact.code === 0, noRedact.err);
    assert('--no-redact 输出 redaction=off', noRedact.out.includes('redaction=off'), noRedact.out);
    const noRedactId = (noRedact.out.match(/exportId=([^\s]+)/) || [])[1];
    const noRedactItem = run(['show', '--export', noRedactId, '--item', 's1.t1.c2'], {
      OPX_SESSION_EVIDENCE_CACHE: cache2,
    });
    assert('--no-redact 原文可见', noRedactItem.out.includes(SECRET), noRedactItem.out);

    // 6) tail / offset 语义
    const fullBody = bashItem.out.slice(bashItem.out.indexOf('\n\n') + 2).replace(/\n$/, '');
    const tail = run(['show', '--export', exportId, '--item', 's1.t1.c2', '--tail', '10']);
    const tailBody = tail.out.slice(tail.out.indexOf('\n\n') + 2).replace(/\n$/, '');
    assert('--tail 取末尾 N 字符', tailBody === fullBody.slice(-10), `tail=${JSON.stringify(tailBody)}`);
    const offset = run([
      'show',
      '--export',
      exportId,
      '--item',
      's1.t1.c2',
      '--offset',
      '5',
      '--max-chars',
      '7',
    ]);
    const offsetBody = offset.out.slice(offset.out.indexOf('\n\n') + 2).replace(/\n$/, '');
    assert('--offset + --max-chars 语义', offsetBody === fullBody.slice(5, 12), `offset=${JSON.stringify(offsetBody)}`);

    // 7) OpenCode 合成 JSON
    const ocFile = path.join(tmp, 'opencode.json');
    fs.writeFileSync(
      ocFile,
      JSON.stringify({
        info: { id: 'ses_selftest' },
        messages: [
          { role: 'user', parts: [{ type: 'text', text: '你好' }] },
          {
            role: 'assistant',
            parts: [
              { type: 'reasoning', text: '想一想' },
              { type: 'text', text: '好的' },
              { type: 'tool', tool: 'bash', state: { input: { command: 'ls' }, output: 'a.txt' } },
              { type: 'tool', tool: 'opx_status', input: { change_id: 'x' }, output: 'ok' },
              { type: 'weird', payload: 1 },
            ],
          },
        ],
      }),
    );
    const oc = run(['export', '--harness', 'opencode', '--file', ocFile]);
    assert('OpenCode export 退出码 0', oc.code === 0, oc.err);
    assert('OpenCode 单文件标 childrenNotAvailable', oc.code === 0 && /childrenNotAvailable/.test(run(['show', '--export', (oc.out.match(/exportId=([^\s]+)/) || [])[1], '--layer', '0']).out), oc.out);
    const ocId = (oc.out.match(/exportId=([^\s]+)/) || [])[1];
    const ocTurn = run(['show', '--export', ocId, '--turn', 's1.t1']);
    assert('OpenCode state.input/output 可识别', ocTurn.out.includes('ls'), ocTurn.out);
    const ocToolItem = run(['show', '--export', ocId, '--item', 's1.t1.c1']);
    assert('OpenCode tool 输出可读取', ocToolItem.out.includes('a.txt'), ocToolItem.out);
    assert('OpenCode 顶层 input/output 可识别', ocTurn.out.includes('change_id=x'), ocTurn.out);
    const ocLayer0 = run(['show', '--export', ocId, '--layer', '0']);
    assert('OpenCode 未知 part 计数', ocLayer0.out.includes('unrenderedParts=1'), ocLayer0.out);

    const ocEmptyFile = path.join(tmp, 'opencode-empty.json');
    fs.writeFileSync(ocEmptyFile, JSON.stringify({ messages: [] }));
    const ocEmpty = run(['export', '--harness', 'opencode', '--file', ocEmptyFile]);
    assert('OpenCode 空会话导出成功', ocEmpty.code === 0, ocEmpty.err);
    assert('OpenCode 空会话标 emptySession', ocEmpty.code === 0 && /emptySession=true/.test(run(['show', '--export', (ocEmpty.out.match(/exportId=([^\s]+)/) || [])[1], '--layer', '0']).out), ocEmpty.out);

    const ocBadParts = path.join(tmp, 'opencode-bad-parts.json');
    fs.writeFileSync(ocBadParts, JSON.stringify({ messages: [{ role: 'user' }] }));
    const badParts = run(['export', '--harness', 'opencode', '--file', ocBadParts]);
    assert('缺 parts 失败', badParts.code !== 0 && /parts/.test(badParts.err), `${badParts.code} ${badParts.err}`);

    const ocBadType = path.join(tmp, 'opencode-bad-type.json');
    fs.writeFileSync(ocBadType, JSON.stringify({ messages: [{ role: 'user', parts: [{ text: 'x' }] }] }));
    const badType = run(['export', '--harness', 'opencode', '--file', ocBadType]);
    assert('part 缺 type 失败', badType.code !== 0 && /type/.test(badType.err), `${badType.code} ${badType.err}`);

    // 8) 错误用例
    const missingHarness = run(['export']);
    assert('缺 --harness 报错', missingHarness.code !== 0 && /--harness/.test(missingHarness.err), missingHarness.err);

    const missingLocator = run(['export', '--harness', 'dsh']);
    assert('缺 session-id/file 报错', missingLocator.code !== 0 && /--session-id/.test(missingLocator.err), missingLocator.err);

    const bothLocator = run(['export', '--harness', 'dsh', '--session-id', ROOT, '--file', 'x']);
    assert('session-id 与 file 同传报错', bothLocator.code !== 0 && /二选一/.test(bothLocator.err), bothLocator.err);

    const unsupported = run(['export', '--harness', 'zcode', '--session-id', ROOT]);
    assert('不支持 harness 报错', unsupported.code !== 0 && /不支持/.test(unsupported.err), unsupported.err);

    const notFound = run(['export', '--harness', 'dsh', '--session-id', 'no-such-id']);
    assert('会话 id 找不到报错', notFound.code !== 0 && /未找到/.test(notFound.err), notFound.err);

    const multiple = run(['export', '--harness', 'dsh', '--session-id', 'dupe-session']);
    assert('会话 id 多候选报错', multiple.code !== 0 && /多个候选/.test(multiple.err), multiple.err);

    const conflict = run([
      'show',
      '--export',
      exportId,
      '--item',
      's1.t1.c2',
      '--tail',
      '5',
      '--offset',
      '2',
    ]);
    assert('tail 与 offset 同传报错', conflict.code !== 0 && /互斥/.test(conflict.err), conflict.err);

    const stale = (() => {
      const file = path.join(dshHome, 'sessions', '--selftest--', ROOT, 'session.v4.jsonl.zstd');
      const buffer = fs.readFileSync(file);
      fs.writeFileSync(file, buffer);
      const refreshed = run(['show', '--export', exportId, '--layer', '0']);
      return refreshed;
    })();
    assert('源文件变更后提示重新 export', stale.code !== 0 && /过期/.test(stale.err), stale.err);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  const failed = results.filter((result) => !result.ok);
  for (const result of failed) {
    process.stderr.write(`✗ ${result.name}${result.detail ? `: ${result.detail}` : ''}\n`);
  }
  if (failed.length) {
    process.stderr.write(`self-test failed: ${failed.length}/${results.length} assertions\n`);
    process.exit(1);
  }
  out(`self-test ok: ${results.length} assertions`);
}

/* -------------------------------- main -------------------------------- */

function main(argv) {
  const opts = parseArgs(argv);
  if (opts['--self-test']) {
    selfTest();
    return;
  }
  if (opts['--help']) {
    printHelp();
    return;
  }
  const command = opts._[0];
  if (command === 'export') {
    validateExport(opts);
    cmdExport(opts);
    return;
  }
  if (command === 'show') {
    validateShow(opts);
    cmdShow(opts, readIndex(opts['--export']));
    return;
  }
  if (command === 'clean') {
    cmdClean(opts);
    return;
  }
  fail(`未知命令：${command || '(空)'}；可用命令：export、show、clean、--self-test`);
}

try {
  main(process.argv.slice(2));
} catch (err) {
  if (err instanceof CliError) {
    process.stderr.write(`error: ${err.message}\n`);
  } else {
    process.stderr.write(`error: ${err && err.message ? err.message : String(err)}\n`);
    if (process.env.OPX_DEBUG) process.stderr.write(`${err && err.stack ? err.stack : ''}\n`);
  }
  process.exit(1);
}
