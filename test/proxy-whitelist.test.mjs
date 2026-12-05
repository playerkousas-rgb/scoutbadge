'use strict';

/**
 * test/proxy-whitelist.test.mjs
 * 2026-12-05 PDPO 匿名資料外洩修補驗證（本地 harness／mock 上游，零真實資料）。
 *
 * 覆蓋（規格 13 條 + 額外防禦深度）：
 *   A. api/proxy.js 憑證閘：非公開 action 冇 token／sig → 401 NO_CREDENTIALS，零上游 fetch
 *   B. Code.gs doGet action=load：冇有效 token／sig → 拒絕（唔可以 handleLoad(null)）
 *   C. getRegistrySafe：apikey ＋ 領袖 token 並存
 *   D. getOtherBadges／getServiceRecords：非領袖唔可讀他人（缺省＝自己）
 *
 * 一律用 fetch stub 同 test/gasvm.js（真 Code.gs 原碼）做本地驗證，
 * 唔會打任何真站、唔會掂任何真實 PII。
 */

import assert from 'node:assert';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const proxyHandler = require(path.join(ROOT, 'api', 'proxy.js'));
const { createBrowserSession } = require(path.join(ROOT, 'lib', 'super-auth.js'));
const { makeGas } = require(path.join(ROOT, 'test', 'gasvm.js'));

// ---------------------------------------------------------------- 環境
const TROOP_ID = '0082';
const BACKEND = 'https://script.google.com/macros/s/TROOP_A/exec';
const SERVER_KEY = 'server-key-a';
const GAS_TOKEN = 'gas-token-valid-001';

function configureEnv() {
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('TROOP_') || key.startsWith('SUPER_') || key.startsWith('PORTAL_')) delete process.env[key];
  }
  process.env.TROOP_0082_NAME = '第 82 旅（whitelist test）';
  process.env.TROOP_0082_BACKEND = BACKEND;
  process.env.TROOP_0082_APIKEY = SERVER_KEY;
  // 信封加密需要 SUPER_KEY（本地測試金鑰，唔係任何真實憑證）
  process.env.SUPER_KEY = 'test-super-key-42';
}

function response() {
  const out = { statusCode: 0, body: null, headers: {} };
  out.setHeader = (name, value) => { out.headers[String(name).toLowerCase()] = value; };
  out.status = (statusCode) => { out.statusCode = statusCode; return out; };
  out.json = (body) => { out.body = body; return out; };
  return out;
}

async function callProxy(body) {
  const res = response();
  await proxyHandler({ method: 'POST', body, headers: {} }, res);
  return res;
}

// ---------------------------------------------------------------- mock 上游
// 模擬真 GAS 行為：load 只認有效 token，其他公開 action 回 success。
// fetchCount 用嚟證明「匿名請求零上游 fetch」。
let fetchCount = 0;
let lastRequest = null;

function installFetchStub() {
  fetchCount = 0;
  lastRequest = null;
  global.fetch = async (url, options = {}) => {
    fetchCount += 1;
    const u = new URL(String(url));
    const method = String(options.method || 'GET').toUpperCase();
    let body = null;
    try { body = options.body ? JSON.parse(options.body) : null; } catch (_) { body = null; }
    const action = (method === 'GET' ? u.searchParams.get('action') : null) || (body && body.action) || '';
    lastRequest = { url: String(url), method, action, query: u.searchParams, body };
    const json = (obj) => ({ status: 200, text: async () => JSON.stringify(obj) });

    if (action === 'load') {
      const tok = u.searchParams.get('token');
      if (tok !== GAS_TOKEN) {
        return json({ success: false, error: 'Token 無效或過期', code: 401, legacyCode: 401 });
      }
      return json({
        success: true,
        me: { scoutId: '1234560001', name: '團員甲', role: 'member', can_tick: false, allowed_badges: '' },
        members: [{ scoutId: '1234560001', name: '團員甲' }],
        progress: {}, flatProgress: {}, pendingRequests: [], otherBadges: {},
        logs: [], logsSupported: false, logRequests: [], logRequestsSupported: false,
        view_as: 'member', gsVersion: 'test', gsReleaseDate: '2026-12-05',
        initRequired: false, initializedGsVersion: 'test'
      });
    }
    if (action === 'login') {
      return json({ success: true, token: GAS_TOKEN, user: { scoutId: '1234560001', name: '團員甲', role: 'member' } });
    }
    if (action === 'getRegistrySafe') return json({ success: true, members: [{ scoutId: '1234560001', name: '團員甲' }] });
    return json({ success: true, members: [], allowLocal: true, login_mode: 'standalone', config: {} });
  };
}

