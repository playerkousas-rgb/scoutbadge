'use strict';

/*
 * 2026-12-06 私隱修補：成員可見範圍（後端 fail-closed）
 *
 * 修補前：doGet?action=load 對任何已登入成員回傳全旅 members／progress／
 * flatProgress／otherBadges／pendingRequests，前端 index.html 只喺 UI 過濾，
 * 直接打 API 就繞過。修補後由 memberVisibilityPolicy_ 喺後端決定：
 *   冇設定＝只見自己（fail-closed）／allow_member_view_others 係總開關
 *   scope: private=自己 · team=同小隊 · team_leaders=小隊長先見同小隊 · troop=全旅
 *   領袖（role level ≥ 40）／獲授權勾選者（can_tick）→ 照舊見全旅
 *
 * 種子：3 個 member（甲 AA、乙 AA、丙 BB）＋ 1 個 branch_leader（can_tick=true），
 *      各有 1 條進度；甲持有 token。全部本地 gasvm，零真實資料。
 */

const assert = require('assert');
const { makeGas } = require('./gasvm');

const KEY = 'VISKEY1';
const JIA = '1234560001';
const YI = '1234560002';
const BING = '1234560003';
const LEADER = 'L200';

let passed = 0;
function ok(label, cond, extra) {
  if (cond === undefined) cond = true; // assert 已先行把關，呢度只係記錄 PASS
  if (!cond) throw new Error(label + (extra ? ' :: ' + extra : ''));
  passed += 1;
  console.log('  [PASS] ' + label);
}

function userRow(id, name, role, squad, squadRole, canTick) {
  return [id, name, id + '@example.org', role, 'hash', '', canTick, '', '', '', '', 'active', '', squad, squadRole, false];
}

function seed() {
  const gas = makeGas({ apiKey: KEY });
  gas.sandbox.initializeSheets();
  const users = gas.sheets.get('Users');
  users.appendRow(userRow(JIA, '成員甲', 'member', 'AA', 'member', false));
  users.appendRow(userRow(YI, '成員乙', 'member', 'AA', 'member', false));
  users.appendRow(userRow(BING, '成員丙', 'member', 'BB', 'member', false));
  users.appendRow(userRow(LEADER, '領袖', 'branch_leader', '', '', true));
  const tokens = gas.sheets.get('Tokens');
  tokens.appendRow(['tok-a', JIA, '2026-01-01', '2099-01-01']);
  tokens.appendRow(['tok-leader', LEADER, '2026-01-01', '2099-01-01']);
  const progress = gas.sheets.get('進度追蹤');
  progress.appendRow([JIA, 'L1-01', '2026-01-01', '', '甲的進度']);
  progress.appendRow([YI, 'L1-01', '2026-01-02', '', '乙的進度']);
  progress.appendRow([BING, 'L1-01', '2026-01-03', '', '丙的進度']);
  gas.sheets.get('其他獎章').appendRow([YI, 'OB_YI', '乙的外部獎章', '2026-02-01', 'C002']);
  gas.sheets.get('待批完成').appendRow(['REQ_1', BING, '丙', 'L1-01', '項目', '2026-01-01', '', 'pending', '2026-01-01']);
  return gas;
}

function setCfg(gas, key, value) {
  const rows = gas.sheets.get('SystemConfig')._rows;
  for (let i = 1; i < rows.length; i++) {
    if (String(rows[i][0]) === key) { rows[i][1] = value; return; }
  }
  gas.sheets.get('SystemConfig').appendRow([key, value, 'test', 'test']);
}

function cfg(gas, allow, scope) {
  setCfg(gas, 'allow_member_view_others', allow);
  setCfg(gas, 'member_progress_scope', scope);
}

function setSquadRole(gas, id, role) {
  const rows = gas.sheets.get('Users')._rows;
  for (let i = 1; i < rows.length; i++) {
    if (String(rows[i][0]) === id) { rows[i][14] = role; return; }
  }
  throw new Error('user not found: ' + id);
}

function loadJia(gas) {
  return gas.get({ action: 'load', apikey: KEY, token: 'tok-a' });
}

