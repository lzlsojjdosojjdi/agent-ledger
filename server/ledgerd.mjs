import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const MAX_BODY_SIZE = 1024 * 1024;
const GENESIS = 'GENESIS';
const VALID_SCOPES = new Set(['read', 'append', 'owner', 'admin']);

const SCOPE_PERMISSIONS = {
  read: new Set(['read']),
  append: new Set(['append']),
  owner: new Set(['read', 'append', 'owner']),
  admin: new Set(['read', 'append', 'owner', 'admin']),
};

const timeFormatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});

// 生成上海时区的 ISO 8601 时间戳。
function shanghaiTimestamp() {
  const parts = Object.fromEntries(
    timeFormatter
      .formatToParts(new Date())
      .filter(({ type }) => type !== 'literal')
      .map(({ type, value }) => [type, value]),
  );

  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}+08:00`;
}

// 严格按照约定的字段顺序计算哈希。
export function hashEntry(prev, seq, ts, agent, kind, body) {
  return crypto
    .createHash('sha256')
    .update(`${prev}|${seq}|${ts}|${agent}|${kind}|${body}`, 'utf8')
    .digest('hex');
}

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
  }
}

function sendJson(res, status, data) {
  const payload = JSON.stringify(data);

  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
  });

  res.end(payload);
}

function sendMarkdown(res, markdown) {
  res.writeHead(200, {
    'Content-Type': 'text/markdown; charset=utf-8',
    'Content-Length': Buffer.byteLength(markdown),
    'Cache-Control': 'no-store',
  });

  res.end(markdown);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function isValidScopes(scopes) {
  return (
    Array.isArray(scopes) &&
    scopes.length > 0 &&
    scopes.every((scope) => VALID_SCOPES.has(scope))
  );
}

// 按实际接收的字节数限制请求体，同时支持分块传输。
function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;

    function fail(error) {
      if (settled) return;

      settled = true;
      chunks.length = 0;
      reject(error);
    }

    req.on('error', () => {
      fail(new HttpError(400, 'Failed to read request body'));
    });

    req.on('aborted', () => {
      fail(new HttpError(400, 'Request aborted'));
    });

    if (Number(req.headers['content-length']) > MAX_BODY_SIZE) {
      fail(new HttpError(413, 'Request body too large'));
      req.resume();
      return;
    }

    req.on('data', (chunk) => {
      if (settled) return;

      size += chunk.length;

      if (size > MAX_BODY_SIZE) {
        fail(new HttpError(413, 'Request body too large'));
        return;
      }

      chunks.push(chunk);
    });

    req.on('end', () => {
      if (settled) return;

      let data;

      try {
        const text = new TextDecoder('utf-8', { fatal: true }).decode(
          Buffer.concat(chunks, size),
        );

        data = JSON.parse(text);
      } catch {
        fail(new HttpError(400, 'Invalid JSON'));
        return;
      }

      if (data === null || typeof data !== 'object' || Array.isArray(data)) {
        fail(new HttpError(400, 'JSON object required'));
        return;
      }

      settled = true;
      resolve(data);
    });
  });
}

function readTextOrEmpty(filePath) {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return '';
    throw error;
  }
}

// 在目标文件所在目录创建临时文件，通过原子重命名完成替换。
function atomicWriteFile(filePath, content) {
  const tempPath = path.join(
    path.dirname(filePath),
    `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(8).toString('hex')}.tmp`,
  );

  let fd;

  try {
    fd = fs.openSync(tempPath, 'wx', 0o600);
    fs.writeFileSync(fd, content, 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;

    fs.renameSync(tempPath, filePath);
  } catch (error) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // 保留原始错误。
      }
    }

    try {
      fs.unlinkSync(tempPath);
    } catch {
      // 临时文件可能尚未创建或已被移除。
    }

    throw error;
  }
}

function loadTokens(tokensPath) {
  let content;

  try {
    content = fs.readFileSync(tokensPath, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;

    // 首次启动创建空令牌列表，初始管理员由部署方预置。
    atomicWriteFile(tokensPath, '[]\n');
    return [];
  }

  const tokens = JSON.parse(content);

  if (!Array.isArray(tokens)) {
    throw new Error('tokens.json must contain an array');
  }

  const ids = new Set();
  const secrets = new Set();

  for (const item of tokens) {
    if (
      !item ||
      typeof item !== 'object' ||
      !isNonEmptyString(item.id) ||
      !isNonEmptyString(item.token) ||
      !isValidScopes(item.scopes)
    ) {
      throw new Error('Invalid token record in tokens.json');
    }

    if (ids.has(item.id) || secrets.has(item.token)) {
      throw new Error('Duplicate token ID or token in tokens.json');
    }

    ids.add(item.id);
    secrets.add(item.token);
  }

  return tokens;
}

function saveTokens(tokensPath, tokens) {
  atomicWriteFile(tokensPath, `${JSON.stringify(tokens, null, 2)}\n`);
}

function authenticate(req, tokens, requiredScope) {
  const authorization = req.headers.authorization;
  const match = /^Bearer[ \t]+(\S+)$/i.exec(authorization ?? '');

  if (!match) {
    throw new HttpError(401, 'Unauthorized');
  }

  const provided = Buffer.from(match[1], 'utf8');

  const record = tokens.find(({ token }) => {
    const expected = Buffer.from(token, 'utf8');

    return (
      provided.length === expected.length &&
      crypto.timingSafeEqual(provided, expected)
    );
  });

  if (!record) {
    throw new HttpError(401, 'Unauthorized');
  }

  const permitted = record.scopes.some((scope) =>
    SCOPE_PERMISSIONS[scope].has(requiredScope),
  );

  if (!permitted) {
    throw new HttpError(403, 'Forbidden');
  }

  return record;
}

// 保留损坏行的位置，确保 /verify 能报告对应的序号。
function readEntries(entriesPath) {
  const content = readTextOrEmpty(entriesPath);

  if (content.length === 0) {
    return [];
  }

  const lines = content.split('\n');

  if (lines.at(-1) === '') {
    lines.pop();
  }

  return lines.map((line) => {
    try {
      return JSON.parse(line);
    } catch {
      return null;
    }
  });
}

function verifyEntries(entries) {
  let prev = GENESIS;

  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index];
    const expectedSeq = index + 1;

    if (
      !entry ||
      typeof entry !== 'object' ||
      Array.isArray(entry) ||
      entry.seq !== expectedSeq ||
      entry.prev !== prev ||
      !isNonEmptyString(entry.ts) ||
      !isNonEmptyString(entry.agent) ||
      !isNonEmptyString(entry.kind) ||
      !isNonEmptyString(entry.body) ||
      typeof entry.hash !== 'string'
    ) {
      return { ok: false, brokenAt: expectedSeq };
    }

    const expectedHash = hashEntry(
      entry.prev,
      entry.seq,
      entry.ts,
      entry.agent,
      entry.kind,
      entry.body,
    );

    if (entry.hash !== expectedHash) {
      return { ok: false, brokenAt: expectedSeq };
    }

    prev = entry.hash;
  }

  return { ok: true, count: entries.length };
}

// 启动时重放已有账本。损坏时仍允许通过 /verify 检查。
function replayEntries(entriesPath) {
  const entries = readEntries(entriesPath);
  const verification = verifyEntries(entries);
  const lastEntry = entries.at(-1);

  return {
    seq: entries.length,
    lastHash: lastEntry?.hash ?? GENESIS,
    valid: verification.ok,
    brokenAt: verification.brokenAt,
    needsNewline:
      entries.length > 0 && !readTextOrEmpty(entriesPath).endsWith('\n'),
  };
}

function parseSince(searchParams) {
  const value = searchParams.get('since');

  if (value === null) return 0;

  if (!/^\d+$/.test(value)) {
    throw new HttpError(400, 'Invalid since parameter');
  }

  const since = Number(value);

  if (!Number.isSafeInteger(since)) {
    throw new HttpError(400, 'Invalid since parameter');
  }

  return since;
}

function renderLedger(body, entries) {
  const receipts = entries.map((entry, index) => {
    if (!entry || typeof entry !== 'object') {
      throw new HttpError(500, `Invalid ledger entry at ${index + 1}`);
    }

    return `- #${entry.seq} [${entry.ts}] ${entry.agent} (${entry.kind}): ${entry.body}`;
  });

  let markdown = body;

  if (markdown.length > 0) {
    if (!markdown.endsWith('\n')) {
      markdown += '\n';
    }

    if (!markdown.endsWith('\n\n')) {
      markdown += '\n';
    }
  }

  markdown += '## 回执\n';

  if (receipts.length > 0) {
    markdown += `${receipts.join('\n')}\n`;
  }

  return markdown;
}