// 真 session token：喺 configureEnv() 之後先產生（信封加密需要 SUPER_KEY）
let browserToken = null;

// ---------------------------------------------------------------- 測試
const results = [];
function ok(n, label, fn) {
  results.push({ n, label, fn });
}

// 1. 真 token 的 load 正常（me 非 null）
ok(1, '真 token 的 load 正常（me 非 null）', async () => {
  fetchCount = 0;
  const res = await callProxy({ troopId: TROOP_ID, action: 'load', token: browserToken });
  assert.strictEqual(res.statusCode, 200, JSON.stringify(res.body));
  assert.strictEqual(res.body.success, true, JSON.stringify(res.body));
  assert.ok(res.body.me && res.body.me.scoutId === '1234560001', 'me 必須非 null');
  assert.strictEqual(fetchCount, 1, '真 token 要打到上游一次');
});

// 2. login 無 token 正常
ok(2, 'login 無 token 正常', async () => {
  fetchCount = 0;
  const res = await callProxy({ troopId: TROOP_ID, action: 'login', login_id: '1234560001', password: 'Passw0rd!' });
  assert.strictEqual(res.statusCode, 200, JSON.stringify(res.body));
  assert.strictEqual(res.body.success, true, JSON.stringify(res.body));
  assert.strictEqual(fetchCount, 1);
});

// 3. requestPasswordReset / confirmPasswordReset 無 token 正常（剝欄位邏輯維持）
ok(3, 'requestPasswordReset／confirmPasswordReset 無 token 正常', async () => {
  for (const action of ['requestPasswordReset', 'confirmPasswordReset']) {
    fetchCount = 0;
    const res = await callProxy({
      troopId: TROOP_ID, action, scoutId: '1234560001',
      token: browserToken, sig: 'xx', sig_ts: '1', sig_nonce: 'n', role: 'super_admin', on_behalf: 'x'
    });
    assert.strictEqual(res.statusCode, 200, action + ' ' + JSON.stringify(res.body));
    assert.strictEqual(res.body.success, true, action + ' ' + JSON.stringify(res.body));
    assert.strictEqual(fetchCount, 1, action);
    const fwd = lastRequest.body;
    for (const banned of ['token', 'sig', 'sig_ts', 'sig_nonce', 'role', 'on_behalf']) {
      assert.strictEqual(fwd[banned], undefined, action + ' 必須剝除 ' + banned);
    }
    assert.strictEqual(fwd.apikey, SERVER_KEY, '忘記密碼仍然由伺服器注入 API key（既有正確行為）');
  }
});

// 4. apply 無 token 正常
ok(4, 'apply 無 token 正常', async () => {
  fetchCount = 0;
  const res = await callProxy({ troopId: TROOP_ID, action: 'apply', scoutId: '1234560009', name: '新申請人', email: 'new@example.org', requested_role: 'member' });
  assert.strictEqual(res.statusCode, 200, JSON.stringify(res.body));
  assert.strictEqual(res.body.success, true, JSON.stringify(res.body));
  assert.strictEqual(fetchCount, 1);
});

// 5. getLoginMode / ecStatus 無 token 正常
ok(5, 'getLoginMode／ecStatus 無 token 正常', async () => {
  for (const action of ['getLoginMode', 'ecStatus']) {
    fetchCount = 0;
    const res = await callProxy({ troopId: TROOP_ID, action });
    assert.strictEqual(res.statusCode, 200, action + ' ' + JSON.stringify(res.body));
    assert.strictEqual(res.body.success, true, action + ' ' + JSON.stringify(res.body));
    assert.strictEqual(fetchCount, 1, action);
  }
});

