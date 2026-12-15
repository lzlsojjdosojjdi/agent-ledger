import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { createServer, hashEntry } from '../ledgerd.mjs';

const tokens = [
  { id: 'admin', token: 'admin-token', scopes: ['admin'] },
  { id: 'owner', token: 'owner-token', scopes: ['owner'] },
  { id: 'appender', token: 'append-token', scopes: ['append'] },
  { id: 'reader', token: 'read-token', scopes: ['read'] },
];

const ADMIN = 'admin-token';
const OWNER = 'owner-token';
const APPEND = 'append-token';
const READ = 'read-token';

let dataDir;
let tokensPath;
let server;
let baseURL;
let firstEntry;
let secondEntry;
let issuedToken;

async function startServer() {
  const instance = createServer({ dataDir, tokensPath });

  instance.listen(0, '127.0.0.1');
  await once(instance, 'listening');

  return {
    server: instance,
    baseURL: `http://127.0.0.1:${instance.address().port}`,
  };
}

async function closeServer(instance) {
  if (!instance?.listening) return;

  await new Promise((resolve, reject) => {
    instance.close((error) => {
      if (error) reject(error);
      else resolve();
    });
    instance.closeIdleConnections?.();
  });
}

async function request(
  pathname,
  { method = 'GET', token, body, url = baseURL } = {},
) {
  const headers = {};

  if (token !== undefined) {
    headers.Authorization = `Bearer ${token}`;
  }

  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }

  const response = await fetch(`${url}${pathname}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });

  const text = await response.text();
  const contentType = response.headers.get('content-type') ?? '';

  return {
    status: response.status,
    contentType,
    text,
    json:
      text && contentType.includes('application/json')
        ? JSON.parse(text)
        : undefined,
  };
}

function assertEntry(entry, expected, seq, prev) {
  assert.equal(entry.seq, seq);
  assert.equal(entry.prev, prev);
  assert.equal(entry.agent, expected.agent);
  assert.equal(entry.kind, expected.kind);
  assert.equal(entry.body, expected.body);
  assert.ok(entry.ts !== undefined && entry.ts !== null);
  assert.notEqual(entry.ts, '');
  assert.match(entry.hash, /^[a-f0-9]{64}$/);

  const recalculated = hashEntry(
    entry.prev,
    entry.seq,
    entry.ts,
    entry.agent,
    entry.kind,
    entry.body,
  );

  assert.equal(entry.hash, recalculated);
}

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ledgerd-test-'));
  tokensPath = path.join(dataDir, 'tokens.json');

  fs.writeFileSync(tokensPath, JSON.stringify(tokens, null, 2), 'utf8');

  ({ server, baseURL } = await startServer());
});

after(async () => {
  try {
    await closeServer(server);
  } finally {
    if (dataDir) {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  }
});

test('hashEntry 按指定字段顺序和竖线分隔符计算 SHA-256', () => {
  const args = [
    'GENESIS',
    1,
    '2026-01-01T00:00:00.000Z',
    'agent-a',
    'note',
    '测试正文 | 包含分隔符\n第二行',
  ];

  const expected = createHash('sha256')
    .update(args.join('|'), 'utf8')
    .digest('hex');

  assert.equal(hashEntry(...args), expected);
});

test('GET /healthz 无 token 返回 200 和 ok:true', async () => {
  const response = await request('/healthz');

  assert.equal(response.status, 200);
  assert.deepEqual(response.json, { ok: true });
});

test('GET /entries 无 token 返回 401', async () => {
  const response = await request('/entries');

  assert.equal(response.status, 401);
});

test('GET /entries 使用错误 token 返回 401', async () => {
  const response = await request('/entries', {
    token: 'invalid-token',
  });

  assert.equal(response.status, 401);
});

test('read token POST /entries 返回 403', async () => {
  const response = await request('/entries', {
    method: 'POST',
    token: READ,
    body: {
      agent: 'reader',
      kind: 'note',
      body: '不应写入的条目',
    },
  });

  assert.equal(response.status, 403);
});

test('append token PUT /body 返回 403', async () => {
  const response = await request('/body', {
    method: 'PUT',
    token: APPEND,
    body: { body: '不应写入的正文' },
  });

  assert.equal(response.status, 403);
});

test('owner token PUT /body 成功并持久化正文', async () => {
  const body = '# 测试账本\n\n这是 owner 写入的正文。';

  const response = await request('/body', {
    method: 'PUT',
    token: OWNER,
    body: { body },
  });

  assert.equal(response.status, 200);
  assert.deepEqual(response.json, { ok: true });

  const storedBody = fs.readFileSync(path.join(dataDir, 'body.md'), 'utf8');
  assert.ok(storedBody.includes(body));
});

test('GET /ledger 返回包含正文和回执区的 text/markdown', async () => {
  const response = await request('/ledger', {
    token: READ,
  });

  assert.equal(response.status, 200);
  assert.match(response.contentType, /^text\/markdown(?:\s*;|$)/i);
  assert.ok(response.text.includes('# 测试账本'));
  assert.ok(response.text.includes('这是 owner 写入的正文。'));
  assert.match(response.text, /^## 回执\s*$/m);
});

test('POST /entries 分别缺少 agent、kind、body 时返回 400', async () => {
  const validEntry = {
    agent: 'agent-a',
    kind: 'note',
    body: '完整条目',
  };

  for (const field of ['agent', 'kind', 'body']) {
    const body = { ...validEntry };
    delete body[field];

    const response = await request('/entries', {
      method: 'POST',
      token: APPEND,
      body,
    });

    assert.equal(response.status, 400, `缺少 ${field} 应返回 400`);
  }
});

// 以下用例按声明顺序共享账本，前面的失败请求不应产生任何条目。
test('append token POST /entries 两次生成 seq 1、2 和正确的哈希链', async () => {
  const firstPayload = {
    agent: 'agent-a',
    kind: 'note',
    body: '第一条回执',
  };

  const secondPayload = {
    agent: 'agent-b',
    kind: 'result',
    body: '第二条回执',
  };

  const firstResponse = await request('/entries', {
    method: 'POST',
    token: APPEND,
    body: firstPayload,
  });

  assert.equal(firstResponse.status, 201);
  firstEntry = firstResponse.json;
  assertEntry(firstEntry, firstPayload, 1, 'GENESIS');

  const secondResponse = await request('/entries', {
    method: 'POST',
    token: APPEND,
    body: secondPayload,
  });

  assert.equal(secondResponse.status, 201);
  secondEntry = secondResponse.json;
  assertEntry(secondEntry, secondPayload, 2, firstEntry.hash);

  assert.equal(secondEntry.seq, firstEntry.seq + 1);
  assert.equal(secondEntry.prev, firstEntry.hash);
  assert.notEqual(secondEntry.hash, firstEntry.hash);

  const storedEntries = fs
    .readFileSync(path.join(dataDir, 'entries.jsonl'), 'utf8')
    .trimEnd()
    .split(/\r?\n/)
    .map((line) => JSON.parse(line));

  assert.deepEqual(storedEntries, [firstEntry, secondEntry]);
});

test('GET /entries?since=1 只返回 seq 为 2 的条目', async () => {
  const response = await request('/entries?since=1', {
    token: READ,
  });

  assert.equal(response.status, 200);
  assert.ok(Array.isArray(response.json.entries));
  assert.equal(response.json.entries.length, 1);
  assert.equal(response.json.entries[0].seq, 2);
  assert.deepEqual(response.json.entries[0], secondEntry);
});

test('GET /entries?since=2 返回空数组', async () => {
  const response = await request('/entries?since=2', {
    token: READ,
  });

  assert.equal(response.status, 200);
  assert.deepEqual(response.json.entries, []);
});

test('GET /verify 验证两条记录的哈希链并返回 ok:true、count:2', async () => {
  const response = await request('/verify', {
    token: READ,
  });

  assert.equal(response.status, 200);
  assert.deepEqual(response.json, { ok: true, count: 2 });
});

test('owner 隐含 read 权限，可以读取全部条目', async () => {
  const response = await request('/entries', {
    token: OWNER,
  });

  assert.equal(response.status, 200);
  assert.deepEqual(response.json.entries, [firstEntry, secondEntry]);
});

test('owner token POST /tokens 返回 403', async () => {
  const response = await request('/tokens', {
    method: 'POST',
    token: OWNER,
    body: {
      id: 'unauthorized-token',
      scopes: ['append'],
    },
  });

  assert.equal(response.status, 403);
});

test('admin POST /tokens 增发具有 append 权限的新 token', async () => {
  const response = await request('/tokens', {
    method: 'POST',
    token: ADMIN,
    body: {
      id: 'new-appender',
      scopes: ['append'],
    },
  });

  assert.equal(response.status, 201);
  assert.equal(response.json.id, 'new-appender');
  assert.deepEqual(response.json.scopes, ['append']);
  assert.equal(typeof response.json.token, 'string');
  assert.ok(response.json.token.length > 0);

  issuedToken = response.json.token;

  assert.ok(!tokens.some(({ token }) => token === issuedToken));

  const storedTokens = JSON.parse(fs.readFileSync(tokensPath, 'utf8'));
  const storedToken = storedTokens.find(({ id }) => id === 'new-appender');

  assert.ok(storedToken);
  assert.equal(storedToken.token, issuedToken);
  assert.deepEqual(storedToken.scopes, ['append']);
});

test('新增发的 append token 可以 POST /entries 并延续哈希链', async () => {
  assert.ok(issuedToken);

  const payload = {
    agent: 'new-appender',
    kind: 'note',
    body: '新增发 token 写入的回执',
  };

  const response = await request('/entries', {
    method: 'POST',
    token: issuedToken,
    body: payload,
  });

  assert.equal(response.status, 201);
  assertEntry(response.json, payload, secondEntry.seq + 1, secondEntry.hash);
});

test('admin POST /tokens 使用重复 id 返回 409', async () => {
  const response = await request('/tokens', {
    method: 'POST',
    token: ADMIN,
    body: {
      id: 'new-appender',
      scopes: ['append'],
    },
  });

  assert.equal(response.status, 409);
});

test('admin DELETE /tokens/:id 成功吊销已增发的 token', async () => {
  const response = await request('/tokens/new-appender', {
    method: 'DELETE',
    token: ADMIN,
  });

  assert.equal(response.status, 200);
  assert.deepEqual(response.json, { ok: true });

  const storedTokens = JSON.parse(fs.readFileSync(tokensPath, 'utf8'));

  assert.equal(
    storedTokens.some(({ id }) => id === 'new-appender'),
    false,
  );
});

test('已吊销的 token 再次 POST /entries 返回 401', async () => {
  assert.ok(issuedToken);

  const response = await request('/entries', {
    method: 'POST',
    token: issuedToken,
    body: {
      agent: 'new-appender',
      kind: 'note',
      body: '吊销后不应写入的条目',
    },
  });

  assert.equal(response.status, 401);
});

test('admin DELETE /tokens/:id 删除不存在的 id 返回 404', async () => {
  const response = await request('/tokens/nonexistent-id', {
    method: 'DELETE',
    token: ADMIN,
  });

  assert.equal(response.status, 404);
});

test('append token POST kind=body 条目返回 403，owner 可以追加', async () => {
  const rejected = await request('/entries', {
    method: 'POST',
    token: APPEND,
    body: {
      agent: 'appender',
      kind: 'body',
      body: '不应写入的正文条目',
    },
  });

  assert.equal(rejected.status, 403);

  const accepted = await request('/entries', {
    method: 'POST',
    token: OWNER,
    body: {
      agent: 'owner',
      kind: 'body',
      body: 'owner 追加的正文条目',
    },
  });

  assert.equal(accepted.status, 201);
  assert.equal(accepted.json.kind, 'body');
});

// 篡改用例必须最后执行，重新创建服务实例以从磁盘加载被修改的记录。
test('篡改 entries.jsonl 第一条记录的 body 后重启服务，GET /verify 返回 brokenAt:1', async () => {
  await closeServer(server);

  const entriesPath = path.join(dataDir, 'entries.jsonl');
  const lines = fs.readFileSync(entriesPath, 'utf8').trimEnd().split(/\r?\n/);

  assert.ok(lines.length >= 2);

  const tamperedEntry = JSON.parse(lines[0]);

  assert.equal(tamperedEntry.seq, 1);
  assert.equal(tamperedEntry.hash, firstEntry.hash);

  tamperedEntry.body = `${tamperedEntry.body}（已篡改）`;

  assert.notEqual(tamperedEntry.body, firstEntry.body);

  lines[0] = JSON.stringify(tamperedEntry);
  fs.writeFileSync(entriesPath, `${lines.join('\n')}\n`, 'utf8');

  ({ server, baseURL } = await startServer());

  const response = await request('/verify', {
    token: READ,
  });

  assert.equal(response.status, 200);
  assert.equal(response.json.ok, false);
  assert.equal(response.json.brokenAt, 1);
});