const ROUTES = new Map([
  ['GET /ledger', 'read'],
  ['GET /entries', 'read'],
  ['GET /verify', 'read'],
  ['POST /entries', 'append'],
  ['PUT /body', 'owner'],
  ['POST /tokens', 'admin'],
]);

export function createServer({
  dataDir = process.env.LEDGER_DATA || path.join(process.cwd(), 'data'),
  tokensPath = process.env.LEDGER_TOKENS || path.join(dataDir, 'tokens.json'),
} = {}) {
  dataDir = path.resolve(dataDir);
  tokensPath = path.resolve(tokensPath);

  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.dirname(tokensPath), {
    recursive: true,
    mode: 0o700,
  });

  const entriesPath = path.join(dataDir, 'entries.jsonl');
  const bodyPath = path.join(dataDir, 'body.md');

  // 以追加模式创建账本，已有文件内容保持不变。
  fs.closeSync(fs.openSync(entriesPath, 'a', 0o600));

  let tokens = loadTokens(tokensPath);
  const state = replayEntries(entriesPath);

  if (!state.valid) {
    console.error(
      `Ledger verification failed at seq ${state.brokenAt}. Appending is disabled.`,
    );
  }

  function appendEntry(agent, kind, body) {
    if (!state.valid) {
      throw new HttpError(
        409,
        `Ledger integrity check failed at seq ${state.brokenAt}`,
      );
    }

    const seq = state.seq + 1;

    if (!Number.isSafeInteger(seq)) {
      throw new HttpError(500, 'Ledger sequence limit reached');
    }

    const ts = shanghaiTimestamp();
    const prev = state.lastHash;
    const hash = hashEntry(prev, seq, ts, agent, kind, body);
    const entry = { seq, ts, agent, kind, body, prev, hash };

    const line = `${state.needsNewline ? '\n' : ''}${JSON.stringify(entry)}\n`;

    // 单进程内同步完成序号分配、追加写入和状态更新，避免并发重复落账。
    const fd = fs.openSync(entriesPath, 'a', 0o600);

    try {
      fs.writeFileSync(fd, line, 'utf8');
      fs.fsyncSync(fd);
    } catch (error) {
      // 写入失败可能留下不完整记录，停止后续追加以保护哈希链。
      state.valid = false;
      state.brokenAt = seq;
      throw error;
    } finally {
      fs.closeSync(fd);
    }

    state.seq = seq;
    state.lastHash = hash;
    state.needsNewline = false;

    return entry;
  }

  async function handleRequest(req, res) {
    const method = req.method ?? '';

    let url;

    try {
      url = new URL(req.url ?? '/', 'http://localhost');
    } catch {
      throw new HttpError(400, 'Invalid request URL');
    }

    const { pathname, searchParams } = url;
    const route = `${method} ${pathname}`;

    if (route === 'GET /healthz') {
      return sendJson(res, 200, { ok: true });
    }

    const deleteMatch =
      method === 'DELETE' ? /^\/tokens\/([^/]+)$/.exec(pathname) : null;

    const requiredScope = deleteMatch ? 'admin' : ROUTES.get(route);

    if (!requiredScope) {
      throw new HttpError(404, 'Not found');
    }

    authenticate(req, tokens, requiredScope);

    if (Number(req.headers['content-length']) > MAX_BODY_SIZE) {
      throw new HttpError(413, 'Request body too large');
    }

    if (deleteMatch) {
      let id;

      try {
        id = decodeURIComponent(deleteMatch[1]);
      } catch {
        throw new HttpError(400, 'Invalid token ID');
      }

      const index = tokens.findIndex((item) => item.id === id);

      if (index === -1) {
        throw new HttpError(404, 'Token not found');
      }

      const nextTokens = tokens.filter((_, i) => i !== index);

      saveTokens(tokensPath, nextTokens);
      tokens = nextTokens;

      return sendJson(res, 200, { ok: true });
    }

    switch (route) {
      case 'POST /entries': {
        const { agent, kind, body } = await readJsonBody(req);

        // 等待请求体期间令牌可能被撤销，写入前再次检查。
        authenticate(req, tokens, 'append');

        if (
          !isNonEmptyString(agent) ||
          !isNonEmptyString(kind) ||
          !isNonEmptyString(body)
        ) {
          throw new HttpError(
            400,
            'agent, kind and body must be non-empty strings',
          );
        }

        // kind=body 是正文区的保留类型，非 owner 不得借回执接口写入。
        if (kind === 'body') {
          authenticate(req, tokens, 'owner');
        }

        const entry = appendEntry(agent, kind, body);

        return sendJson(res, 201, entry);
      }

      case 'GET /entries': {
        const since = parseSince(searchParams);
        const entries = readEntries(entriesPath);

        if (entries.some((entry) => !entry || typeof entry !== 'object')) {
          throw new HttpError(500, 'Invalid ledger entries');
        }

        return sendJson(res, 200, {
          entries: entries.filter((entry) => entry.seq > since),
        });
      }

      case 'GET /verify': {
        // 每次从磁盘读取，能够发现服务运行期间发生的文件篡改。
        const entries = readEntries(entriesPath);
        const result = verifyEntries(entries);

        if (!result.ok) {
          state.valid = false;
          state.brokenAt = result.brokenAt;
        }

        return sendJson(res, 200, result);
      }

      case 'PUT /body': {
        const { body } = await readJsonBody(req);

        authenticate(req, tokens, 'owner');

        if (typeof body !== 'string') {
          throw new HttpError(400, 'body must be a string');
        }

        atomicWriteFile(bodyPath, body);

        return sendJson(res, 200, { ok: true });
      }

      case 'GET /ledger': {
        const body = readTextOrEmpty(bodyPath);
        const entries = readEntries(entriesPath);
        const markdown = renderLedger(body, entries);

        return sendMarkdown(res, markdown);
      }

      case 'POST /tokens': {
        const { id, scopes } = await readJsonBody(req);

        authenticate(req, tokens, 'admin');

        if (!isNonEmptyString(id)) {
          throw new HttpError(400, 'id must be a non-empty string');
        }

        if (!isValidScopes(scopes)) {
          throw new HttpError(
            400,
            'scopes must be a non-empty array of read, append, owner or admin',
          );
        }

        if (tokens.some((item) => item.id === id)) {
          throw new HttpError(409, 'Token ID already exists');
        }

        const record = {
          id,
          token: crypto.randomBytes(24).toString('hex'),
          scopes: [...new Set(scopes)],
        };

        const nextTokens = [...tokens, record];

        saveTokens(tokensPath, nextTokens);
        tokens = nextTokens;

        return sendJson(res, 201, record);
      }

      default:
        throw new HttpError(404, 'Not found');
    }
  }

  const server = http.createServer((req, res) => {
    handleRequest(req, res).catch((error) => {
      // 消费尚未读取的请求体，避免影响后续连接处理。
      if (!req.complete && !req.destroyed) {
        req.resume();
      }

      if (res.destroyed || res.writableEnded) return;

      if (res.headersSent) {
        res.destroy();
        return;
      }

      if (error instanceof HttpError) {
        if (error.status === 401) {
          res.setHeader('WWW-Authenticate', 'Bearer');
        }

        if (error.status === 413) {
          res.setHeader('Connection', 'close');
        }

        sendJson(res, error.status, { error: error.message });
        return;
      }

      console.error('Request handling failed:', error);
      sendJson(res, 500, { error: 'Internal server error' });
    });
  });

  return server;
}