// 6. 匿名 load → 401，且零上游 fetch
ok(6, '匿名 load → 401 NO_CREDENTIALS，零上游 fetch（fetchCount 必須為 0）', async () => {
  fetchCount = 0;
  const res = await callProxy({ troopId: TROOP_ID, action: 'load' });
  assert.strictEqual(res.statusCode, 401, JSON.stringify(res.body));
  assert.strictEqual(res.body.code, 'NO_CREDENTIALS', JSON.stringify(res.body));
  assert.strictEqual(fetchCount, 0, '匿名 load 絕不可打上游（借 API key）');
  assert.strictEqual(res.body.members, undefined, '唔可以回 members');
});

// 7. 匿名 getRegistrySafe → 401（唔可以有 members）
ok(7, '匿名 getRegistrySafe → 401（body 唔可以有 members）', async () => {
  fetchCount = 0;
  const res = await callProxy({ troopId: TROOP_ID, action: 'getRegistrySafe' });
  assert.strictEqual(res.statusCode, 401, JSON.stringify(res.body));
  assert.strictEqual(res.body.code, 'NO_CREDENTIALS');
  assert.strictEqual(res.body.members, undefined);
  assert.strictEqual(fetchCount, 0);
});

// 8. 匿名 getConfig → 401
ok(8, '匿名 getConfig → 401', async () => {
  fetchCount = 0;
  const res = await callProxy({ troopId: TROOP_ID, action: 'getConfig' });
  assert.strictEqual(res.statusCode, 401, JSON.stringify(res.body));
  assert.strictEqual(res.body.code, 'NO_CREDENTIALS');
  assert.strictEqual(fetchCount, 0);
});

// 9. 匿名 getAllUsers → 401
ok(9, '匿名 getAllUsers → 401', async () => {
  fetchCount = 0;
  const res = await callProxy({ troopId: TROOP_ID, action: 'getAllUsers' });
  assert.strictEqual(res.statusCode, 401, JSON.stringify(res.body));
  assert.strictEqual(res.body.code, 'NO_CREDENTIALS');
  assert.strictEqual(fetchCount, 0);
});

// 10. 垃圾 token 'x' 的 load → 401 或 GAS 拒絕（唔可以回 members）
ok(10, "垃圾 token 'x' 的 load → 401 或上游/GAS 拒絕（唔回 members）", async () => {
  fetchCount = 0;
  const res = await callProxy({ troopId: TROOP_ID, action: 'load', token: 'x' });
  const rejected = res.statusCode === 401 || res.body.success === false;
  assert.ok(rejected, '必須係 401 或被拒絕：' + JSON.stringify(res.body));
  assert.strictEqual(res.body.members, undefined, '唔回 members：' + JSON.stringify(res.body));
  assert.notStrictEqual(res.body.success, true, '垃圾 token 唔可以當成功');
});

// 11. 上游 sig（sig+sig_ts+sig_nonce）無 token 的 load → 放行
ok(11, '上游 sig（sig+sig_ts+sig_nonce）無 token 的 load → 放行（唔整死旅系統）', async () => {
  fetchCount = 0;
  const res = await callProxy({
    troopId: TROOP_ID, action: 'load',
    sig: 'a'.repeat(64), sig_ts: '1764000000', sig_nonce: 'nonce-abc-123'
  });
  assert.notStrictEqual(res.body.code, 'NO_CREDENTIALS', '帶 sig 唔可以被憑證閘攔截：' + JSON.stringify(res.body));
  assert.strictEqual(res.statusCode, 200, JSON.stringify(res.body));
  assert.strictEqual(fetchCount, 1, '帶 sig 要放行到上游');
});