const ids = (list) => (list || []).map((m) => String(m.scoutId)).sort();
const keys = (obj) => Object.keys(obj || {}).sort();

console.log('=== 成員可見範圍（後端 fail-closed）測試 ===\n');

// 1. allow_member_view_others 未設 → 甲只見自己
{
  const gas = seed();
  const r = loadJia(gas);
  assert.strictEqual(r.success, true, JSON.stringify(r).slice(0, 200));
  assert.deepStrictEqual(ids(r.members), [JIA], 'members=1 只有自己');
  assert.deepStrictEqual(keys(r.progress), [JIA], 'progress 只有自己');
  assert.deepStrictEqual(keys(r.flatProgress), [JIA], 'flatProgress 只有自己');
  assert.deepStrictEqual(keys(r.otherBadges), [], '唔回別人獎章');
  assert.deepStrictEqual(r.pendingRequests, [], '唔回別人待批');
  ok('1. allow 未設（預設 private）→ 甲只見自己（members=1、progress 只有自己）');
}

// 2. allow=false, scope=troop → 仍然只有自己（allow 係總開關）
{
  const gas = seed();
  cfg(gas, 'false', 'troop');
  const r = loadJia(gas);
  assert.deepStrictEqual(ids(r.members), [JIA]);
  assert.deepStrictEqual(keys(r.progress), [JIA], 'allow 係總開關，false 就算 scope=troop 都只見自己');
  ok('2. allow=false, scope=troop → 仍然只有自己');
}

// 3. allow=true, scope=private → 只有自己
{
  const gas = seed();
  cfg(gas, 'true', 'private');
  const r = loadJia(gas);
  assert.deepStrictEqual(ids(r.members), [JIA]);
  assert.deepStrictEqual(keys(r.progress), [JIA]);
  ok('3. allow=true, scope=private → 只有自己');
}

// 4. allow=true, scope=team → 自己＋乙（AA），不含丙
{
  const gas = seed();
  cfg(gas, 'true', 'team');
  const r = loadJia(gas);
  assert.deepStrictEqual(ids(r.members), [JIA, YI], '自己＋同小隊乙');
  assert.deepStrictEqual(keys(r.progress), [JIA, YI], '進度亦只到同小隊');
  assert.ok(keys(r.progress).indexOf(BING) < 0, '丙（BB 小隊）唔可以出現');
  assert.deepStrictEqual(keys(r.otherBadges), [YI], '同小隊乙嘅獎章可見');
  assert.deepStrictEqual(r.pendingRequests, [], '丙嘅待批唔可見');
  ok('4. allow=true, scope=team → 自己＋乙（AA），不含丙');
}

// 5. allow=true, scope=team_leaders 且甲 squad_role=member → 只有自己
{
  const gas = seed();
  cfg(gas, 'true', 'team_leaders');
  setSquadRole(gas, JIA, 'member');
  const r = loadJia(gas);
  assert.deepStrictEqual(ids(r.members), [JIA]);
  assert.deepStrictEqual(keys(r.progress), [JIA], '非小隊職務只見自己（fail-closed）');
  ok('5. allow=true, scope=team_leaders 且甲 squad_role=member → 只有自己');
}

// 6. allow=true, scope=team_leaders 且甲 squad_role=隊長 → 自己＋乙
{
  const gas = seed();
  cfg(gas, 'true', 'team_leaders');
  setSquadRole(gas, JIA, '隊長');
  const r = loadJia(gas);
  assert.deepStrictEqual(ids(r.members), [JIA, YI]);
  assert.deepStrictEqual(keys(r.progress), [JIA, YI]);
  assert.ok(keys(r.progress).indexOf(BING) < 0, '丙唔可以出現');
  ok('6. allow=true, scope=team_leaders 且甲 squad_role=隊長 → 自己＋乙');
}

// 7. allow=true, scope=troop → 三人全部（旅長開放，行為與從前一致）
{
  const gas = seed();
  cfg(gas, 'true', 'troop');
  const r = loadJia(gas);
  for (const id of [JIA, YI, BING]) {
    assert.ok(ids(r.members).indexOf(id) >= 0, 'members 缺 ' + id);
    assert.ok(keys(r.progress).indexOf(id) >= 0, 'progress 缺 ' + id);
  }
  ok('7. allow=true, scope=troop → 三人全部（與修補前一致）');
}