function main() {
  const host = process.env.LEDGER_HOST || '127.0.0.1';
  const portText = process.env.LEDGER_PORT || '8730';
  const port = Number(portText);

  if (
    !/^\d+$/.test(portText) ||
    !Number.isInteger(port) ||
    port < 0 ||
    port > 65535
  ) {
    throw new Error(`Invalid LEDGER_PORT: ${portText}`);
  }

  const server = createServer();
  let shuttingDown = false;

  server.on('error', (error) => {
    console.error('HTTP server error:', error);
    process.exitCode = 1;
  });

  server.listen(port, host, () => {
    const address = server.address();

    if (address && typeof address === 'object') {
      const displayHost =
        address.family === 'IPv6' ? `[${address.address}]` : address.address;

      console.log(`ledgerd listening on http://${displayHost}:${address.port}`);
    }
  });

  function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;

    console.log(`Received ${signal}, shutting down...`);

    // 停止接受新连接，等待进行中的请求完成。
    server.close((error) => {
      clearTimeout(forceCloseTimer);

      if (error) {
        console.error('Failed to close server:', error);
        process.exitCode = 1;
        return;
      }

      console.log('ledgerd stopped');
    });

    server.closeIdleConnections();

    // 避免长期未完成的请求阻塞进程退出。
    const forceCloseTimer = setTimeout(() => {
      console.error('Shutdown timeout, closing remaining connections');
      server.closeAllConnections();
    }, 30_000);

    forceCloseTimer.unref();
  }

  process.once('SIGTERM', () => shutdown('SIGTERM'));
  process.once('SIGINT', () => shutdown('SIGINT'));
}

// 仅直接执行 ledgerd.mjs 时启动，作为模块导入时由调用方控制监听。
if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  try {
    main();
  } catch (error) {
    console.error('Failed to start ledgerd:', error);
    process.exitCode = 1;
  }
}