// 12. 團員 A 用自己 token + targetScoutId=B 讀 getServiceRecords → 403（修 D）
ok(12, '團員 A 自己 token + targetScoutId=B 讀 getServiceRecords → 403', async (gas) => {
  const key = 'TESTKEY123';
  const cross = gas.post({ action: 'getServiceRecords', apikey: key, token: 'tok-a', targetScoutId: '1234560002' });
  assert.strictEqual(cross.success, false, JSON.stringify(cross));
  assert.strictEqual(cross.code, 403, JSON.stringify(cross));
  assert.ok(!Array.isArray(cross.records) || cross.records.length === 0, '唔回他人紀錄');
  // 缺省＝自己：仍然讀到自己
  const own = gas.post({ action: 'getServiceRecords', apikey: key, token: 'tok-a' });
  assert.strictEqual(own.success, true, JSON.stringify(own));
  assert.ok(own.records.length >= 1, '自己嘅服務紀錄照讀');
  // 領袖可以讀他人（唔可以一刀切斬死領袖）
  const leader = gas.post({ action: 'getServiceRecords', apikey: key, token: 'tok-leader', targetScoutId: '1234560002' });
  assert.strictEqual(leader.success, true, JSON.stringify(leader));
});

// 13. 家長 sig bearer 經 GET load 仍可取自己子女
ok(13, '家長 sig bearer 經 GET load 仍可取自己子女', async (gas) => {
  const key = 'TESTKEY123';
  const exp = Math.floor(Date.now() / 1000) + 600;
  const childId = 'PROG_0082S';
  const sub = 'parent@example.test';
  const scope = JSON.stringify({ role: 'parent', children_ids: ['1234560001'] });
  const sig = crypto.createHmac('sha256', key).update(`${childId}|${sub}|${scope}|${exp}`).digest('hex');
  const res = gas.get({ action: 'load', childId, sub, scope, exp: String(exp), sig });
  assert.strictEqual(res.success, true, JSON.stringify(res).slice(0, 300));
  assert.strictEqual(res.view_as, 'parent');
  assert.ok(Array.isArray(res.members) && res.members.length === 1, '只回自己子女：' + JSON.stringify(res.members));
  assert.strictEqual(res.members[0].scoutId, '1234560001');
  assert.ok(!(res.members || []).some((m) => m.scoutId === '1234560002'), '唔回其他團員');
});

// --- 額外：B / C / D 及白名單形態（防禦深度）---

ok(14, 'GAS doGet 匿名 load（只 apikey）→ 拒絕，唔回全旅資料', async (gas) => {
  const res = gas.get({ action: 'load', apikey: 'TESTKEY123' });
  assert.strictEqual(res.success, false, JSON.stringify(res).slice(0, 200));
  assert.strictEqual(res.members, undefined, '唔回 members');
  assert.strictEqual(res.logs, undefined, '唔回 logs');
  assert.strictEqual(res.progress, undefined, '唔回 progress');
});

ok(15, 'GAS getRegistrySafe 只 apikey（冇領袖 token）→ 403；有領袖 token → 名冊', async (gas) => {
  const key = 'TESTKEY123';
  const bare = gas.post({ action: 'getRegistrySafe', apikey: key });
  assert.strictEqual(bare.success, false, JSON.stringify(bare));
  assert.strictEqual(bare.code, 403);
  assert.strictEqual(bare.members, undefined);
  const member = gas.post({ action: 'getRegistrySafe', apikey: key, token: 'tok-a' });
  assert.strictEqual(member.success, false, '一般團員 token 都唔可以：' + JSON.stringify(member));
  const leader = gas.post({ action: 'getRegistrySafe', apikey: key, token: 'tok-leader' });
  assert.strictEqual(leader.success, true, JSON.stringify(leader));
  assert.ok(Array.isArray(leader.members) && leader.members.length >= 3);
});

ok(16, '團員 A 讀 B 的 getOtherBadges → 403；缺省自己／領袖 → 成功', async (gas) => {
  const key = 'TESTKEY123';
  const cross = gas.post({ action: 'getOtherBadges', apikey: key, token: 'tok-a', targetScoutId: '1234560002' });
  assert.strictEqual(cross.success, false, JSON.stringify(cross));
  assert.strictEqual(cross.code, 403);
  const own = gas.post({ action: 'getOtherBadges', apikey: key, token: 'tok-a' });
  assert.strictEqual(own.success, true, JSON.stringify(own));
  const leader = gas.post({ action: 'getOtherBadges', apikey: key, token: 'tok-leader', targetScoutId: '1234560002' });
  assert.strictEqual(leader.success, true, JSON.stringify(leader));
});