// 8. 領袖（branch_leader、can_tick=true）→ 無論設定都見到全部
{
  const gas = seed();
  cfg(gas, 'false', 'private');
  const r = gas.get({ action: 'load', apikey: KEY, token: 'tok-leader' });
  assert.strictEqual(r.success, true, JSON.stringify(r).slice(0, 200));
  for (const id of [JIA, YI, BING]) {
    assert.ok(keys(r.progress).indexOf(id) >= 0, '領袖進度缺 ' + id);
    assert.ok(ids(r.members).indexOf(id) >= 0, '領袖 members 缺 ' + id);
  }
  assert.strictEqual(r.me.role, 'branch_leader');
  ok('8. 領袖（branch_leader、can_tick=true）→ 無論設定都見到全部');
}

// 9. 匿名（只有代理注入 apikey、無 token）→ success:false（維持 2026-12-05 修正）
{
  const gas = seed();
  const r = gas.get({ action: 'load', apikey: KEY });
  assert.strictEqual(r.success, false, JSON.stringify(r).slice(0, 200));
  assert.strictEqual(r.members, undefined, '唔回 members');
  assert.strictEqual(r.progress, undefined, '唔回 progress');
  ok('9. 匿名（只有 apikey）→ success:false（2026-12-05 修正維持）');
}

// 10. 反向驗證：clamp 失效（policy 強制 'troop'）→ 測試 1／4 嘅斷言必然被違反
//     證明測試真係鎖住行為，唔係「點都過」。
{
  const gas = seed();
  gas.sandbox.memberVisibilityPolicy_ = function () { return 'troop'; };
  const r = loadJia(gas);
  assert.ok(Object.keys(r.progress || {}).length > 1, 'clamp 失效時甲會見到全團進度（測試 1／4 必 fail）');
  assert.ok((r.members || []).length > 1, 'clamp 失效時甲會見到全團名單（測試 1／4 必 fail）');
  ok('10. 反向驗證：clamp 失效 → 測試 1／4 必 fail（證明測試鎖住行為）');
}

// 11.（缺口）getMembers 同 load 共用可見範圍：唔可以「load 過咗、getMembers 照漏全團＋電郵」
{
  const gas = seed();
  cfg(gas, 'false', 'private');
  const r = gas.post({ action: 'getMembers', apikey: KEY, token: 'tok-a' });
  assert.strictEqual(r.success, true, JSON.stringify(r));
  assert.deepStrictEqual(ids(r.members), [JIA], 'getMembers 預設只回自己');
  cfg(gas, 'true', 'team');
  const r2 = gas.post({ action: 'getMembers', apikey: KEY, token: 'tok-a' });
  assert.deepStrictEqual(ids(r2.members), [JIA, YI], 'scope=team 只回同小隊');
  const leader = gas.post({ action: 'getMembers', apikey: KEY, token: 'tok-leader' });
  assert.ok((leader.members || []).length >= 4, '領袖照舊全份');
  ok('11. getMembers 與 load 同一可見範圍（成員唔回全團電郵）');
}

// 12.（缺口）家長 getMembers 只回自己子女
{
  const gas = seed();
  const crypto = require('crypto');
  const exp = Math.floor(Date.now() / 1000) + 600;
  const childId = 'PROG_VIS';
  const sub = 'parent@example.test';
  const scope = JSON.stringify({ role: 'parent', children_ids: [YI] });
  const sig = crypto.createHmac('sha256', KEY).update(`${childId}|${sub}|${scope}|${exp}`).digest('hex');
  const r = gas.post({ action: 'getMembers', apikey: KEY, childId, sub, scope, exp, sig });
  assert.strictEqual(r.success, true, JSON.stringify(r).slice(0, 200));
  assert.deepStrictEqual(ids(r.members), [YI], '家長只回自己子女');
  ok('12. 家長 getMembers 只回自己子女');
}

console.log('\n=== 成員可見範圍測試全部通過（共 ' + passed + ' 項） ===');