ok(17, 'GAS doPost 匿名 load（apikey 冇 user）→ 401（第二層維持正確）', async (gas) => {
  const res = gas.post({ action: 'load', apikey: 'TESTKEY123' });
  assert.strictEqual(res.success, false, JSON.stringify(res));
  assert.strictEqual(res.members, undefined);
});

ok(18, '白名單形態：資料讀取已移出 PUBLIC_ACTIONS，並登記入 AUTH_ACTIONS', async () => {
  const pub = proxyHandler.PUBLIC_ACTIONS;
  const auth = proxyHandler.AUTH_ACTIONS;
  for (const a of ['login', 'apply', 'requestPasswordReset', 'confirmPasswordReset', 'getLoginMode', 'ecStatus', 'health', 'healthCheck', 'portalLogin', 'getDownstreamAccess', 'getAllowLocalLogin', 'submitFeedback']) {
    assert.ok(pub.has(a), 'PUBLIC_ACTIONS 必須保留 ' + a);
  }
  for (const a of ['load', 'getMembers', 'getConfig', 'getOtherBadges', 'getRegistrySafe', 'getServiceRecords', 'getLogRecords', 'getLogRequests', 'getAllUsers']) {
    assert.ok(!pub.has(a), a + ' 唔可以再係 PUBLIC_ACTIONS');
    assert.ok(auth.has(a), a + ' 必須登記入 AUTH_ACTIONS（第二層 set 查核）');
  }
});

// ---------------------------------------------------------------- GAS harness
function seedGas() {
  const key = 'TESTKEY123';
  const gas = makeGas({ apiKey: key });
  gas.sandbox.initializeSheets();
  const users = gas.sheets.get('Users');
  users.appendRow(['1234560001', '團員甲', 'a@example.org', 'member', 'hash', '', '', '', '', '', '', 'active', '', '', 'member', false]);
  users.appendRow(['1234560002', '團員乙', 'b@example.org', 'member', 'hash', '', '', '', '', '', '', 'active', '', '', 'member', false]);
  users.appendRow(['L100', '領袖丙', 'leader@example.org', 'branch_leader', 'hash', '', '', '', '', '', '', 'active', '', '', 'member', false]);
  const tokens = gas.sheets.get('Tokens');
  tokens.appendRow(['tok-a', '1234560001', '2026-01-01', '2099-01-01']);
  tokens.appendRow(['tok-b', '1234560002', '2026-01-01', '2099-01-01']);
  tokens.appendRow(['tok-leader', 'L100', '2026-01-01', '2099-01-01']);
  // 服務紀錄（B 有一筆）
  gas.sheets.get('服務紀錄').appendRow(['SRV_1', '1234560002', '團員乙', '露營服務', '2026-03-01', 4, '郊野', '營地', 'L100', 'approved', '']);
  gas.sheets.get('服務紀錄').appendRow(['SRV_2', '1234560001', '團員甲', '清潔服務', '2026-03-02', 2, '公園', '清潔', 'L100', 'approved', '']);
  // 其他獎章（B 有一枚）
  gas.sheets.get('其他獎章').appendRow(['1234560002', 'OB_B', '乙的外部獎章', '2026-02-01', 'C002']);
  gas.sheets.get('其他獎章').appendRow(['1234560001', 'OB_A', '甲的外部獎章', '2026-02-02', 'C001']);
  return gas;
}

// ---------------------------------------------------------------- run
async function main() {
  configureEnv();
  browserToken = createBrowserSession({
    gasToken: GAS_TOKEN,
    troopId: TROOP_ID,
    backend: BACKEND,
    apikey: SERVER_KEY
  });
  installFetchStub();
  const gas = seedGas();

  let passed = 0;
  let failed = 0;
  for (const t of results) {
    try {
      await t.fn(gas);
      passed += 1;
      console.log(`  [PASS] ${String(t.n).padStart(2)}. ${t.label}`);
    } catch (err) {
      failed += 1;
      console.log(`  [FAIL] ${String(t.n).padStart(2)}. ${t.label}`);
      console.log('         ' + String(err && err.message || err).split('\n')[0]);
    }
  }
  console.log(`\nproxy-whitelist: ${passed} passed, ${failed} failed (共 ${results.length} 條)`);
  if (failed > 0) process.exitCode = 1;
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
