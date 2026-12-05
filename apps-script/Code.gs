// ScoutBadge Apps Script 後端
// 旅系統（旅 > 團 > 進度）：上游登記下游 URL 及 SHEET KEY，經 sig 讀寫下游；
//   下游 ALLOW_LOCAL_LOGIN 閂口後只收 sig；選單「🔗 旅系統」提供匯出 JSON（含 hash）／
//   匯入 JSON（upsertUser）／登記下游／測連線／為下游開戶／兩個直接入口掣。
// 中央登入（A）：Vercel 驗 SUPER_KEY → 封一張短效票 → GAS 回打固定端點 SUPER_VERIFY_URL 驗票 → 先發 token；
//   舊版單向 superLogin（只憑本團 API_KEY）已停用，回打失敗一律 fail closed。
// 初始化：只有全新後端或缺少工作表才執行 initializeSheets()；升級既有部署不要重跑。
// 版號只記錄在 operations/TROOP_LINK_UPGRADE.md，程式內不留版號註解。

const ADMIN_SCOUT_ID = '1111111111';
const ADMIN_NAME = '管理員';
const ADMIN_EMAIL = 'admin@example.com';
const ADMIN_PASS = 'changeme';
const DEFAULT_PASS = '1234';
const SUPER_ADMIN_ID = 'sheep';
const SUPER_ADMIN_NAME = '系統管理員';
const SUPER_ADMIN_EMAIL = SUPER_ADMIN_ID + '@scoutbadge.local';
const SUPER_ADMIN_TOKEN_MARK = '__sys__';
const SUPER_TOKEN_PREFIX = 'sbs-super-v1-';
const SUPER_VERIFY_URL = 'https://scoutbadge.vercel.app/api/verify-super-ticket';

// ===== GS 版本與初始化核對（最新版本公告用；index.html 的 GS_LATEST 須同步改）=====
// 發佈新版 Code.gs 時更新 GS_VERSION／GS_RELEASE_DATE；本版若要求執行一次 initializeSheets()，GS_INIT_REQUIRED=true。
// INITIALIZED_GS_VERSION（Script Property）只在 initializeSheets() 成功走完最後一步才寫入，
// 表示「此 GS 版本的初始化已完成」。initializeSheets() 只做增補（缺表／缺欄位標題／缺預設管理員），
// 不刪除、不改寫任何既有用戶、進度、紀錄或金鑰資料（見 docs/LEADER_GUIDE.md「資料保全規則」）。
const GS_VERSION = '6.7.1';
const GS_RELEASE_DATE = '2026-12-06';
const GS_INIT_REQUIRED = false;
const GS_INIT_PROP = 'INITIALIZED_GS_VERSION';
function gsVersionInfo_(){
  let initialized='';
  try{ initialized=String(PropertiesService.getScriptProperties().getProperty(GS_INIT_PROP)||''); }catch(e){}
  const ss=getSheet();
  const missingSheets=!ss.getSheetByName('Users') || !ss.getSheetByName('Tokens');
  return {gsVersion:GS_VERSION, gsReleaseDate:GS_RELEASE_DATE, initRequired:GS_INIT_REQUIRED || missingSheets, initializedGsVersion:initialized};
}
// 表頭只在「該格完全空白」時才寫入，絕不覆蓋既有欄名
function setHeaderIfEmpty_(sheet, col, label){
  if(!sheet) return;
  if(!String(sheet.getRange(1,col).getValue()||'').trim()) sheet.getRange(1,col).setValue(label);
}
// ===== SCOUT ID 欄位名相容（2026-11-05 改名：YMIS → SCOUT ID）=====
// 童軍總會的 YMIS 是會員資料系統；那 10 位數字是童軍成員編號 SCOUT ID。系統自此一律叫 SCOUT ID，
// 並跟 ROVERBOOK／ROVERBADGE 用同一個欄位名 scoutId（JSON／API）。
// 但既有旅團的 Sheet 表頭仍然係 ymis／YMIS，舊上游亦仍然會送 ymis，所以：
//   · 讀表頭：scout_id、scoutId、SCOUT ID、ymis、YMIS 一律當同一個欄位（唔要求用戶改表頭）
//   · 讀輸入：scoutId 優先，冇就讀 ymis（targetScoutId／target_ymis 同理）
//   · 寫輸出：回應同時附 ymis 鏡像，未改名嘅舊系統照樣讀得懂（同 ROVERBOOK 做法一致）
function isScoutIdHeader_(name){
  const n=String(name===undefined||name===null?'':name).trim().toLowerCase().replace(/[\s_]/g,'');
  return n==='scoutid' || n==='ymis';
}
function scoutIdColumnIndex_(headers){
  const list=headers||[];
  for(let i=0;i<list.length;i++){ if(isScoutIdHeader_(list[i])) return i; }
  return -1;
}
// 一般表頭查找：scoutId 走相容解析，其餘照舊。
function headerIndexOf_(headers,name){
  return name==='scoutId' ? scoutIdColumnIndex_(headers) : (headers||[]).indexOf(name);
}
// 舊欄位鏡像：未改名嘅外部系統（舊上游／舊 BADGE／部署期間仍開住的舊頁面）仍然讀 user.ymis。
function withLegacyScoutId_(u){
  if(!u || typeof u!=='object') return u;
  if(u.scoutId===undefined || u.ymis!==undefined) return u;
  const out=Object.assign({},u);
  out.ymis=u.scoutId;
  return out;
}
function withLegacyScoutIdList_(list){ return (list||[]).map(withLegacyScoutId_); }
// 輸入相容：新欄位 scoutId 優先，冇就讀舊 ymis（body、params、user／users／members 物件都適用）。
function aliasLegacyScoutId_(o){
  if(!o || typeof o!=='object') return o;
  // scoutId 優先；其次舊 ymis；亦接受外部系統慣用嘅 scout_id（snake_case）
  if(o.scoutId===undefined && o.ymis!==undefined) o.scoutId=o.ymis;
  if(o.scoutId===undefined && o.scout_id!==undefined) o.scoutId=o.scout_id;
  if(o.targetScoutId===undefined && o.target_ymis!==undefined) o.targetScoutId=o.target_ymis;
  if(o.targetScoutId===undefined && o.target_scoutId!==undefined) o.targetScoutId=o.target_scoutId;
  // 匯入檔／上游可能用舊 user.ymis 或 scout_id
  if(o.scoutId===undefined && o.YMIS!==undefined) o.scoutId=o.YMIS;
  if(o.user && typeof o.user==='object') aliasLegacyScoutId_(o.user);
  if(Array.isArray(o.users)) o.users.forEach(aliasLegacyScoutId_);
  if(Array.isArray(o.members)) o.members.forEach(aliasLegacyScoutId_);
  return o;
}
// 密碼雜湊仍等於預設密碼（changeme）＝ 必須首次登入強制改密（讀取時判斷，不寫入資料；支援舊 SHA-256 與 PBKDF2）
// 2026-11-04（GS 6.4.0）：唔再為此額外跑一次 PBKDF2。原因見 PBKDF2_ITERATIONS 註解——
// 呢個附帶核對等於每個成功登入多做一次完整 KDF（舊版 120,000 次＝多 10–20 秒），
// 而 handleLogin 已經用同一個密碼成功驗證過 stored hash，所以「輸入密碼 === ADMIN_PASS」
// 同「stored hash === ADMIN_PASS 嘅 hash」等價；handleLogin 直接比較輸入密碼就夠。
// 舊 64-hex 雜湊仍然可以零成本比對（單次 SHA-256）。
function isDefaultPasswordHash_(hash){
  const h=String(hash||'').trim();
  if(!h) return false;
  if(isLegacyPasswordHash_(h)) return safeEqualText(sha256Hex(ADMIN_PASS), h.toLowerCase());
  return false;
}
// 舊版殘留保留帳號列（角色 super_admin 或 SCOUT ID 等於保留識別字）：保留不刪（資料保全），但不可作為登入身分
function isLegacySuperRow_(row){
  const y=String((row&&row[0])||'').trim().toLowerCase();
  const role=String((row&&row[3])||'').trim().toLowerCase();
  return role==='super_admin' || (!!SUPER_ADMIN_ID && y===String(SUPER_ADMIN_ID).toLowerCase());
}
const FORCE_CHANGE_COL = 16;
// 預設管理員 seed：每次 initializeSheets 都檢查；只有完全搵唔到（同 SCOUT ID 或同 Email）先補回（新增列，不覆蓋既有帳號）。
// 注意：本函式不再逐列改寫既有帳號的 force_change_password。「密碼仍為預設值就強制改密」改在
// handleLogin() 讀取時判斷（見 isDefaultPasswordHash_），既不改寫用戶資料，也保留強制改密效果。
function ensureAdminSeed(uSheet){
  if(!uSheet) return;
  const data=uSheet.getDataRange().getValues();
  const targetY=normalizeScoutId(ADMIN_SCOUT_ID);
  const targetE=normalizeEmail(ADMIN_EMAIL);
  let found=false;
  for(let i=1;i<data.length;i++){
    if(normalizeScoutId(data[i][0])===targetY || (data[i][2] && normalizeEmail(data[i][2])===targetE)){
      found=true; break;
    }
  }
  if(!found){
    uSheet.appendRow([ADMIN_SCOUT_ID,ADMIN_NAME,ADMIN_EMAIL,'admin',hashPassword(ADMIN_PASS),'b4',true,'system',now(),now(),'','active','*','','',true]);
  }
}

function isSuperAdminId(id){
  return String(id||'').trim().toLowerCase()===SUPER_ADMIN_ID;
}
function isSuperAdminReserved(scoutId){
  return isSuperAdminId(scoutId);
}
function sheetActor(scoutId){
  const v = String(scoutId || '').trim();
  if(!v) return '';
  return (isSuperAdminId(v) || isSuperAdminReserved(v) || v === String(SUPER_ADMIN_NAME).trim() || v === String(SUPER_ADMIN_EMAIL).trim()) ? 'system' : v;
}

function normalizeScoutId(v){
  if(v===null || v===undefined || v==='') return '';
  if(typeof v==='number' && isFinite(v)) return String(Math.round(v));
  let s=String(v).trim();
  if(/^\d+\.0+$/.test(s)) s=s.replace(/\.0+$/,'');
  if(/e/i.test(s) && isFinite(Number(s))) s=String(Math.round(Number(s)));
  return /^l\d+$/i.test(s) ? s.toUpperCase() : s;
}
function normalizeEmail(v){
  return String(v||'').trim().toLowerCase();
}
function isActiveStatus(v){
  const s=String(v==null?'':v).trim().toLowerCase();
  return s==='' || s==='active' || s==='true';
}
function findUsersAccountByScoutId(scoutId){
  scoutId=normalizeScoutId(scoutId);
  if(!scoutId) return null;
  const sheet=getSheet().getSheetByName('Users'); if(!sheet) return null;
  const data=sheet.getDataRange().getValues();
  for(let i=1;i<data.length;i++){
    if(normalizeScoutId(data[i][0])===scoutId){
      return {source:'Users', row:i+1, scoutId:normalizeScoutId(data[i][0]), name:data[i][1]?String(data[i][1]):'', email:data[i][2]?String(data[i][2]):'', role:data[i][3]?String(data[i][3]):'member', status:data[i][11]?String(data[i][11]):'', squad:data[i][13]?String(data[i][13]):'', squad_role:data[i][14]?String(data[i][14]):'member'};
    }
  }
  return null;
}
function findUsersAccountByEmail(email){
  email=normalizeEmail(email);
  if(!email) return null;
  const sheet=getSheet().getSheetByName('Users'); if(!sheet) return null;
  const data=sheet.getDataRange().getValues();
  for(let i=1;i<data.length;i++){
    if(normalizeEmail(data[i][2])===email){
      return {source:'Users', row:i+1, scoutId:normalizeScoutId(data[i][0]), name:data[i][1]?String(data[i][1]):'', email:String(data[i][2]||''), role:data[i][3]?String(data[i][3]):'member', status:data[i][11]?String(data[i][11]):''};
    }
  }
  return null;
}
function findRosterAccountByScoutId(scoutId){
  scoutId=normalizeScoutId(scoutId);
  if(!scoutId) return null;
  const sheet=getSheet().getSheetByName('成員名單'); if(!sheet) return null;
  const data=sheet.getDataRange().getValues();
  for(let i=1;i<data.length;i++){
    if(normalizeScoutId(data[i][0])===scoutId){
      return {source:'成員名單', row:i+1, scoutId:scoutId, name:data[i][1]?String(data[i][1]):'', email:data[i][4]?String(data[i][4]):'', role:'member', squad:data[i][5]?String(data[i][5]):''};
    }
  }
  return null;
}
function findRosterAccountByEmail(email){
  email=normalizeEmail(email);
  if(!email) return null;
  const sheet=getSheet().getSheetByName('成員名單'); if(!sheet) return null;
  const data=sheet.getDataRange().getValues();
  for(let i=1;i<data.length;i++){
    if(normalizeEmail(data[i][4])===email){
      return {source:'成員名單', row:i+1, scoutId:normalizeScoutId(data[i][0]), name:data[i][1]?String(data[i][1]):'', email:String(data[i][4]||''), role:'member'};
    }
  }
  return null;
}
// 開新帳號前檢查：Users（含停用）＋成員名單＋待審批申請 的 SCOUT ID／Email 均不可重覆
function uniquenessError(scoutId, email, opts){
  opts=opts||{};
  const exclude=normalizeScoutId(opts.excludeScoutId||'');
  if(isSuperAdminReserved(scoutId,email)) return '此帳號已被保留，請使用其他帳號';
  const ny=normalizeScoutId(scoutId);
  const ne=normalizeEmail(email);
  if(ny){
    const u=findUsersAccountByScoutId(ny);
    if(u && normalizeScoutId(u.scoutId)!==exclude) return 'SCOUT ID 已註冊，不能重覆開戶';
    if(opts.checkRoster!==false){
      const r=findRosterAccountByScoutId(ny);
      if(r && normalizeScoutId(r.scoutId)!==exclude) return 'SCOUT ID 已在成員名單，不能重覆開戶';
    }
  }
  if(ne){
    const u=findUsersAccountByEmail(ne);
    if(u && normalizeScoutId(u.scoutId)!==exclude) return 'Email 已註冊，不能重覆開戶';
    const r=findRosterAccountByEmail(ne);
    // 同一人（相同 SCOUT ID）在成員名單有此電郵可接受；其他人則不可重覆
    if(r && normalizeScoutId(r.scoutId)!==exclude && normalizeScoutId(r.scoutId)!==ny) return 'Email 已在成員名單，不能重覆開戶';
  }
  if(opts.checkPending!==false){
    const aSheet=getSheet().getSheetByName('Applications');
    if(aSheet){
      const data=aSheet.getDataRange().getValues();
      for(let i=1;i<data.length;i++){
        if(String(data[i][6])!=='pending') continue;
        if(opts.excludeAppId && String(data[i][0])===String(opts.excludeAppId)) continue;
        if(ny && normalizeScoutId(data[i][1])===ny) return '此 SCOUT ID 已有待審批申請';
        if(ne && normalizeEmail(data[i][3])===ne) return '此 Email 已有待審批申請';
      }
    }
  }
  return '';
}
function ensureUsersHeaders(uSheet){
  let headers=uSheet.getRange(1,1,1,Math.max(uSheet.getLastColumn(),1)).getValues()[0].map(function(h){return String(h).trim();});
  ['allowed_badges','squad','squad_role','force_change_password'].forEach(function(h){
    if(headers.indexOf(h)<0){ uSheet.getRange(1,headers.length+1).setValue(h); headers.push(h); }
  });
  return headers;
}
function appendUserRow(fields){
  const uSheet=getSheet().getSheetByName('Users');
  if(!uSheet) return false;
  const headers=ensureUsersHeaders(uSheet);
  const row=new Array(headers.length).fill('');
  function set(n,v){ const c=headerIndexOf_(headers,n); if(c>=0) row[c]=v; }
  const keys=Object.keys(fields||{});
  for(let i=0;i<keys.length;i++) set(keys[i], fields[keys[i]]);
  uSheet.appendRow(row);
  return true;
}
function ensureRosterRow(scoutId,name,email,squad){
  scoutId=normalizeScoutId(scoutId);
  if(!scoutId) return;
  let mSheet=getSheet().getSheetByName('成員名單');
  if(!mSheet){ mSheet=getSheet().insertSheet('成員名單'); mSheet.appendRow(['SCOUT ID','姓名','加入日期','支部','聯絡','小隊']); }
  if(findRosterAccountByScoutId(scoutId)) return;
  mSheet.appendRow([scoutId, name||'', new Date(), '', email||'', squad||'']);
}
function syncRosterRow(scoutId, fields){
  const mSheet=getSheet().getSheetByName('成員名單'); if(!mSheet) return;
  const ny=normalizeScoutId(scoutId);
  const data=mSheet.getDataRange().getValues();
  for(let i=1;i<data.length;i++){
    if(normalizeScoutId(data[i][0])!==ny) continue;
    if(fields.name!==undefined) mSheet.getRange(i+1,2).setValue(fields.name);
    if(fields.email!==undefined && mSheet.getLastColumn()>=5) mSheet.getRange(i+1,5).setValue(fields.email);
    if(fields.squad!==undefined && mSheet.getLastColumn()>=6) mSheet.getRange(i+1,6).setValue(fields.squad);
    return;
  }
}
const MIN_PASSWORD_LEN = 4;
const MAX_PASSWORD_LEN = 128;
const DEFAULT_TEMP_PASSWORD = '1234';

function getSheet() { return SpreadsheetApp.getActiveSpreadsheet(); }
function getApiKey() {
  const props = PropertiesService.getScriptProperties();
  let apiKey = props.getProperty('API_KEY');
  if (!apiKey) {
    apiKey = 'sc_' + Utilities.getUuid().replace(/-/g, '').substring(0, 24);
    props.setProperty('API_KEY', apiKey);
  }
  return apiKey;
}
// ===== 接入資料顯示：只提供 API Key =====
// Google 自動回報的網址（ScriptApp.getService().getUrl()）不一定等於 Google「部署 → 管理部署」
// 視窗選定的入口，亦可能是 /dev 編輯器網址。寧願不顯示 URL，也不把自動取得／推算／舊快取
// （WEBAPP_URL）當作部署網址；本專案不新增人手貼網址到 GS 的設定步驟。
// 真正的部署網址來源：用戶完成 Google 部署後，由「部署 → 管理部署」視窗自行取得，
// 再自己填回原有 ADMIN FORM（旅團編號、名稱、部署 URL、API Key）。
const DEPLOYMENT_URL_NOTICE = '部署網址由 Google「部署 → 管理部署」視窗提供；本功能不顯示自動取得或推算的網址。';
const REGISTRATION_FORM_NOTICE = '請在 ADMIN FORM 填寫旅團編號、名稱、部署 URL 及 API Key；旅團編號毋須在 Sheet／Apps Script 預先設定。';

// 未完成（或未更新到本版本）的初始化時，任何 API Key 都未可用；要講在最前，
// 唔好令用戶以為「抄咗 Key 就搞完」。單一更新入口就係 initializeSheets()。
function initStatusWarningLines_(){
  const info = gsVersionInfo_();
  if (info.initRequired && info.initializedGsVersion !== info.gsVersion) {
    return [
      '⚠️ 尚未完成初始化／更新（此 API Key 暫時未可用）',
      '請先執行選單「🔗 旅系統 → 🔧 初始化／更新」一次（等同 initializeSheets()）；',
      '只會補建缺少的工作表及預設管理員，不會刪改任何既有資料。',
      ''
    ];
  }
  return [];
}
/** 只回傳現有 API Key（不依賴旅團編號、不讀任何 URL）。保留舊函式名稱供既有選單／腳本使用。 */
function vercelEnvLines() {
  return ['API Key = ' + getApiKey()];
}

/** 顯示「交 APP ADMIN」的接入資料：只有 API Key。 */
function showVercelEnv() {
  const lines = vercelEnvLines();
  const msg = initStatusWarningLines_().join('\n') + '旅團 API Key（交 APP ADMIN）：\n\n' + lines.join('\n') +
    '\n\n' + DEPLOYMENT_URL_NOTICE + '\n\n' + REGISTRATION_FORM_NOTICE +
    '\n\nVercel 功能變數全部由 APP ADMIN 設定，旅團毋須設定任何功能變數。';
  try {
    const ui = SpreadsheetApp.getUi();
    if (ui) ui.alert('旅團 API Key（交 APP ADMIN）', msg, ui.ButtonSet.OK);
  } catch (e) { /* 無 UI（編輯器執行／測試）時只寫 Logger */ }
  try { Logger.log(msg); } catch (e) {}
  return lines;
}

/** 顯示旅團 API Key（保留原有回傳契約：呼叫者仍然拿到純 API Key 字串）。 */
function showApiKey() {
  const apiKey = getApiKey();
  showVercelEnv();
  return apiKey;
}

// 相容尚未重新載入的舊 Sheet 選單：舊版「驗證 BACKEND」不再自動猜 URL、發請求或顯示「已核實」。
function verifyBackendUrl() {
  return { success: false, code: 'AUTO_BACKEND_URL_DISABLED', error: DEPLOYMENT_URL_NOTICE };
}
function menuVerifyBackendUrl() {
  return linkAlert('部署網址說明', DEPLOYMENT_URL_NOTICE);
}

const LOG_SHEET_NAME = '活動履歷';
const LOG_HEADERS = ['record_id','type','scout_id','name','date','title','role','hours','cert_no','detail','recorder','recorded_at','updated_at'];
const LOG_TYPES = ['service','activity','training'];
const LOG_REQ_SHEET_NAME = '待批履歷';
const LOG_REQ_HEADERS = ['request_id','kind','target_record_id','type','scout_id','name','date','title','role','hours','cert_no','detail','status','created_at','reviewed_by','reviewed_at','review_note'];
const PWD_RESET_SHEET = '密碼重設';
const PWD_RESET_HEADERS = ['reset_id','scout_id','email','code_hash','created_ms','expires_ms','attempts','status','used_at'];

const REQUIRED_SHEETS = [
  {name:'進度追蹤', headers:['SCOUT ID','項目 ID','完成日期','更新時間','確認者','備註']},
  {name:'成員名單', headers:['SCOUT ID','姓名','加入日期','支部','聯絡','小隊']},
  {name:'Users', headers:['scout_id','name','email','role','password_hash','branch','can_tick','auth_by','auth_date','created_at','last_login','status','allowed_badges','squad','squad_role','force_change_password']},
  {name:'Applications', headers:['app_id','scout_id','name','email','role','branch','status','applied_at','reviewed_by','reviewed_at','note']},
  {name:'Tokens', headers:['token','scout_id','created_at','expires_at']},
  {name:'SystemConfig', headers:['key','value','updated_at','updated_by']},
  {name:'待批完成', headers:['request_id','scout_id','name','item_id','item_name','requested_date','evidence','status','created_at','reviewed_by','reviewed_at','review_note','confirmed_date']},
  {name:'其他獎章', headers:['SCOUT ID','獎章 ID','獎章名稱','完成日期','證書編號','備註','更新時間']},
  {name:'服務紀錄', headers:['record_id','SCOUT ID','姓名','活動名稱','日期','時數','機構／地點','內容','核實領袖','狀態','備註']},
  {name:'操作紀錄', headers:['時間','操作者','操作','對象','詳情']},
  {name:'活動履歷', headers: LOG_HEADERS},
  {name:'待批履歷', headers: LOG_REQ_HEADERS},
  {name: PWD_RESET_SHEET, headers: PWD_RESET_HEADERS}
];

function diagnoseSheets() {
  const ss = getSheet();
  if(!ss) return {success:false, error:'找不到試算表，請在 Google Sheet 內開啟 Apps Script 再執行'};
  const sheets = ss.getSheets();
  const existing = sheets.map(s=>s.getName());
  const missing = [];
  const present = [];
  const counts = {};
  sheets.forEach(s=>{
    try{
      counts[s.getName()] = {rows: s.getLastRow(), cols: s.getLastColumn()};
    }catch(e){
      counts[s.getName()] = {error: e.toString()};
    }
  });
  REQUIRED_SHEETS.forEach(req=>{
    if(existing.indexOf(req.name)>=0) present.push(req.name);
    else missing.push(req.name);
  });
  let usersCount = 0;
  let membersCount = 0;
  try{
    const u = ss.getSheetByName('Users');
    if(u) usersCount = Math.max(0, u.getLastRow()-1);
  }catch(e){}
  try{
    const m = ss.getSheetByName('成員名單');
    if(m) membersCount = Math.max(0, m.getLastRow()-1);
  }catch(e){}
  return {
    success: true,
    spreadsheetName: ss.getName(),
    spreadsheetId: ss.getId(),
    spreadsheetUrl: ss.getUrl(),
    existing,
    missing,
    present,
    counts,
    usersCount,
    membersCount,
    allOk: missing.length===0,
    isEmpty: usersCount<=1 && membersCount<=1,
    message: missing.length===0 ? ( (usersCount<=1 ? '⚠️ 工作表齊全但 Users 只有 '+usersCount+' 人，可能是空表/被重置，請檢查是否連錯試算表' : '✅ 所有必要工作表齊全，82 系統正常') ) : '⚠️ 缺少工作表：' + missing.join('、') + '，請執行 initializeSheets() 修復'
  };
}

function getSpreadsheetInfo(){
  const ss = getSheet();
  if(!ss) return {error:'No spreadsheet'};
  return {
    name: ss.getName(),
    id: ss.getId(),
    url: ss.getUrl(),
    sheets: ss.getSheets().map(s=>({name:s.getName(), rows:s.getLastRow()}))
  };
}

function repairSheets() {
  const diag = diagnoseSheets();
  if(diag.allOk) return jsonResponse({success:true, message:'所有工作表已齊全，無需修復', diagnose:diag});
  const result = initializeSheets();
  const after = diagnoseSheets();
  return jsonResponse({success:true, before:diag, after:after, apiKey: result.apiKey, repaired: true});
}

// ===== 密碼雜湊：PBKDF2-HMAC-SHA256（10,000 次迭代 + 每用戶 16-byte 隨機 salt）=====
// 新格式寫入 Users.password_hash 同一欄：pbkdf2$<iter>$<saltHex>$<dkHex>
// 舊格式（64 位單次 SHA-256 hex）及舊 pbkdf2$120000$ 仍可驗證，並於登入成功時自動改寫為本版格式。
//
// 2026-11-04（GS 6.4.0）120,000 → 10,000：Apps Script 每次 Utilities.computeHmacSha256Signature()
// 都要過一次 JS↔Java 邊界（實測約 0.1–0.3 ms／次，唔係瀏覽器或 Node 嘅幾微秒），
// 120,000 次等於 20–40 秒。Vercel proxy 對上游只等 25 秒，所以 GS 6.2.0／6.3.0 期間
// 所有「密碼登入」都回「後端服務連線逾時」（中央 sheep 登入免密碼核對，所以照樣入得）。
// 10,000 次只需 1–3 秒，仍然係「每用戶隨機鹽＋慢雜湊」；線上猜密碼另有 5 次錯密鎖 15 分鐘
// 同反枚舉 dummy KDF。驗證時一律用雜湊字串自帶嘅迭代次數，所以舊雜湊唔會失效；
// 舊 pbkdf2$120000$ 帳號登入成功後會自動改寫為本版格式（見 passwordHashNeedsRehash_）。
const PBKDF2_ITERATIONS = 10000;
const PBKDF2_MIN_ITERATIONS = 1000;   // 驗證時接受嘅下限（本版 10,000）
const PBKDF2_MAX_ITERATIONS = 2000000; // 驗證時接受嘅上限（防被改大雜湊拖死後端）
function sha256Hex(text){
  const raw = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, String(text===undefined||text===null?'':text), Utilities.Charset.UTF_8);
  let out='';
  for(let i=0;i<raw.length;i++) out+=('0'+(raw[i]&0xFF).toString(16)).slice(-2);
  return out;
}
function utf8SignedBytes_(str){
  let s;
  try{ s=encodeURIComponent(String(str===undefined||str===null?'':str)); }
  catch(e){ s=encodeURIComponent(String(str||'').replace(/[\uD800-\uDFFF]/g,'\uFFFD')); }
  const out=[];
  for(let i=0;i<s.length;i++){
    let b=s.charCodeAt(i);
    if(b===37){ b=parseInt(s.substr(i+1,2),16); i+=2; }
    out.push(b>=128?b-256:b);
  }
  return out;
}
function hexToSignedBytes_(hex){
  const out=[];
  hex=String(hex||'').replace(/[^0-9a-f]/gi,'');
  for(let i=0;i+1<hex.length;i+=2){
    const b=parseInt(hex.substr(i,2),16);
    out.push(b>=128?b-256:b);
  }
  return out;
}
function pbkdf2HmacSha256_(password, saltBytes, iterations){
  const pwBytes=utf8SignedBytes_(password);
  let u=Utilities.computeHmacSha256Signature(saltBytes.concat([0,0,0,1]), pwBytes);
  const t=u.slice();
  for(let i=1;i<iterations;i++){
    u=Utilities.computeHmacSha256Signature(u, pwBytes);
    for(let j=0;j<t.length;j++) t[j]^=u[j];
  }
  return t;
}
function randomSaltHex16_(){
  const raw=(String(Utilities.getUuid()||'')+String(Utilities.getUuid()||'')).replace(/-/g,'').toLowerCase().slice(0,32);
  if(/^[0-9a-f]{32}$/.test(raw)) return raw;
  return sha256Hex(raw+':'+Date.now()+':'+Math.random()).slice(0,32);
}
function hashPasswordV2(p){
  const saltHex=randomSaltHex16_();
  const dk=pbkdf2HmacSha256_(String(p===undefined||p===null?'':p), hexToSignedBytes_(saltHex), PBKDF2_ITERATIONS);
  return 'pbkdf2$'+PBKDF2_ITERATIONS+'$'+saltHex+'$'+toHex(dk);
}
function hashPassword(p){ return hashPasswordV2(p); }
function isLegacyPasswordHash_(h){ return /^[0-9a-f]{64}$/i.test(String(h||'')); }
function isV2PasswordHash_(h){ return /^pbkdf2\$\d{4,7}\$[0-9a-f]{16,128}\$[0-9a-f]{64}$/i.test(String(h||'')); }
function isValidPasswordHashFormat_(h){ return isLegacyPasswordHash_(h) || isV2PasswordHash_(h); }
// 雜湊字串自帶迭代次數：舊 pbkdf2$120000$ 照樣用 120,000 次驗證（唔會失效），
// 只有「唔係本版格式／次數唔同」先需要登入成功後改寫一次。
function storedHashIterations_(stored){
  const parts=String(stored||'').trim().split('$');
  if(parts.length!==4 || parts[0]!=='pbkdf2') return 0;
  return parseInt(parts[1],10)||0;
}
function passwordHashNeedsRehash_(stored){
  const h=String(stored||'').trim();
  if(isLegacyPasswordHash_(h)) return true;
  if(!isV2PasswordHash_(h)) return false;
  return storedHashIterations_(h)!==PBKDF2_ITERATIONS;
}
function verifyPassword(p, stored){
  stored=String(stored||'').trim();
  if(!stored) return false;
  if(stored.indexOf('pbkdf2$')===0){
    const parts=stored.split('$');
    if(parts.length!==4) return false;
    const iter=parseInt(parts[1],10)||0;
    // 只接受合理範圍：太細＝假雜湊；太大＝可以拖死一次執行（DoS）。
    if(iter<PBKDF2_MIN_ITERATIONS || iter>PBKDF2_MAX_ITERATIONS) return false;
    const salt=hexToSignedBytes_(parts[2]);
    if(salt.length<8 || !/^[0-9a-f]{64}$/i.test(parts[3])) return false;
    const dk=pbkdf2HmacSha256_(String(p===undefined||p===null?'':p), salt, iter);
    return safeEqualText(toHex(dk), parts[3].toLowerCase());
  }
  if(isLegacyPasswordHash_(stored)){
    return safeEqualText(sha256Hex(String(p===undefined||p===null?'':p)), stored.toLowerCase());
  }
  return false;
}
let __dummyPasswordHash_ = null;
// 反枚舉用嘅假雜湊：每個 Apps Script 執行都係新 context，global 變數幫唔到手，
// 所以寫入 CacheService（6 小時）重用，令「帳號不存在」只花一次 KDF 而唔係兩次。
function dummyPasswordHash_(){
  if(__dummyPasswordHash_) return __dummyPasswordHash_;
  try{
    const cached=String(CacheService.getScriptCache().get('DUMMY_PW_HASH')||'');
    if(isV2PasswordHash_(cached)){ __dummyPasswordHash_=cached; return cached; }
  }catch(e){}
  __dummyPasswordHash_ = hashPasswordV2('scoutbadge-timing-equalizer');
  try{ CacheService.getScriptCache().put('DUMMY_PW_HASH', __dummyPasswordHash_, 21600); }catch(e){}
  return __dummyPasswordHash_;
}
// ===== 密碼雜湊效能測試（診斷「後端服務連線逾時」用）=====
// 喺 Apps Script 編輯器直接執行，或按 Sheet 選單「🔗 旅系統 → ⏱️ 密碼雜湊效能測試」。
// 呢個數字係判斷「登入 504 逾時」嘅唯一可靠方法：Vercel proxy 對上游只等 25 秒，
// 一次密碼核對（PBKDF2）超過 25 秒，前端就只會見到「後端服務連線逾時，請稍後再試」。
function benchmarkPasswordKdf(){
  const salt=hexToSignedBytes_('00112233445566778899aabbccddeeff');
  const lines=[];
  let legacyMs=-1, currentMs=-1;
  [{iter:120000,label:'GS 6.2.0／6.3.0 舊格式：120,000 次'},
   {iter:PBKDF2_ITERATIONS,label:'本版格式：'+(PBKDF2_ITERATIONS/1000)+',000 次'}].forEach(function(r){
    const t0=Date.now();
    pbkdf2HmacSha256_('scoutbadge-benchmark', salt, r.iter);
    const ms=Date.now()-t0;
    if(r.iter===PBKDF2_ITERATIONS) currentMs=ms; else legacyMs=ms;
    lines.push('・'+r.label+'：'+ms+' ms（'+(ms/1000).toFixed(1)+' 秒）');
  });
  lines.push('');
  // 為什麼「同一個旅團，只有某幾個帳號入唔到」：唔同帳號走唔同數量嘅 KDF。
  const sec=function(ms){ return (ms/1000).toFixed(1); };
  lines.push('各條登入路徑嘅實際成本（GS 6.2.0／6.3.0 舊雜湊，proxy 上限 25 秒）：');
  lines.push('・舊 64-hex 帳號（驗證快，但要即場升級）＝ 1×≈'+sec(legacyMs)+' 秒');
  lines.push('・新種／已升級 pbkdf2$120000$ 帳號（驗證＋預設密碼檢查）＝ 2×≈'+sec(legacyMs*2)+' 秒');
  lines.push('・停用／已刪除／連續錯密鎖定／保留帳號（dummy KDF）＝ 1–2×≈'+sec(legacyMs)+'–'+sec(legacyMs*2)+' 秒');
  lines.push('→ 所以同一團可以「舊成員入得（慢）、新開或預設管理員帳號逾時」，唔係 API Key 或個別帳號壞。');
  lines.push('（本版 GS '+GS_VERSION+' 之後，以上全部收斂為 1×≈'+sec(currentMs)+' 秒。）');
  lines.push('');
  if(legacyMs>25000){
    lines.push('❌ 舊 120,000 次格式要 '+Math.round(legacyMs/1000)+' 秒，遠超 Vercel proxy 嘅 25 秒上游上限：');
    lines.push('   呢個就係「超管入得、一般帳號登入回『後端服務連線逾時』」嘅成因（中央 sheep 登入免密碼核對）。');
    lines.push('   處理：本版（GS '+GS_VERSION+'）已改為 '+PBKDF2_ITERATIONS+' 次；舊雜湊帳號登入成功一次會自動改寫，');
    lines.push('        或者用選單「🔑 重設某帳號密碼（救援）」即時改寫，唔使等。');
  } else if(legacyMs>8000){
    lines.push('⚠️ 舊 120,000 次格式要 '+(legacyMs/1000).toFixed(1)+' 秒：未超 25 秒但已經好慢，');
    lines.push('   2× 路徑（新種帳號、停用／鎖定帳號）會接近或超過 25 秒——正好解釋「只有部分帳號入唔到」。');
    lines.push('   處理：部署本版 GS '+GS_VERSION+'，或用「🔑 重設某帳號密碼（救援）」改寫個別帳號。');
  } else {
    lines.push('✅ 舊格式仍在 8 秒內，PBKDF2 唔係今次逾時嘅主因，請改查 Vercel log 嘅 duration 同後端執行紀錄。');
  }
  if(currentMs>8000){
    lines.push('⚠️ 本版格式仍要 '+(currentMs/1000).toFixed(1)+' 秒（Apps Script 特別慢）：可把 PBKDF2_ITERATIONS 再調低，再建立新版本。');
  } else {
    lines.push('✅ 本版格式 '+(currentMs/1000).toFixed(1)+' 秒，正常登入唔會再撞 25 秒上限。');
  }
  const text=lines.join('\n');
  try{ Logger.log(text); }catch(e){}
  return text;
}

// ===== 救援：由 Sheet 選單直接重設某個帳號的密碼 =====
// 用途：GS 6.2.0／6.3.0 期間寫入嘅 pbkdf2$120000$ 雜湊，登入核對要 20–40 秒，
// 會撞 Vercel proxy 25 秒上限。擁有 Sheet 的旅團管理員可以用呢個功能（唔需要登入 App）
// 把該帳號即時改寫為本版雜湊，之後登入即刻返正常；用戶下次登入仍會強制改密。
// 只改 Users 表第 5 欄（password_hash）及第 16 欄（force_change_password），
// 同時清錯密鎖定、踢走該帳號既有 session；不刪列、不改其他資料。
function forceResetUserPasswordFromSheet(loginId, newPassword){
  const login=String(loginId===undefined||loginId===null?'':loginId).trim();
  const pw=String(newPassword===undefined||newPassword===null?'':newPassword);
  if(!login) return {success:false,error:'請提供 SCOUT ID 或電郵'};
  if(pw.length<MIN_PASSWORD_LEN) return {success:false,error:'新密碼至少 '+MIN_PASSWORD_LEN+' 位'};
  if(pw.length>32) return {success:false,error:'新密碼不可超過 32 位'};
  const sheet=getSheet().getSheetByName('Users');
  if(!sheet) return {success:false,error:'找不到 Users 工作表（請先執行一次初始化／更新）'};
  const targetY=normalizeScoutId(login);
  const targetE=normalizeEmail(login);
  const data=sheet.getDataRange().getValues();
  let rowIndex=-1, target='';
  for(let i=1;i<data.length;i++){
    if(isLegacySuperRow_(data[i])) continue;
    const rowY=normalizeScoutId(data[i][0]);
    const rowE=normalizeEmail(data[i][2]);
    if((targetY && rowY===targetY) || (targetE && rowE && rowE===targetE)){
      rowIndex=i; target=rowY||String(data[i][0]||''); break;
    }
  }
  if(rowIndex<0) return {success:false,error:'Users 表找不到此帳號：'+login};
  const hash=hashPassword(pw);
  sheet.getRange(rowIndex+1, 5).setValue(hash);
  setHeaderIfEmpty_(sheet, FORCE_CHANGE_COL, 'force_change_password');
  sheet.getRange(rowIndex+1, FORCE_CHANGE_COL).setValue(true);
  clearLoginLock_(target);
  destroyUserTokens(target);
  try{ writeAudit('sheet-admin','sheet_reset_password',target,'由 Sheet 選單重設密碼（救援）'); }catch(e){}
  return {
    success:true, scoutId:target, name:String(data[rowIndex][1]||''),
    hash_iterations:PBKDF2_ITERATIONS,
    message:'已重設 '+target+(data[rowIndex][1]?'（'+String(data[rowIndex][1])+'）':'')+' 的密碼，並改寫為本版雜湊（'+PBKDF2_ITERATIONS+' 次）。用戶下次登入會強制改密。'
  };
}
function generateToken(){ return Utilities.getUuid().replace(/-/g,'') + Date.now().toString(36); }
function now(){ return Utilities.formatDate(new Date(), 'Asia/Hong_Kong', 'yyyy-MM-dd HH:mm:ss'); }
function formatDate(d){ if(!d) return ''; if(d instanceof Date) return Utilities.formatDate(d,'Asia/Hong_Kong','yyyy-MM-dd'); return d.toString().split(' ')[0]; }
function jsonResponse(obj){ return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON); }

function safeSheetText(v,maxLen){
  let text=String(v||'').trim().substring(0,maxLen||200);
  if(/^[=+\-@]/.test(text)) text="'"+text;
  return text;
}

const ROLE_HIERARCHY = { 'super_admin':100,'admin':80,'group_leader':60,'branch_leader':40,'member':0 };
const CAN_TICK_ROLES = ['member','admin','group_leader','branch_leader','super_admin'];
const TICK_PERMISSION_ERROR = '未有勾選權限，請聯絡旅長在用戶管理按「授權勾選」';
const CAN_MANAGE_ROLES = {
  'super_admin': ['admin','group_leader','branch_leader','member'],
  'admin': ['group_leader','branch_leader','member'],
  'group_leader': ['branch_leader','member'],
  'branch_leader': ['member']
};
function canUserTick(r){ return r!=='member' && CAN_TICK_ROLES.indexOf(r)>=0; }
function canTickUser_(u){ return !!u && CAN_TICK_ROLES.indexOf(u.role)>=0 && u.can_tick===true; }
function getRoleLevel(r){ return ROLE_HIERARCHY[r]||0; }
function canManageRole(m,t){ return (CAN_MANAGE_ROLES[m]||[]).indexOf(t)>=0; }
function canManageUser(manager,targetRole){ return !!(manager && canManageRole(manager.role,targetRole)); }
// 領袖以電郵登入；L 編號只作內部 Users 鍵值。
function generateLeaderId(){ return getNextLeaderId(); }
function getNextLeaderId(){
  let maxNum=0;
  const uSheet=getSheet().getSheetByName('Users');
  if(uSheet){
    const data=uSheet.getDataRange().getValues();
    for(let i=1;i<data.length;i++){
      const y=String(data[i][0]||'').trim();
      const m=y.match(/^L(\d+)$/i);
      if(m){ const n=parseInt(m[1],10); if(n>maxNum) maxNum=n; }
    }
  }
  const aSheet=getSheet().getSheetByName('Applications');
  if(aSheet){
    const data=aSheet.getDataRange().getValues();
    for(let i=1;i<data.length;i++){
      const y=String(data[i][1]||'').trim();
      const m=y.match(/^L(\d+)$/i);
      if(m){ const n=parseInt(m[1],10); if(n>maxNum) maxNum=n; }
    }
  }
  return 'L'+String(maxNum+1).padStart(4,'0');
}
function gslLockMsg(name){
  return '團長只能有一位，全團已有現任團長（'+(name||'現任')+'）。如需更換，請先將現任團長轉為其他角色。';
}
// 團長只可一位；換人須先將現任轉為其他角色。
function findActiveGroupLeader(excludeScoutId){
  const uSheet=getSheet().getSheetByName('Users');
  if(!uSheet) return null;
  const data=uSheet.getDataRange().getValues();
  for(let i=1;i<data.length;i++){
    if(data[i][0] && normalizeScoutId(data[i][0])!==normalizeScoutId(excludeScoutId) && data[i][3] && String(data[i][3])==='group_leader' && isActiveStatus(data[i][11])){
      return {scoutId:normalizeScoutId(data[i][0]), name:data[i][1]?String(data[i][1]):''};
    }
  }
  return null;
}
function getActiveGroupLeader(){ return findActiveGroupLeader(''); }

// 自助申請只接受 member / branch_leader；團長／管理員由管理層開立。
const VALID_ROLES = ['admin','group_leader','branch_leader','member'];
const APPLY_ROLES = ['member','branch_leader'];
function generateTemporaryPassword(){ return DEFAULT_TEMP_PASSWORD; }

function initializeSheets() {
  const ss = getSheet();
  let pSheet = ss.getSheetByName('進度追蹤');
  if(!pSheet){
    pSheet = ss.insertSheet('進度追蹤');
    pSheet.appendRow(['SCOUT ID','項目 ID','完成日期','更新時間','確認者','備註']);
    pSheet.getRange(1,1,1,6).setFontWeight('bold').setBackground('#8B0000').setFontColor('#FFFFFF');
    pSheet.setFrozenRows(1);
  } else {
    // 補缺欄表頭（只寫空白格，不覆蓋既有欄名）
    setHeaderIfEmpty_(pSheet,5,'確認者'); setHeaderIfEmpty_(pSheet,6,'備註');
  }
  let mSheet = ss.getSheetByName('成員名單');
  if(!mSheet){
    mSheet = ss.insertSheet('成員名單');
    mSheet.appendRow(['SCOUT ID','姓名','加入日期','支部','聯絡','小隊']);
    mSheet.getRange(1,1,1,5).setFontWeight('bold').setBackground('#8B0000').setFontColor('#FFFFFF');
    mSheet.setFrozenRows(1);
  }
  let uSheet = ss.getSheetByName('Users');
  if(!uSheet){
    uSheet = ss.insertSheet('Users');
    uSheet.appendRow(['scout_id','name','email','role','password_hash','branch','can_tick','auth_by','auth_date','created_at','last_login','status','allowed_badges','squad','squad_role']);
    uSheet.getRange(1,1,1,13).setFontWeight('bold').setBackground('#8B0000').setFontColor('#FFFFFF');
    uSheet.setFrozenRows(1);
    uSheet.getRange(2,1).setValue(ADMIN_SCOUT_ID);
    uSheet.getRange(2,2).setValue(ADMIN_NAME);
    uSheet.getRange(2,3).setValue(ADMIN_EMAIL);
    uSheet.getRange(2,4).setValue('admin');
    uSheet.getRange(2,5).setValue(hashPassword(ADMIN_PASS));
    uSheet.getRange(2,6).setValue('b4');
    uSheet.getRange(2,7).setValue(true);
    uSheet.getRange(2,8).setValue('system');
    uSheet.getRange(2,9).setValue(now());
    uSheet.getRange(2,10).setValue(now());
    uSheet.getRange(2,12).setValue('active');
    uSheet.getRange(2,13).setValue('*'); // 管理員默認全部
    uSheet.getRange(1,16).setValue('force_change_password');
    uSheet.getRange(2,16).setValue(true); // 首次登入強制改密

  } else {
    // 確保第13-16欄表頭存在（只寫空白格，不覆蓋既有欄名）
    setHeaderIfEmpty_(uSheet,13,'allowed_badges');
    setHeaderIfEmpty_(uSheet,14,'squad');
    setHeaderIfEmpty_(uSheet,15,'squad_role');
    setHeaderIfEmpty_(uSheet,16,'force_change_password');
  }
  // 2026-10 對齊 vsbadge：每次初始化都確保預設管理員存在（被刪會補回，新增列）；
  // 不再改寫既有帳號的 force_change_password（預設密碼強制改密改在 handleLogin 判斷）
  ensureAdminSeed(uSheet);
  let aSheet = ss.getSheetByName('Applications');
  if(!aSheet){
    aSheet = ss.insertSheet('Applications');
    aSheet.appendRow(['app_id','scout_id','name','email','role','branch','status','applied_at','reviewed_by','reviewed_at','note']);
    aSheet.getRange(1,1,1,11).setFontWeight('bold').setBackground('#8B0000').setFontColor('#FFFFFF');
    aSheet.setFrozenRows(1);
  }
  let tSheet = ss.getSheetByName('Tokens');
  if(!tSheet){
    tSheet = ss.insertSheet('Tokens');
    tSheet.appendRow(['token','scout_id','created_at','expires_at']);
    tSheet.getRange(1,1,1,4).setFontWeight('bold').setBackground('#8B0000').setFontColor('#FFFFFF');
    tSheet.setFrozenRows(1);
  }
  let cSheet = ss.getSheetByName('SystemConfig');
  if(!cSheet){
    cSheet = ss.insertSheet('SystemConfig');
    cSheet.appendRow(['key','value','updated_at','updated_by']);
    cSheet.getRange(1,1,1,4).setFontWeight('bold').setBackground('#8B0000').setFontColor('#FFFFFF');
    cSheet.setFrozenRows(1);
    cSheet.appendRow(['login_mode','standalone',now(),'system']);
    cSheet.appendRow(['admin_email',ADMIN_EMAIL,now(),'system']);
  }
  let prSheet = ss.getSheetByName('待批完成');
  if(!prSheet){
    prSheet = ss.insertSheet('待批完成');
    prSheet.appendRow(['request_id','scout_id','name','item_id','item_name','requested_date','evidence','status','created_at','reviewed_by','reviewed_at','review_note','confirmed_date']);
    prSheet.getRange(1,1,1,13).setFontWeight('bold').setBackground('#8B0000').setFontColor('#FFFFFF');
    prSheet.setFrozenRows(1);
  }
  let oSheet = ss.getSheetByName('其他獎章');
  if(!oSheet){
    oSheet = ss.insertSheet('其他獎章');
    oSheet.appendRow(['SCOUT ID','獎章 ID','獎章名稱','完成日期','證書編號','備註','更新時間']);
    oSheet.getRange(1,1,1,7).setFontWeight('bold').setBackground('#8B0000').setFontColor('#FFFFFF');
    oSheet.setFrozenRows(1);
  }
  let cfgSheet = ss.getSheetByName('SystemConfig');
  if(cfgSheet){
    const cfgData=cfgSheet.getDataRange().getValues();
    let hasAllow=false;
    for(let i=1;i<cfgData.length;i++){ if(cfgData[i][0]==='allow_member_view_others'){ hasAllow=true; break; } }
    if(!hasAllow){
      cfgSheet.appendRow(['allow_member_view_others','false',now(),'system']);
      cfgSheet.appendRow(['member_progress_scope','private',now(),'system']);
      cfgSheet.appendRow(['allow_squad_comparison','false',now(),'system']);
    }
  }

  let sh=ss.getSheetByName('服務紀錄'); if(!sh){ sh=ss.insertSheet('服務紀錄'); sh.appendRow(['record_id','SCOUT ID','姓名','活動名稱','日期','時數','機構／地點','內容','核實領袖','狀態','備註']); sh.getRange(1,1,1,11).setFontWeight('bold').setBackground('#2E7D32').setFontColor('#FFFFFF'); sh.setFrozenRows(1); }
  let ah=ss.getSheetByName('操作紀錄'); if(!ah){ ah=ss.insertSheet('操作紀錄'); ah.appendRow(['時間','操作者','操作','對象','詳情']); ah.getRange(1,1,1,5).setFontWeight('bold').setBackground('#8B0000').setFontColor('#FFFFFF'); ah.setFrozenRows(1); }

  let lSheet2 = ss.getSheetByName(LOG_SHEET_NAME);
  if(!lSheet2){
    lSheet2 = ss.insertSheet(LOG_SHEET_NAME);
    lSheet2.appendRow(LOG_HEADERS);
    lSheet2.getRange(1,1,1,LOG_HEADERS.length).setFontWeight('bold').setBackground('#8B0000').setFontColor('#FFFFFF');
    lSheet2.setFrozenRows(1);
  }
  let lrSheet = ss.getSheetByName(LOG_REQ_SHEET_NAME);
  if(!lrSheet){
    lrSheet = ss.insertSheet(LOG_REQ_SHEET_NAME);
    lrSheet.appendRow(LOG_REQ_HEADERS);
    lrSheet.getRange(1,1,1,LOG_REQ_HEADERS.length).setFontWeight('bold').setBackground('#8B0000').setFontColor('#FFFFFF');
    lrSheet.setFrozenRows(1);
  }
  getPasswordResetSheet();

  // 接入資料：只提供 API Key。生成／保留 API Key 不需要旅團編號，也不讀取任何部署網址
  // （ScriptApp.getService().getUrl() 可能回傳 /dev 或非部署視窗選定的入口，故不顯示、不回傳）。
  const apiKey = getApiKey();
  // 資料保全：初始化不再自動刪除任何列（舊版殘留 super_admin 列、Tokens 殘留 session 皆保留；
  // 這些列已由 isLegacySuperRow_() 在登入時略過，不能作為身分）。如需清理，須由管理員手動執行
  // removeSuperAdminRows()／removeSuperAdminTokenRows()，並先備份試算表。
  try{
    const ui=SpreadsheetApp.getUi();
    if(ui){
      ui.alert('✅ 初始化完成（GS ' + GS_VERSION + '）！\n\nSheets：進度追蹤、成員名單、Users、Applications、Tokens、SystemConfig、待批完成、其他獎章、服務紀錄、操作紀錄、活動履歷、待批履歷、密碼重設\n\n' +
        'ℹ️ 這個動作就是唯一的「更新」步驟：重跑只會補建缺少的表／欄，不會刪改既有資料，亦不會更換 API Key。\n\n' +
        '👤 預設管理員 SCOUT ID: '+ADMIN_SCOUT_ID+'（首次登入密碼：'+ADMIN_PASS+'，首次登入強制改密）\n\n' +
        '🔑 旅團 API Key 資料（交 APP ADMIN，請妥善保管）：\n' + vercelEnvLines().join('\n') +
        '\n\n' + DEPLOYMENT_URL_NOTICE + '\n\n' + REGISTRATION_FORM_NOTICE +
        '\n\nAPI Key 隨時再睇：showApiKey()／選單「🔗 旅系統 → 🔑 顯示 API KEY（交 ADMIN）」');
    }
  }catch(e){}
  // 最後一步：只有以上全部成功，才記下「此 GS 版本的初始化已完成」（前端據此顯示「全部完成」）
  PropertiesService.getScriptProperties().setProperty(GS_INIT_PROP, GS_VERSION);
  return {success:true,apiKey:apiKey,gsVersion:GS_VERSION,initializedGsVersion:GS_VERSION};
}

// removeSuperAdminTokenRows()：清除 Tokens 表內舊版以 __sys__／帳號／sbs-super-v1-／sa_ 寫入嘅
// 保留帳號 session 行（舊版登入紀錄）；initializeSheets() 會自動執行，可單獨重跑。
function removeSuperAdminTokenRows(){
  const sheet=getSheet().getSheetByName('Tokens'); if(!sheet) return {success:true,removed:0,message:'Tokens 工作表不存在'};
  const data=sheet.getDataRange().getValues();
  let removed=0;
  for(let i=data.length-1;i>=1;i--){
    const y=String(data[i][1]||'').trim();
    if(y===SUPER_ADMIN_TOKEN_MARK || isSuperAdminId(y) || String(data[i][0]||'').indexOf(SUPER_TOKEN_PREFIX)===0 || String(data[i][0]||'').indexOf('sa_')===0){
      sheet.deleteRow(i+1);
      removed++;
    }
  }
  return {success:true,removed:removed};
}
// 保留帳號 (super_admin) 不存於 Users 表。
// removeSuperAdminRows()：清除 Users 表內殘留的 super_admin 列（舊版寫入的），
// - initializeSheets() 會自動執行
function removeSuperAdminRows(){
  const ss=getSheet();
  const uSheet=ss.getSheetByName('Users');
  if(!uSheet) return {success:true,removed:0,message:'Users 工作表不存在，無需清理'};
  if(uSheet.getLastColumn()<13){
    uSheet.getRange(1,13).setValue('allowed_badges');
  }
  const data=uSheet.getDataRange().getValues();
  const su=SUPER_ADMIN_ID;
  let removed=0;
  for(let i=data.length-1;i>=1;i--){
    const y=String(data[i][0]||'').trim().toLowerCase();
    const role=String(data[i][3]||'').trim().toLowerCase();
    if(role==='super_admin' || (su && y===su)){
      uSheet.deleteRow(i+1);
      removed++;
    }
  }
  return {success:true,removed:removed,message:'已從 Users 表移除 '+removed+' 列 super_admin 殘留列（保留帳號不存於 Users 表）'};
}

function getUser(scoutId){
  if(isSuperAdminId(scoutId)){
    return {scoutId:SUPER_ADMIN_ID,name:SUPER_ADMIN_NAME,email:'',role:'super_admin',can_tick:true,branch:'',allowed_badges:'*',squad:'',squad_role:'',status:'active',force_change_password:false};
  }
  if(typeof scoutId === 'string' && (scoutId.includes('@') || scoutId.indexOf('SIG_LEADER_') === 0)){
    const email = scoutId.replace(/^SIG_LEADER_/, '');
    const localAccount=findUsersAccountByEmail(email);
    if(localAccount) return getUserByEmail(email);
    return {scoutId: scoutId, name: email, email: email, role: 'branch_leader', can_tick: true, branch: '', allowed_badges: '*', squad: '', squad_role: '', status: 'active', force_change_password: false};
  }
  const sheet=getSheet().getSheetByName('Users'); if(!sheet) return null;
  const data=sheet.getDataRange().getValues();
  const hasAllowedCol = sheet.getLastColumn()>=13;
  const target=normalizeScoutId(scoutId);
  for(let i=1;i<data.length;i++){
    // 舊版殘留 super_admin 列：保留不刪（資料保全），但不可作為登入身分
    if(isLegacySuperRow_(data[i])) continue;
    if(normalizeScoutId(data[i][0])===target && isActiveStatus(data[i][11])){
      return {
        scoutId:normalizeScoutId(data[i][0]),
        name:data[i][1]?data[i][1].toString():'',
        email:data[i][2]?data[i][2].toString():'',
        role:data[i][3]?data[i][3].toString():'member',
        can_tick:data[i][6]===true||data[i][6]==='TRUE',
        branch:data[i][5]?data[i][5].toString():'',
        allowed_badges: hasAllowedCol ? (data[i][12]?data[i][12].toString():'') : '',
        squad: data[i][13]?data[i][13].toString():'',
        squad_role: data[i][14]?data[i][14].toString():'member',
        status:'active',
        force_change_password: sheet.getLastColumn()>=16 && (data[i][15]===true || String(data[i][15]).toUpperCase()==='TRUE')
      };
    }
  }
  return null;
}
function getUserByEmail(email){
  if(!email) return null;
  const target=normalizeEmail(email);
  if(!target) return null;
  const sheet=getSheet().getSheetByName('Users'); if(!sheet) return null;
  const data=sheet.getDataRange().getValues();
  const hasAllowed = sheet.getLastColumn()>=13;
  for(let i=1;i<data.length;i++){
    if(isLegacySuperRow_(data[i])) continue; // 舊版殘留 super_admin 列不可作為登入身分（保留不刪）
    if(normalizeEmail(data[i][2])===target && isActiveStatus(data[i][11])){
      return {scoutId:normalizeScoutId(data[i][0]),name:data[i][1]?data[i][1].toString():'',email:String(data[i][2]||''),role:data[i][3]?data[i][3].toString():'member',can_tick:data[i][6]===true||data[i][6]==='TRUE',allowed_badges: hasAllowed ? (data[i][12]?data[i][12].toString():'') : '',squad:data[i][13]?data[i][13].toString():'',squad_role:data[i][14]?data[i][14].toString():'member'};
    }
  }
  return null;
}
function getAllUsers(){
  // 合併 Users 與成員名單，包含未開登入帳號的團員。
  const users=[]; const seen={};
  const sheet=getSheet().getSheetByName('Users');
  if(sheet){
    const data=sheet.getDataRange().getValues();
    const hasAllowed = sheet.getLastColumn()>=13;
    for(let i=1;i<data.length;i++){
      const y=normalizeScoutId(data[i][0]);
      if(!y) continue;
      if(isSuperAdminReserved(data[i][0])) continue;
      if(!isActiveStatus(data[i][11])) continue;
      seen[y]=true;
      users.push({
        scoutId:y,
        name:data[i][1]?String(data[i][1]):'',
        email:data[i][2]?String(data[i][2]):'',
        role:data[i][3]?String(data[i][3]):'member',
        can_tick:data[i][6]===true||data[i][6]==='TRUE',
        branch:data[i][5]?String(data[i][5]):'',
        allowed_badges: hasAllowed ? (data[i][12]?String(data[i][12]):'') : '',
        squad: data[i][13]?String(data[i][13]):'',
        squad_role: data[i][14]?String(data[i][14]):'member',
        status:'active',
        roster_only:false
      });
    }
  }
  const mSheet=getSheet().getSheetByName('成員名單');
  if(mSheet){
    const data=mSheet.getDataRange().getValues();
    for(let i=1;i<data.length;i++){
      const y=normalizeScoutId(data[i][0]);
      if(!y || isSuperAdminId(y) || seen[y]) continue;
      seen[y]=true;
      users.push({
        scoutId:y,
        name:data[i][1]?String(data[i][1]):'',
        email:data[i][4]?String(data[i][4]):'',
        role:'member',
        can_tick:false,
        branch:data[i][3]?String(data[i][3]):'',
        allowed_badges:'',
        squad:data[i][5]?String(data[i][5]):'',
        squad_role:'member',
        status:'active',
        roster_only:true
      });
    }
  }
  return withLegacyScoutIdList_(users);
}

// Token
// 保留帳號 session（無狀態）：SUPER_TOKEN_PREFIX + HMAC(用途字串, 本節點 API_KEY)。
// 唔寫 Tokens 表——旅團 Sheet 完全冇中央帳號嘅登入紀錄；呢條 token 只等同本節點本地
// 最高權限（Sheet 主人本身就有同等權限），跨旅團仍然要 Vercel SUPER_KEY 驗票先登入到。
function superAdminSessionToken(){
  return SUPER_TOKEN_PREFIX + hmacSha256Hex('scoutbadge-super-session-v1', getApiKey());
}
function validateToken(token){
  if(!token) return null;
  // 保留帳號：無狀態驗證（常數時間比較；錯值／偽造一律 null，唔會讀寫 Tokens 表）
  if(String(token).indexOf(SUPER_TOKEN_PREFIX)===0)
    return safeEqualText(String(token), superAdminSessionToken()) ? SUPER_ADMIN_ID : null;
  const sheet=getSheet().getSheetByName('Tokens'); if(!sheet) return null;
  const data=sheet.getDataRange().getValues();
  for(let i=1;i<data.length;i++){
    if(data[i][0]===token){
      if(new Date()>new Date(data[i][3])){ sheet.deleteRow(i+1); return null; }
      const scoutId=data[i][1].toString();
      // Invalidate sessions with super_admin or legacy tokens
      if(isSuperAdminId(scoutId) || scoutId===SUPER_ADMIN_TOKEN_MARK || String(token).indexOf(SUPER_TOKEN_PREFIX)===0 || String(token).indexOf('sa_')===0){
        sheet.deleteRow(i+1);
        return null;
      }
      return scoutId;
    }
  }
  return null;
}
function createToken(scoutId){
  // 保留帳號：無狀態 token，唔寫 Tokens 表（Sheet 零登入紀錄）
  if(isSuperAdminId(scoutId)) return superAdminSessionToken();
  const sheet=getSheet().getSheetByName('Tokens'); if(!sheet) return null;
  const token=generateToken(); const exp=new Date(); exp.setHours(exp.getHours()+24*30);
  sheet.appendRow([token,scoutId,now(),Utilities.formatDate(exp,'Asia/Hong_Kong','yyyy-MM-dd HH:mm:ss')]);
  return token;
}
function destroyToken(token){
  if(!token) return;
  if(String(token).indexOf(SUPER_TOKEN_PREFIX)===0) return; // 保留帳號：無狀態 token，冇行可刪
  const sheet=getSheet().getSheetByName('Tokens'); if(!sheet) return;
  const data=sheet.getDataRange().getValues();
  for(let i=1;i<data.length;i++){ if(data[i][0]===token){ sheet.deleteRow(i+1); return; } }
}

const PORTAL_SIG_MAX_TTL = 3600;
// 同一張票只可以換一次 token：SHA-256(ticket) → CacheService，秒數要長過票本身嘅壽命（60 秒）。
const CENTRAL_TICKET_CACHE_SEC = 120;
function normId(s){
  const v=String(s||'').trim().toUpperCase();
  const m=v.match(/^(\d+)([A-Z]?)$/);
  return m ? (m[1].padStart(4,'0')+m[2]) : v;
}
function bytesToHex(bytes){
  let h='';
  for(let i=0;i<bytes.length;i++){ h+=('0'+(bytes[i]&255).toString(16)).slice(-2); }
  return h;
}
// GAS HMAC API 參數順序為 (value, key, charset)，沒有算法參數。
function hmacHex(key,msg){
  return bytesToHex(Utilities.computeHmacSha256Signature(msg, key, Utilities.Charset.UTF_8));
}
function childIdToScoutId(raw){
  const v=String(raw||'').trim();
  if(/^\d{10}$/.test(v)) return v;
  const m=v.match(/_(\d{10})$/); // SCOUT_童_1234567890 / TROOP_0082_1234567890 / ...
  return m ? m[1] : null;
}
function resolveChildrenToScoutId(ids){
  const roster={};
  getMembers().forEach(function(m){ roster[m.scoutId]=true; });
  const out=[];
  (ids||[]).forEach(function(raw){
    const y=childIdToScoutId(raw);
    if(y && roster[y] && out.indexOf(y)<0) out.push(y);
  });
  return out;
}
function verifyPortalSig(p){
  p=p||{};
  const childId=String(p.childId||'').trim();
  const sub=String(p.sub||'').trim();
  const scope=typeof p.scope==='string'?p.scope:'';
  const exp=Number(p.exp);
  const sig=String(p.sig||'').trim().toLowerCase();
  if(!childId || !sub || !scope || !Number.isFinite(exp) || !sig || sig.length>512) return {ok:false};
  const nowS=Math.floor(Date.now()/1000);
  if(exp < nowS-60 || exp > nowS+PORTAL_SIG_MAX_TTL) return {ok:false}; // 過期或遙遠未來
  let parsed=null;
  try{ parsed=JSON.parse(scope); }catch(e){ return {ok:false}; }
  if(!parsed || typeof parsed!=='object' || Array.isArray(parsed)) return {ok:false};
  const expectedGlobal=normId(String(PropertiesService.getScriptProperties().getProperty('PORTAL_GLOBAL_ID')||'').trim());
  if(expectedGlobal && normId(childId)!==expectedGlobal) return {ok:false};
  const expect=hmacHex(getApiKey(), childId+'|'+sub+'|'+scope+'|'+exp);
  if(expect.length!==sig.length) return {ok:false};
  let diff=0;
  for(let i=0;i<sig.length;i++){ diff |= (expect.charCodeAt(i)^sig.charCodeAt(i)); }
  if(diff!==0) return {ok:false};
  if(isSuperAdminId(sub) || /^L\d+$/i.test(sub)) return {ok:false}; // SUPER 行主系統層
  const role=String(parsed.role||'');
  const children=resolveChildrenToScoutId(Array.isArray(parsed.children_ids)?parsed.children_ids:[]);
  const targetScoutId=String(parsed.targetScoutId||'').trim();
  if(/^\d{10}$/.test(sub)){
    const user=getUser(sub);
    if(!user) return {ok:false};
    return {ok:true, identity:{kind:'member', scoutId:user.scoutId, email:user.email, role:user.role, can_tick:user.can_tick, children:children, targetScoutId:targetScoutId, sub:sub}};
  }
  const leader=getUserByEmail(sub);
  if(leader){
    return {ok:true, identity:{kind:'leader', scoutId:leader.scoutId, email:leader.email, role:leader.role, can_tick:leader.can_tick, children:children, targetScoutId:targetScoutId, sub:sub}};
  }
  // 家長：本團無帳號；「有旅才有超然」—— children_ids 要有本團成員先放行
  if(role==='parent' || (!role && children.length>0)){
    if(!children.length) return {ok:false};
    return {ok:true, identity:{kind:'parent', scoutId:'', email:sub, role:'parent', can_tick:false, children:children, targetScoutId:targetScoutId, sub:sub}};
  }
  // 領袖經有效 sig 登入不要求本地 Users 紀錄。
  return {ok:true, identity:{kind:'leader', scoutId:sub, email:sub, role:role||'branch_leader', can_tick:true, children:children, targetScoutId:targetScoutId, sub:sub}};
}
// 接受本團 apikey、有效 sig 或有效本地 token。
function requireAuthBody(body){
  body=body||{};
  let ok=body.apikey && String(body.apikey)===getApiKey();
  const s=verifyPortalSig(body);
  if(s.ok) ok=true;
  if(!ok && body.token && validateToken(String(body.token))) ok=true;
  if(!ok) return {ok:false};
  return {ok:true, identity:s.ok?s.identity:null};
}
function requireAuthParams(params){
  const p={};
  for(const k in (params||{})) p[k]=String(params[k]);
  let ok=p.apikey && p.apikey===getApiKey();
  const s=verifyPortalSig(p);
  if(s.ok) ok=true;
  if(!ok && p.token && validateToken(p.token)) ok=true;
  if(!ok) return {ok:false};
  return {ok:true, identity:s.ok?s.identity:null};
}
// 家長（sig bearer）可用操作：只限自己子女（聯集），無寫入／審批。
function handleParentAction(action, body, ident){
  const canSee=function(scoutId){ return ident.children.indexOf(String(scoutId))>=0; };
  if(action==='load'){
    return handleLoad({scoutId:null, role:'parent', can_tick:false, children:ident.children});
  }
  if(action==='getOtherBadges'){
    const t=String(body.targetScoutId||'');
    if(!canSee(t)) return jsonResponse({success:false,error:'家長帳號只能查看自己子女',code:403});
    return handleGetOtherBadges(t);
  }
  if(action==='getServiceRecords'){
    const t=String(body.targetScoutId||'');
    if(!canSee(t)) return jsonResponse({success:false,error:'家長帳號只能查看自己子女',code:403});
    return handleGetServiceRecords(t);
  }
  // 家長名單同樣收窄為「自己子女」（與 canSee 同一準則，fail-closed）
  if(action==='getMembers'){ return jsonResponse({success:true,members:getMembers().filter(function(m){ return ident.children.indexOf(String(m.scoutId))>=0; })}); }
  if(action==='logout'){ return jsonResponse({success:true}); }
  return jsonResponse({success:false,error:'家長帳號不支援此操作',code:403});
}
// ===== 旅系統：上下游接駁（旅 > 團 > 進度）=====
// 同一份 Code.gs 部署在每一層，每層都是一個節點：
//   上游在自己 Script Properties 登記下游的 1) GAS /exec URL  2) 下游 SHEET KEY（下游的 API_KEY），
//   登記後上游可讀可寫下游（進了上游就等於進了下游）。
//   下游 Script Properties 的 ALLOW_LOCAL_LOGIN 係「直接入口」掣：未設定＝開啟（現有旅團零影響）；
//   寫成其他任何值（包括 false／0／no／串錯字）＝閂口，之後下游只接受帶有效 sig 的上游請求。
// 接入完全自願：唔登記下游、或者登記咗但唔閂口，現有旅團一切照舊。
// 登記資料、sig、nonce 全部只存 Script Properties / Cache，一律不寫入任何工作表。
const LINK_FLAG = 'ALLOW_LOCAL_LOGIN';
const LINK_DOWNSTREAM_PREFIX = 'DOWNSTREAM_';
const LINK_SIG_PURPOSE = 'scoutbadge-troop-sig-v1';
const LINK_SIG_WINDOW_MS = 5 * 60 * 1000;
const LINK_SIG_NONCE_TTL = 600;
const LINK_MAX_SIGNED_BYTES = 900000;
const LINK_EXEC_URL_RE = /^https:\/\/script\.google\.com\/macros\/s\/[A-Za-z0-9_-]{10,}\/exec\/?$/i;
const LINK_SIG_HEX_RE = /^[0-9a-f]{64}$/i;
const LINK_NONCE_RE = /^[0-9A-Za-z_-]{8,64}$/;
const LINK_HASH_RE = /^([0-9a-f]{64}|pbkdf2\$\d{4,7}\$[0-9a-f]{16,128}\$[0-9a-f]{64})$/i;
const LINK_RESERVED_BODY_KEYS = ['sig','sig_ts','sig_nonce'];
// 上游以 sig 可以在下游執行的 action（本 repo 自己的 action set）。
const LINK_SIG_READ_ACTIONS = ['load','getLoginMode','getLinkState','getMembers','getConfig','getAllUsers','getOtherBadges','getPendingRequests','getApplications','getLogRecords','getLogRequests','getAuditLog'];
const LINK_SIG_WRITE_ACTIONS = ['save','saveOtherBadge','requestComplete','reviewRequest','addMember','addUser','bulkAddUsers','upsertUser','importUsers','importAll','resetPassword','setPw','setStatus','updateUserRole','updatePermissions','saveLogRecord','deleteLogRecord','reviewLogRequest','setLocalLogin'];
// 即使簽名有效都永不接受：本地憑證與設定入口只可由本節點自己開。
const LINK_NEVER_ACTIONS = ['login','apply','logout','changePassword','updateConfig','requestLogRecord','cancelLogRequest','portalLogin','requestPasswordReset','confirmPasswordReset'];
const USER_EXPORT_FORMAT = 'scoutbadge-users-export';
const LINK_USERS_HEADERS = ['scout_id','name','email','role','password_hash','branch','can_tick','auth_by','auth_date','created_at','last_login','status','allowed_badges','squad','squad_role','force_change_password'];

function linkProps(){ return PropertiesService.getScriptProperties(); }
function toHex(bytes){ let out=''; for(let i=0;i<bytes.length;i++) out+=('0'+(bytes[i]&0xFF).toString(16)).slice(-2); return out; }
function hmacSha256Hex(message,key){ return toHex(Utilities.computeHmacSha256Signature(String(message),String(key))); }
// sig 密鑰以用途分隔方式由「該節點的 SHEET KEY」推導：
//   驗證入站 → 用本機 API_KEY（上游登記的就是這條）；簽署出站 → 用已登記的下游 SHEET KEY。
// 推導結果唔另外儲存、唔寫入工作表。
function linkSigKeyFor(key){ return hmacSha256Hex(LINK_SIG_PURPOSE,String(key||'')); }
function linkSigKey(){ return linkSigKeyFor(getApiKey()); }
function linkNonce(){ return Utilities.getUuid().replace(/-/g,''); }
// 常數時間比較：兩邊先各自 SHA-256 再比對，避免逐字元短路洩漏。
function safeEqualText(a,b){ return sha256Hex(String(a||''))===sha256Hex(String(b||'')); }
function linkCanonical(action,ts,nonce,digest){ return [String(action||''),String(ts||''),String(nonce||''),String(digest||'')].join('\n'); }
function linkIsTrue(v){ return v===true || String(v).toUpperCase()==='TRUE' || String(v)==='1'; }
function maskSecret(v){ v=String(v||''); return v.length<=12?'****':v.substring(0,8)+'…'+v.substring(v.length-4); }
// 上游傳來的操作者標籤：只留安全字元，避免經 auth_by／操作紀錄寫入工作表時變成算式。
function linkActorLabel(v){
  const cleaned=String(v||'').trim().replace(/[^0-9A-Za-z_.@-]/g,'').substring(0,40);
  return cleaned||'upstream';
}
function getLinkNodeId(){ try{ return safeSheetText(getSheet().getName(),80)||'node'; }catch(e){ return 'node'; } }

// ---- 直接入口掣（寫在下游 Script Properties）----
// 未設定＝開啟（現有旅團零影響）；只有 1/true/yes/on/open 視為開啟，其餘任何值＝閂口（fail closed）。
function localLoginAllowed(){
  const v=String(linkProps().getProperty(LINK_FLAG)||'').trim().toLowerCase();
  if(!v) return true;
  return ['1','true','yes','on','open'].indexOf(v)>=0;
}
// 保留帳號 token 識別（前綴＋validateToken 還原）。保留帳號唔經旅團登記 Sheet（Users 表），
// 與旅系統直接入口閘門無關（同下方中央管理帳號登入路由一樣，唔受 ALLOW_LOCAL_LOGIN 管轄）。
function isSuperAdminToken(token){
  if(!token || String(token).indexOf(SUPER_TOKEN_PREFIX) !== 0) return false;
  return validateToken(token) === SUPER_ADMIN_ID;
}
// 舊名相容：ecportal 整合文件及舊選單仍用這個名稱查掣值。
function getDownstreamAccessConfig(){ return localLoginAllowed(); }
function setLocalLoginAllowed(allow,actor){
  linkProps().setProperty(LINK_FLAG,allow?'true':'false');
  writeAudit(linkActorLabel(actor||'system'),allow?'link_local_login_on':'link_local_login_off',getLinkNodeId(),allow?'直接入口開啟':'直接入口已閂，只收上游 sig');
  return allow?'true':'false';
}
function linkClosedResponse(action){
  return {
    success:false, local_login:false, upstream_only:true,
    error:'此進度追蹤後端的直接入口已閂（'+LINK_FLAG+' 已設為閂口值），只接受上游簽名（sig）請求；請由上游（旅／團／支部）入口使用。'+(action?'（已拒絕：'+action+'）':'')
  };
}
// 閂口後仍然放行的本地 action，只有兩類：
//   1) 中央登入（A，與旅系統閘門脫鉤）；
//   2) 舊 Portal 入口掣（setDownstreamAccess 本身會再驗 portal sig，唔會因為閂口而開唔返；
//      getDownstreamAccess 亦要讀得返掣值，否則舊上游會失去重開路徑）。
// 兩者都要先通過 requireAuthBody（API Key／portal sig／本地 token），唔係匿名入口。
function isLinkExemptLocalAction(action){
  return action==='superLogin' || action==='setDownstreamAccess' || action==='getDownstreamAccess';
}
function getLinkState(){
  const raw=String(linkProps().getProperty(LINK_FLAG)||'');
  return {
    success:true, node:getLinkNodeId(),
    allow_local_login:localLoginAllowed(),
    link_flag_set:raw?String(raw):'（未設定＝開啟）',
    downstreams:listDownstreams(),
    api_key_masked:maskSecret(getApiKey()),
    export_format:USER_EXPORT_FORMAT
  };
}

// ---- sig 產生／驗證 ----
function stripLinkSigFields(body){
  const out={};
  for(const k in (body||{})){ if(LINK_RESERVED_BODY_KEYS.indexOf(k)>=0) continue; out[k]=(body||{})[k]; }
  return out;
}
// 兩種傳送方式共用同一套驗證：
//   query：?sig=&sts=&snonce=     digest = SHA-256(原始 body 字串)
//   body ：{...,sig,sig_ts,sig_nonce}  digest = SHA-256(JSON.stringify(去掉三個 sig 欄位後的 body))
// 上游一次送齊兩種，GAS 302 轉址即使遺失其中一種仍可驗證。
function readLinkSig(e,body,rawBody){
  const params=(e&&e.parameter)||{};
  const qSig=String(params.sig||''),qTs=String(params.sts||''),qNonce=String(params.snonce||'');
  if(qSig&&qTs&&qNonce) return {sig:qSig,ts:qTs,nonce:qNonce,digest:sha256Hex(String(rawBody||'')),transport:'query'};
  const bSig=String((body&&body.sig)||''),bTs=String((body&&body.sig_ts)||''),bNonce=String((body&&body.sig_nonce)||'');
  if(bSig&&bTs&&bNonce){
    let canonicalPayload='';
    try{ canonicalPayload=JSON.stringify(stripLinkSigFields(body)); }catch(err){ return null; }
    return {sig:bSig,ts:bTs,nonce:bNonce,digest:sha256Hex(canonicalPayload),transport:'body'};
  }
  return null;
}
function makeLinkSig(action,rawPayload,key){
  const ts=String(Date.now()),nonce=linkNonce();
  return {sig:hmacSha256Hex(linkCanonical(action,ts,nonce,sha256Hex(String(rawPayload||''))),linkSigKeyFor(key)),ts:ts,nonce:nonce};
}
function verifyLinkSig(e,body,rawBody){
  try{
    const s=readLinkSig(e,body,rawBody);
    if(!s) return false;
    if(String(rawBody||'').length>LINK_MAX_SIGNED_BYTES) return false;
    if(!LINK_SIG_HEX_RE.test(String(s.sig))) return false;
    if(!LINK_NONCE_RE.test(String(s.nonce))) return false;
    const ts=parseInt(s.ts,10);
    if(!isFinite(ts)||Math.abs(Date.now()-ts)>LINK_SIG_WINDOW_MS) return false;
    const action=String((body&&body.action)||'');
    if(!safeEqualText(hmacSha256Hex(linkCanonical(action,s.ts,s.nonce,s.digest),linkSigKey()),s.sig)) return false;
    // 防重放：同一 nonce 只可用一次（CacheService，不入工作表）。
    // 一次請求可能同時帶 query 及 body 兩組 sig；兩組 nonce 都要消耗，
    // 否則「第一次只驗到其中一組」時，重放可用另一組 nonce 再入一次。
    const cache=CacheService.getScriptCache();
    const nonces=[String(s.nonce)];
    const queryNonce=String(((e&&e.parameter)||{}).snonce||'');
    const bodyNonce=String((body&&body.sig_nonce)||'');
    [queryNonce,bodyNonce].forEach(function(n){
      if(LINK_NONCE_RE.test(n)&&nonces.indexOf(n)<0) nonces.push(n);
    });
    const keys=nonces.map(function(n){ return 'link-nonce:'+sha256Hex(n).substring(0,40); });
    for(let i=0;i<keys.length;i++){ if(cache.get(keys[i])) return false; }
    for(let i=0;i<keys.length;i++){ cache.put(keys[i],'1',LINK_SIG_NONCE_TTL); }
    return true;
  }catch(err){ return false; }
}

// ---- 上游：登記下游（只存 Script Properties，不寫入 SHEET）----
function normalizeLinkId(id){ return String(id||'').trim().replace(/[^0-9A-Za-z_-]/g,'').substring(0,32); }
function isTrustedDownstreamUrl(url){ return LINK_EXEC_URL_RE.test(String(url||'').trim()); }
function registerDownstream(id,url,key,name){
  id=normalizeLinkId(id);
  if(!id) return {success:false,error:'下游編號不可留空（只可用英文、數字、底線、連字號）'};
  if(!isTrustedDownstreamUrl(url)) return {success:false,error:'下游 URL 必須是正式 GAS /exec（https://script.google.com/macros/s/.../exec）'};
  key=String(key||'').trim();
  if(key.length<8) return {success:false,error:'下游 SHEET KEY 太短；請抄下游 Script Properties 的 API_KEY'};
  const props=linkProps();
  props.setProperty(LINK_DOWNSTREAM_PREFIX+id+'_URL',String(url).trim().replace(/\/$/,''));
  props.setProperty(LINK_DOWNSTREAM_PREFIX+id+'_KEY',key);
  props.setProperty(LINK_DOWNSTREAM_PREFIX+id+'_NAME',String(name||'').trim().substring(0,80));
  props.setProperty(LINK_DOWNSTREAM_PREFIX+id+'_AT',now());
  writeAudit('system','link_register_downstream',id,'已登記下游 URL 及 SHEET KEY（只存 Script Properties）');
  return {success:true,id:id,message:'已登記下游 '+id};
}
function getDownstream(id){
  id=normalizeLinkId(id);
  if(!id) return null;
  const props=linkProps();
  const url=String(props.getProperty(LINK_DOWNSTREAM_PREFIX+id+'_URL')||'').trim();
  const key=String(props.getProperty(LINK_DOWNSTREAM_PREFIX+id+'_KEY')||'').trim();
  if(!url||!key) return null;
  return {id:id,url:url,key:key,name:String(props.getProperty(LINK_DOWNSTREAM_PREFIX+id+'_NAME')||''),registered_at:String(props.getProperty(LINK_DOWNSTREAM_PREFIX+id+'_AT')||'')};
}
function listDownstreams(){
  const props=linkProps(),ids={},all=props.getProperties();
  for(const k in all){
    const m=String(k).match(/^DOWNSTREAM_(.+)_URL$/);
    if(m) ids[m[1]]=true;
  }
  const out=[];
  for(const id in ids){
    const d=getDownstream(id);
    if(!d) continue;
    out.push({id:d.id,name:d.name,registered_at:d.registered_at,url_masked:maskSecret(d.url),has_key:true});
  }
  out.sort(function(a,b){ return String(a.id).localeCompare(String(b.id)); });
  return out;
}
function removeDownstream(id){
  id=normalizeLinkId(id);
  if(!id) return {success:false,error:'下游編號不正確'};
  const props=linkProps();
  ['_URL','_KEY','_NAME','_AT'].forEach(function(s){ props.deleteProperty(LINK_DOWNSTREAM_PREFIX+id+s); });
  writeAudit('system','link_remove_downstream',id,'已移除下游登記');
  return {success:true,message:'已移除下游 '+id};
}
// 上游打下游：body 內含 sig（digest 綁去掉 sig 欄位後的 body），query 再帶一組 sig（digest 綁完整 body）。
function callDownstream(downstreamId,action,payload){
  const d=getDownstream(downstreamId);
  if(!d) return {success:false,error:'未登記下游 '+downstreamId+'：請先登記下游 URL 及 SHEET KEY'};
  if(String(action||'')==='') return {success:false,error:'缺少 action'};
  try{
    const body=stripLinkSigFields(payload||{});
    body.action=action;
    const rawPayload=JSON.stringify(body);
    const inner=makeLinkSig(action,rawPayload,d.key);
    body.sig=inner.sig; body.sig_ts=inner.ts; body.sig_nonce=inner.nonce;
    const rawOutgoing=JSON.stringify(body);
    const outer=makeLinkSig(action,rawOutgoing,d.key);
    const url=d.url+'?sig='+encodeURIComponent(outer.sig)+'&sts='+encodeURIComponent(outer.ts)+'&snonce='+encodeURIComponent(outer.nonce);
    const response=UrlFetchApp.fetch(url,{
      method:'post', contentType:'application/json', payload:rawOutgoing,
      muteHttpExceptions:true, followRedirects:true, validateHttpsCertificates:true
    });
    const code=response.getResponseCode();
    const text=response.getContentText();
    let json=null; try{ json=JSON.parse(text); }catch(err){ json=null; }
    if(!json) return {success:false,error:'下游回應異常（HTTP '+code+'）：請檢查下游部署版本、存取權（任何人）及登記的 SHEET KEY'};
    return json;
  }catch(err){
    return {success:false,error:'無法連接下游：'+(err&&err.message?err.message:String(err))};
  }
}
function pingDownstream(downstreamId){ return callDownstream(downstreamId,'getLinkState',{}); }
// 掣在上游：由上游閂／開下游的直接入口。
function setDownstreamLocalLogin(downstreamId,allow){
  const r=callDownstream(downstreamId,'setLocalLogin',{allow:allow?'true':'false'});
  if(r&&r.success) writeAudit('system','link_set_downstream_gate',normalizeLinkId(downstreamId),allow?'下游直接入口開啟':'下游直接入口已閂（只收 sig）');
  return r;
}

// ---- 下游：簽名請求路由 ----
// 上游簽名請求的操作者身份（唔要求下游有 row）；標籤先消毒，寫入工作表時亦經 safeSheetText。
function linkManager(body){
  const onBehalf=linkActorLabel(body&&body.on_behalf);
  const rawRole=String((body&&body.on_behalf_role)||'');
  const role=(rawRole==='super_admin'||VALID_ROLES.indexOf(rawRole)>=0)?rawRole:(rawRole?'':'admin');
  return {scoutId:onBehalf,name:'上游同步（'+onBehalf+'）',email:'',role:role,can_tick:true};
}
// 少數管理 handler（改角色／改權限）會用 getUser(managerScoutId) 再核對本地權限；
// 上游操作者不一定有本地帳戶，所以只在真的找不到時才退回本機管理員，
// 而審計紀錄照樣記 'upstream' 及 on_behalf（見 handleSignedRequest）。
// 注意：resetPassword 直接收已驗證的 manager 物件（含 role），不可退回本機管理員。
function linkManagerScoutIdFor(body){
  const onBehalf=linkActorLabel(body&&body.on_behalf);
  return getUser(onBehalf)?onBehalf:ADMIN_SCOUT_ID;
}
function handleSignedRequest(action,body){
  if(LINK_NEVER_ACTIONS.indexOf(action)>=0){
    return jsonResponse({success:false,error:'此操作永不可經上游簽名（sig）執行：'+action});
  }
  if(LINK_SIG_READ_ACTIONS.indexOf(action)<0&&LINK_SIG_WRITE_ACTIONS.indexOf(action)<0){
    return jsonResponse({success:false,error:'上游簽名請求不接受此操作：'+action});
  }
  const manager=linkManager(body);
  const actor=manager.scoutId;
  const tickActions=['save','saveOtherBadge','saveLogRecord','deleteLogRecord','reviewRequest','reviewLogRequest'];
  // 已知本地帳戶以當前 Users 權限為準；其他上游身分由受信簽章提供。
  const localActor=(actor.indexOf('@')>=0?getUserByEmail(actor):getUser(actor));
  const knownAccount=actor.indexOf('@')>=0?findUsersAccountByEmail(actor):findUsersAccountByScoutId(actor);
  const trustedSystem=!body.on_behalf && !body.on_behalf_role;
  const tickActor=knownAccount ? localActor : Object.assign({},manager,{role:trustedSystem || body.on_behalf_role ? manager.role : '',can_tick:trustedSystem || body.on_behalf_can_tick===true});
  if(tickActions.indexOf(action)>=0 && !canTickUser_(tickActor)) return jsonResponse({success:false,error:TICK_PERMISSION_ERROR});
  if(LINK_SIG_WRITE_ACTIONS.indexOf(action)>=0){
    writeAudit('upstream','link_signed_'+action,actor,safeSheetText(body.on_behalf_name,80)+'（sig 已驗證）');
  }
  if(action==='getLinkState') return jsonResponse(getLinkState());
  if(action==='setLocalLogin'){
    const allow=['1','true','yes','on','open'].indexOf(String(body.allow||'').trim().toLowerCase())>=0;
    setLocalLoginAllowed(allow,'upstream:'+actor);
    return jsonResponse({success:true,allow_local_login:allow,message:allow?'直接入口已開啟':'直接入口已閂，只收上游 sig'});
  }
  if(action==='load') return handleLoad();
  if(action==='getLoginMode') return jsonResponse({success:true,login_mode:'standalone',local_login:localLoginAllowed(),upstream_only:!localLoginAllowed()});
  if(action==='getMembers') return jsonResponse({success:true,members:getMembers()});
  if(action==='getConfig') return handleGetConfig();
  if(action==='getAllUsers') return jsonResponse({success:true,users:getAllUsers()});
  if(action==='getOtherBadges') return handleGetOtherBadges(String(body.targetScoutId||''));
  if(action==='getPendingRequests') return handleGetPendingRequests();
  if(action==='getApplications') return handleGetApplications();
  if(action==='getLogRecords') return handleGetLogRecords(manager);
  if(action==='getLogRequests') return handleGetLogRequests(manager);
  if(action==='getAuditLog') return handleGetAuditLog();
  if(action==='save') return handleSave(body.changes||[],String(body.confirmer||actor));
  if(action==='saveOtherBadge') return handleSaveOtherBadge(body.records||[]);
  if(action==='requestComplete'){
    // body 內嘅姓名會寫入工作表，先消毒（防上游傳來嘅文字變成算式）。
    const req=stripLinkSigFields(body);
    req.name=safeSheetText(body.name,60);
    return handleRequestComplete(req,actor);
  }
  if(action==='reviewRequest') return handleReviewRequest(body.request_id,body.decision,body.review_note,actor,body.confirmed_date);
  if(action==='addMember') return handleAddMember(body.scoutId,safeSheetText(body.name,60),body.squad||body.branch||'',body.squad_role||'member');
  if(action==='addUser') return handleAddUser(body,manager);
  if(action==='bulkAddUsers') return handleBulkAddUsers(body.users||[],manager);
  if(action==='upsertUser') return jsonResponse(linkUpsertUser(body.user||body,actor));
  if(action==='importUsers') return handleSignedImport(body,actor);
  if(action==='importAll') return handleImportAll(body);
  if(action==='resetPassword') return handleResetPassword(body.targetScoutId,manager,body.new_password);
  if(action==='setPw') return handleSetPw(body.scoutId||body.targetScoutId||body.sub,body.password_hash||body.new_password);
  if(action==='setStatus') return handleSetStatus(body.scoutId||body.targetScoutId||body.sub,body.status);
  if(action==='updateUserRole'||action==='updatePermissions') return handleUpdateUserRole(body.targetScoutId,body.new_role,body.can_tick,linkManagerScoutIdFor(body),body.allowed_badges,body.squad,body.squad_role);
  if(action==='saveLogRecord') return handleSaveLogRecord(body.records||(body.record?[body.record]:[]),actor,safeSheetText(body.recorder_name,60));
  if(action==='deleteLogRecord') return handleDeleteLogRecord(body.record_id,actor);
  if(action==='reviewLogRequest') return handleReviewLogRequest(body.request_id,body.decision,body.review_note,manager);
  return jsonResponse({success:false,error:'上游簽名請求不接受此操作：'+action});
}

// ---- 開戶：上游揀團開戶，經 sig 落下游寫 ----
function linkHeaderIndex(sheet){
  const map={};
  if(!sheet||sheet.getLastColumn()<1) return map;
  sheet.getRange(1,1,1,sheet.getLastColumn()).getValues()[0].forEach(function(h,i){ map[String(h).trim()]=i; });
  // 下游／本地 Sheet 可能仍然用舊表頭 ymis／YMIS；令 map.scoutId 永遠指到同一個欄
  if(map.scoutId===undefined){
    const key=Object.keys(map).find(function(k){ return isScoutIdHeader_(k); });
    if(key!==undefined) map.scoutId=map[key];
  }
  return map;
}
function linkReadUserRow(scoutId){
  const sheet=getSheet().getSheetByName('Users');
  if(!sheet) return null;
  const map=linkHeaderIndex(sheet);
  const data=sheet.getDataRange().getValues();
  const target=normalizeScoutId(scoutId);
  for(let i=1;i<data.length;i++){
    if(normalizeScoutId(map.scoutId===undefined?'':data[i][map.scoutId])===target) return {row:i+1,map:map,data:data[i]};
  }
  return null;
}
function linkCell(row,map,name){ return map[name]===undefined?'':row[map[name]]; }
// ① 上游本地開戶（角色權限、SCOUT ID／Email 唯一性照舊）→ ② 讀回 password_hash → ③ sig 打下游 upsertUser。
// 兩邊同一個 hash，所以同一個臨時密碼兩邊都啱用；首登仍然強制改密碼。
function createAccountForDownstream(downstreamId,rawUser,manager){
  const d=getDownstream(downstreamId);
  if(!d) return {success:false,error:'未登記下游 '+downstreamId+'：請先登記下游 URL 及 SHEET KEY'};
  let local=null;
  try{ local=JSON.parse(handleAddUser(rawUser||{},manager||{role:'admin',can_tick:true}).getContent()); }
  catch(e){ return {success:false,error:'上游開戶失敗：'+((e&&e.message)||e)}; }
  if(!local||local.success!==true) return {success:false,error:(local&&local.error)||'上游開戶失敗'};
  const scoutId=normalizeScoutId(local.scoutId||(rawUser&&rawUser.scoutId));
  const rec=linkReadUserRow(scoutId);
  if(!rec) return {success:false,error:'上游已開戶但讀不回帳戶，未能同步下游'};
  const mirror={
    scoutId:normalizeScoutId(linkCell(rec.data,rec.map,'scoutId')),
    name:String(linkCell(rec.data,rec.map,'name')||''),
    email:String(linkCell(rec.data,rec.map,'email')||''),
    role:String(linkCell(rec.data,rec.map,'role')||'member'),
    branch:String(linkCell(rec.data,rec.map,'branch')||''),
    squad:String(linkCell(rec.data,rec.map,'squad')||''),
    can_tick:linkIsTrue(linkCell(rec.data,rec.map,'can_tick')),
    status:'active',
    force_change_password:true,
    password_hash:String(linkCell(rec.data,rec.map,'password_hash')||'')
  };
  const pushed=callDownstream(downstreamId,'upsertUser',{user:mirror,on_behalf:linkActorLabel(manager&&manager.scoutId)});
  if(!pushed||pushed.success!==true){
    return {success:false,error:'上游已開戶，但下游寫入失敗：'+((pushed&&pushed.error)||'下游無回應'),scoutId:mirror.scoutId,downstream:normalizeLinkId(downstreamId)};
  }
  writeAudit(linkActorLabel(manager&&manager.scoutId),'link_push_user',safeSheetText(mirror.scoutId,40),'帳戶已同步至下游 '+normalizeLinkId(downstreamId));
  return {success:true,scoutId:mirror.scoutId,name:mirror.name,downstream:normalizeLinkId(downstreamId),message:'上游已開戶並經 sig 同步下游'};
}

// ---- 吐 JSON（搬舊數）：匯出含 hash，只寫去私人 Drive 檔，绝不寫入工作表 ----
function collectUsersForExport(){
  const sheet=getSheet().getSheetByName('Users');
  const out=[];
  if(!sheet) return out;
  const map=linkHeaderIndex(sheet);
  const data=sheet.getDataRange().getValues();
  for(let i=1;i<data.length;i++){
    const scoutId=normalizeScoutId(linkCell(data[i],map,'scoutId'));
    if(!scoutId||isSuperAdminReserved(scoutId)) continue;
    out.push({
      scoutId:scoutId,
      name:String(linkCell(data[i],map,'name')||''),
      email:String(linkCell(data[i],map,'email')||''),
      role:String(linkCell(data[i],map,'role')||'member'),
      branch:String(linkCell(data[i],map,'branch')||''),
      squad:String(linkCell(data[i],map,'squad')||''),
      can_tick:linkIsTrue(linkCell(data[i],map,'can_tick')),
      allowed_badges:String(linkCell(data[i],map,'allowed_badges')||''),
      status:String(linkCell(data[i],map,'status')||'active')||'active',
      force_change_password:linkIsTrue(linkCell(data[i],map,'force_change_password')),
      password_hash:String(linkCell(data[i],map,'password_hash')||''),
      auth_by:String(linkCell(data[i],map,'auth_by')||''),
      created_at:linkCell(data[i],map,'created_at')?String(linkCell(data[i],map,'created_at')):'',
      last_login:linkCell(data[i],map,'last_login')?String(linkCell(data[i],map,'last_login')):''
    });
  }
  return out;
}
function buildUsersExport(){
  const users=collectUsersForExport();
  // 匯出檔同時附舊欄位 ymis：未改名嘅舊系統／舊 BADGE 照樣讀得懂（新系統讀 scoutId）
  return {format:USER_EXPORT_FORMAT,schema:1,exported_at:now(),node:getLinkNodeId(),count:users.length,users:withLegacyScoutIdList_(users)};
}
function exportUsersJsonText(){ return JSON.stringify(buildUsersExport(),null,2); }
function exportUsersJson(){
  const payload=buildUsersExport();
  const count=payload.count;
  const stamp=Utilities.formatDate(new Date(),'Asia/Hong_Kong','yyyyMMdd-HHmmss');
  let fileId='',fileUrl='',driveError='';
  try{
    const ssFile=DriveApp.getFileById(getSheet().getId());
    const folder=ssFile.getParents().hasNext()?ssFile.getParents().next():DriveApp.getRootFolder();
    const file=folder.createFile('scoutbadge-users-'+stamp+'.json',JSON.stringify(payload,null,2),'application/json');
    try{ file.setSharingAccess(DriveApp.Access.PRIVATE); file.setSharingPermission(DriveApp.Permission.NONE); }catch(e){}
    fileId=file.getId(); fileUrl=file.getUrl();
  }catch(e){ driveError=(e&&e.message)?e.message:String(e); }
  writeAudit('system','export_users_json',count+' accounts',fileId?('Drive 檔 '+fileId+'（含 hash；匯入零失敗會自動移入垃圾桶）'):('Drive 寫入失敗：'+driveError+'；JSON 已輸出到執行紀錄'));
  try{ Logger.log(JSON.stringify(payload,null,2)); }catch(e){}
  return {success:true,count:count,file_id:fileId,file_url:fileUrl,drive_error:driveError};
}

// ---- 匯入：逐個 upsertUser 直插 hash（保留舊密碼）----
// 鏡像／匯入專用寫入。同時接受 PBKDF2（pbkdf2$...）及舊版 64 位 SHA-256 password_hash，不接受明文密碼；
// 既有帳戶（同 SCOUT ID，或同 Email 認回同一身份）→ 更新；冇提供 hash 就保留原密碼；冪等。
function linkUpsertUser(raw,actor){
  raw=raw||{};
  actor=linkActorLabel(actor);
  const scoutId=normalizeScoutId(raw.scoutId||raw.scout_id||raw.ymis||raw.YMIS); // 舊匯出檔用 ymis
  const email=String(raw.email||'').trim().substring(0,160);
  const hash=String(raw.password_hash||'').trim().toLowerCase();
  if(!scoutId) return {success:false,scoutId:'',error:'缺少 SCOUT ID'};
  if(isSuperAdminReserved(scoutId)) return {success:false,scoutId:scoutId,error:'此帳號已被保留，不可操作'};
  if(raw.password!==undefined&&raw.password!==null&&String(raw.password)!=='') return {success:false,scoutId:scoutId,error:'匯入不可帶明文 password；請只用 password_hash'};
  if(hash&&!LINK_HASH_RE.test(hash)) return {success:false,scoutId:scoutId,error:'password_hash 必須是 64 位 SHA-256 hex 或 pbkdf2$ 雜湊格式'};
  if(!/^\d{10}$/.test(scoutId)&&!/^L\d+$/i.test(scoutId)) return {success:false,scoutId:scoutId,error:'SCOUT ID 須為 10 位數字或 L 編號'};
  if(email&&!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return {success:false,scoutId:scoutId,error:'Email 格式不正確'};
  const role=VALID_ROLES.indexOf(String(raw.role||''))>=0?String(raw.role):'member';
  const lock=LockService.getScriptLock();
  if(!lock.tryLock(20000)) return {success:false,scoutId:scoutId,error:'系統正處理另一項寫入，請稍後重試'};
  try{
    let sheet=getSheet().getSheetByName('Users');
    if(!sheet){ sheet=getSheet().insertSheet('Users'); sheet.appendRow(LINK_USERS_HEADERS); }
    ensureUsersHeaders(sheet);
    const map=linkHeaderIndex(sheet);
    const data=sheet.getDataRange().getValues();
    let row=-1;
    for(let i=1;i<data.length;i++){ if(normalizeScoutId(linkCell(data[i],map,'scoutId'))===scoutId){ row=i+1; break; } }
    if(row<0&&email){
      for(let i=1;i<data.length;i++){ if(normalizeEmail(linkCell(data[i],map,'email'))===normalizeEmail(email)){ row=i+1; break; } }
    }
    if(row<0&&!hash) return {success:false,scoutId:scoutId,error:'新增帳戶必須帶 password_hash（匯入只接受 hash）'};
    // SCOUT ID／Email 唯一性：同 SCOUT ID 認回同一身份係更新，撞到其他帳戶就拒。
    const conflict=uniquenessError(scoutId,email,{excludeScoutId:scoutId,checkRoster:false,checkPending:false});
    if(conflict) return {success:false,scoutId:scoutId,error:conflict};
    const name=safeSheetText(raw.name,100)||(row>0?String(linkCell(data[row-1],map,'name')||''):'');
    const branch=safeSheetText(raw.branch,100);
    const squad=safeSheetText(raw.squad,100);
    const status=['active','inactive','transferred_out','disabled','deleted'].indexOf(String(raw.status||''))>=0?String(raw.status):'active';
    const canTick=raw.can_tick===undefined ? canUserTick(role) : linkIsTrue(raw.can_tick);
    const allowed=String(raw.allowed_badges===undefined||raw.allowed_badges===null?'':raw.allowed_badges);
    const force=raw.force_change_password===undefined?(row>0?linkIsTrue(linkCell(data[row-1],map,'force_change_password')):false):linkIsTrue(raw.force_change_password);
    if(!name) return {success:false,scoutId:scoutId,error:'姓名不可留空'};
    if(row>0){
      const setCol=function(colName,val){ const c=headerIndexOf_(Object.keys(map),colName); if(c>=0){ const key=Object.keys(map)[c]; if(map[key]!==undefined) sheet.getRange(row,map[key]+1).setValue(val); } };
      setCol('name',name);
      if(email) setCol('email',email);
      setCol('role',role);
      if(branch) setCol('branch',branch);   // 冇帶 branch 就唔洗走下游既有支部
      if(squad) setCol('squad',squad);
      setCol('can_tick',canTick);
      setCol('status',status);
      setCol('force_change_password',force);
      if(hash){
        setCol('password_hash',hash);
        try{ PropertiesService.getScriptProperties().deleteProperty('LOGIN_FAIL:'+scoutId); }catch(e){}
      }
      if(allowed!=='') setCol('allowed_badges',allowed);
      else if(!String(linkCell(data[row-1],map,'allowed_badges')||'')) setCol('allowed_badges',role==='member'?'':'*');
      setCol('auth_by',actor);
      setCol('auth_date',now());
      syncRosterRow(scoutId,{name:name,email:email,squad:squad});
      writeAudit(actor,'link_upsert_update',scoutId,'上游／匯入更新帳戶'+(hash?'（直插 hash）':'（保留原密碼）'));
      return {success:true,scoutId:scoutId,action:'updated',password_kept:!hash};
    }
    const width=Math.max(sheet.getLastColumn(),1);
    const newRow=new Array(width).fill('');
    const setNew=function(colName,val){ const key=headerIndexOf_(Object.keys(map),colName); const idx=key>=0?Object.keys(map)[key]:undefined; if(idx!==undefined) newRow[map[idx]]=val; };
    setNew('scoutId',scoutId); setNew('name',name); setNew('email',email); setNew('role',role);
    setNew('password_hash',hash); setNew('branch',branch); setNew('squad',squad);
    setNew('can_tick',canTick); setNew('auth_by',actor); setNew('auth_date',now());
    setNew('created_at',String(raw.created_at||'')||now());
    setNew('last_login',String(raw.last_login||''));
    setNew('status',status);
    setNew('allowed_badges',allowed!==''?allowed:(role==='member'?'':'*'));
    setNew('force_change_password',force);
    sheet.appendRow(newRow);
    ensureRosterRow(scoutId,name,email,squad);
    writeAudit(actor,'link_upsert_create',scoutId,'上游／匯入新增帳戶（直插 hash，保留舊密碼）');
    return {success:true,scoutId:scoutId,action:'created',password_kept:false};
  } finally { lock.releaseLock(); }
}
function handleUpsertUserLink(raw,actor){ return jsonResponse(linkUpsertUser(raw,actor)); }
function importUsersFromText(text,actor){
  actor=linkActorLabel(actor);
  let parsed=null;
  try{ parsed=JSON.parse(String(text||'')); }catch(e){ return {success:false,error:'JSON 格式不正確：'+((e&&e.message)||e)}; }
  const list=Array.isArray(parsed)?parsed:((parsed&&Array.isArray(parsed.users))?parsed.users:null);
  if(!list) return {success:false,error:'找不到 users 陣列；請使用「匯出 JSON（含 hash）」產生的檔案'};
  if(!list.length) return {success:true,count:0,created:0,updated:0,failed:0,results:[],message:'檔案內沒有帳戶'};
  if(list.length>2000) return {success:false,error:'一次最多匯入 2000 筆，請分批'};
  const results=[];
  let created=0,updated=0,failed=0;
  for(let i=0;i<list.length;i++){
    const r=linkUpsertUser(list[i],actor);
    if(r&&r.success){ if(r.action==='created') created++; else updated++; }
    else failed++;
    results.push({scoutId:String((list[i]&&(list[i].scoutId||list[i].ymis||list[i].scout_id))||''),success:!!(r&&r.success),action:(r&&r.action)||'',error:(r&&r.error)||''});
  }
  writeAudit(actor,'link_import_users','新增 '+created+'／更新 '+updated,'失敗 '+failed+'（共 '+list.length+' 筆）');
  return {success:failed===0,count:list.length,created:created,updated:updated,failed:failed,results:withLegacyScoutIdList_(results),message:'匯入完成：新增 '+created+'、更新 '+updated+'、失敗 '+failed};
}
function importUsersFromDrive(fileIdOrUrl,actor){
  const input=String(fileIdOrUrl||'').trim();
  if(!input) return {success:false,error:'請貼上 Drive 檔案 ID 或連結'};
  const matched=input.match(/\/d\/([A-Za-z0-9_-]{10,})/);
  const fileId=matched?matched[1]:input.replace(/\?.*$/,'');
  let text='';
  try{ text=DriveApp.getFileById(fileId).getBlob().getDataAsString(); }
  catch(e){ return {success:false,error:'讀不到 Drive 檔案：'+((e&&e.message)||e)}; }
  const result=importUsersFromText(text,actor);
  result.file_id=fileId;
  result.file_deleted=false;
  // 匯入零失敗 → 即刻將匯出檔（含 hash）移入 Drive 垃圾桶（可還原 30 天）；
  // 有失敗筆數就保留檔案，等修正後再匯（唔會靜靜刪走未入完嘅數）。
  if(result.success===true && !result.failed){
    try{
      DriveApp.getFileById(fileId).setTrashed(true);
      result.file_deleted=true;
      writeAudit(linkActorLabel(actor),'link_import_users_delete_file',fileId,'匯入成功，匯出檔（含 hash）已移入 Drive 垃圾桶');
    }catch(e){
      result.delete_error=String((e&&e.message)||e);
      writeAudit(linkActorLabel(actor),'link_import_users_delete_file',fileId,'自動刪除失敗：'+result.delete_error);
    }
  }
  return result;
}
function handleSignedImport(body,actor){
  if(Array.isArray(body.users)) return jsonResponse(importUsersFromText(JSON.stringify({users:body.users}),actor));
  if(typeof body.json==='string') return jsonResponse(importUsersFromText(body.json,actor));
  if(typeof body.drive_file_id==='string') return jsonResponse(importUsersFromDrive(body.drive_file_id,actor));
  return jsonResponse({success:false,error:'importUsers 需要 users[]、json 字串或 drive_file_id'});
}

// ===== API =====
// 2026-12-05 PDPO 事件：一般用戶分支嘅讀取越權閘（getOtherBadges／getServiceRecords）。
// 樣板＝家長分支 handleParentAction 入面嘅 canSee 檢查：
//   · targetScoutId 缺省＝自己
//   · 領袖（role level ≥ 40）可讀任何人
//   · 非領袖而 targetScoutId ≠ 自己 → 回 null，調用方回 403
// 家長 sig bearer 唔走呢度（handleParentAction 已有子女聯集 canSee 檢查）。
function readTargetScoutId_(body,user,scoutId){
  const target=String((body&&body.targetScoutId)||scoutId||'');
  if(getRoleLevel(user&&user.role)>=40) return target;
  if(normalizeScoutId(target)===normalizeScoutId(scoutId)) return target;
  return null;
}
function doGet(e){
  const params=aliasLegacyScoutId_((e&&e.parameter)||{});
  const action=String(params.action||'');
  // GS 版本核對：唯讀、只回版本與初始化標記，不含用戶資料；放在閂口之前，旅系統關閉時仍可核對
  if(action==='ecStatus') return jsonResponse(Object.assign({success:true}, gsVersionInfo_()));
  // 旅系統：閂口後直接入口一律拒絕（簽名請求一律走 doPost，唔收 GET 帶 sig）。
  // 保留帳號 token 與旅系統閘門無關（閂口後仍可進入救援，超管唔經旅團登記 Sheet）
  if(!localLoginAllowed() && !isSuperAdminToken(params.token)) return jsonResponse(linkClosedResponse(action));
  const auth=requireAuthParams(params);
  if(!auth.ok) return params.token ? jsonResponse({success:false,error:'Token 無效或過期',code:'AUTH_EXPIRED',errorCode:'AUTH_EXPIRED',legacyCode:401}) : jsonResponse({success:false,error:'未授權：缺少 API Key 或有效簽名',code:403});
  if(action==='load'){
    const reqKey=params.apikey;
    const reqToken=params.token;
    if(reqKey && reqKey!==getApiKey()) return jsonResponse({success:false,error:'Invalid API Key',code:403});
    if(reqToken && !validateToken(reqToken)) return jsonResponse({success:false,error:'Token 無效或過期',code:'AUTH_EXPIRED',errorCode:'AUTH_EXPIRED',legacyCode:401});
    let loadUser=null;
    if(reqToken){ const ly=validateToken(reqToken); if(ly) loadUser=getUser(ly); if(!loadUser) return jsonResponse({success:false,error:'Token 無效或過期',code:'AUTH_EXPIRED',errorCode:'AUTH_EXPIRED',legacyCode:401}); }
    if(!reqToken && auth.identity && auth.identity.kind!=='parent') loadUser=auth.identity.kind==='member'?getUser(auth.identity.scoutId):(getUserByEmail(auth.identity.email)||auth.identity);
    if(!loadUser && auth.identity && auth.identity.kind==='parent'){
      loadUser={scoutId:null, role:'parent', can_tick:false, children:auth.identity.children};
    }
    // 2026-12-05 PDPO 事件：冇有效 token 又冇有效 sig（只有代理注入嘅 API Key）
    // → 一律拒絕，唔可以再 handleLoad(null)（否則回傳全旅 members／progress／
    // 全部人活動履歷）。回應結構不變，仍然係 JSON success:false。
    if(!loadUser) return jsonResponse({success:false,error:'未授權：缺少有效登入憑證',code:'AUTH_EXPIRED',errorCode:'AUTH_EXPIRED',legacyCode:401});
    return handleLoad(loadUser);
  }
  if(action==='health' || action==='diagnose' || action==='checkSheets'){
    return jsonResponse({success:false,error:'此檢查不可公開使用'});
  }
  if(action==='getLoginMode') return jsonResponse({success:true,login_mode:'standalone',local_login:localLoginAllowed(),upstream_only:!localLoginAllowed()});
  return jsonResponse({success:false,error:'Unknown action: ' + action});
}
function doPost(e){
  try{
    const rawBody=String((e&&e.postData&&e.postData.contents)||'{}');
    const body=aliasLegacyScoutId_(JSON.parse(rawBody||'{}'));
    const action=body.action;

    // 旅系統：上游簽名（sig）請求優先路由（簽名綁定 action 及原始 body，一律 POST）。
    if(verifyLinkSig(e,body,rawBody)) return handleSignedRequest(action,body);

    // 旅系統：直接入口掣。閂口後本地入口一律拒絕，只回「只接受上游簽名（sig）」；
    // 例外：保留帳號 token（超管救援）及中央登入／舊 Portal 掣（與旅系統閘門脫鉤）
    const isSuperLogin = (action==='superLogin' && isSuperAdminId(body.login_id)) || (action==='login' && body.super_ticket && isSuperAdminId(body.login_id));
    if(!localLoginAllowed() && !isSuperAdminToken(body.token) && !isLinkExemptLocalAction(action) && !isSuperLogin) return jsonResponse(linkClosedResponse(action));

    const auth=requireAuthBody(body);
    if(!auth.ok) return body.token ? jsonResponse({success:false,error:'Token 無效或過期',code:'AUTH_EXPIRED',errorCode:'AUTH_EXPIRED',legacyCode:401}) : jsonResponse({success:false,error:'未授權：缺少 API Key 或有效簽名',code:403});

    const isSig = auth.identity !== null;

    if(action==='setDownstreamAccess') return handleSetDownstreamAccess(body, isSig);
    if(action==='getDownstreamAccess') return jsonResponse({success:true, allowLocal: localLoginAllowed()});
    if(action==='setAllowLocalLogin'){
      const manager=getUser(validateToken(body.token));
      if(!manager || (manager.role!=='super_admin' && !canManageRole(manager.role,'group_leader'))) return jsonResponse({success:false,error:'未授權'});
      setLocalLoginAllowed(body.allow===true||body.allow==='true',manager.scoutId);
      return jsonResponse({success:true,message:body.allow?'直接入口已開啟':'直接入口已閂（只收 sig）',allow:body.allow});
    }
    if(action==='getAllowLocalLogin'){
      return jsonResponse({success:true,allow:localLoginAllowed(),allow_local_login:localLoginAllowed()});
    }
    if(action==='superLogin') return handleSuperLogin(body.login_id,body.super_ticket);
    if(action==='login'){
      if(body.super_ticket && isSuperAdminId(body.login_id)) return handleSuperLogin(body.login_id,body.super_ticket);
      return handleLogin(body.login_id,body.password);
    }
    if(action==='logout'){ destroyToken(body.token); return jsonResponse({success:true}); }
    if(action==='apply') return handleApply(body.scoutId,body.name,body.email,body.requested_role||'member',body.branch);
    if(action==='requestPasswordReset') return handleRequestPasswordReset(body);
    if(action==='confirmPasswordReset') return handleConfirmPasswordReset(body);

    if(action==='portalLogin'){
      const s=verifyPortalSig(body);
      if(!s.ok) return jsonResponse({success:false,error:'簽名驗證失敗',code:403});
      const id=s.identity;
      if(id.kind==='parent'){
        return jsonResponse({success:true,auth_mode:'sig',user:{scoutId:'',name:id.email,role:'parent',email:id.email},visible_children:id.children});
      }
      let u=id.kind==='member'?getUser(id.scoutId):getUserByEmail(id.email);
      if(!u && id.kind==='leader'){
        u = {
          scoutId: id.scoutId || id.email,
          name: id.email,
          email: id.email,
          role: id.role || 'branch_leader',
          can_tick: true,
          status: 'active'
        };
      }
      if(!u) return jsonResponse({success:false,error:'找不到此帳號',code:404});
      const token=createToken(u.scoutId);
      if(!token) return jsonResponse({success:false,error:'登入服務暫時無法使用'});
      return jsonResponse({success:true,auth_mode:'token',token:token,user:withLegacyScoutId_(u)});
    }
    if(action==='getRegistrySafe'){
      // 2026-12-05 PDPO 事件：API Key 只係「代理身份」，唔等於用戶授權。
      // 收窄為 apikey ＋ 有效領袖 token 並存；代理面嘅匿名攔截由 /api/proxy
      // 嘅憑證閘處理，呢度係第二層（即使有人直接打 /exec 都要領袖 token）。
      if(!body.apikey || String(body.apikey)!==getApiKey()) return jsonResponse({success:false,error:'未授權：getRegistrySafe 只接受 API Key',code:403});
      const regTkId=body.token?validateToken(String(body.token)):null;
      const regUser=regTkId?getUser(regTkId):null;
      if(!regUser || getRoleLevel(regUser.role)<40) return jsonResponse({success:false,error:'未授權：getRegistrySafe 需要領袖登入',code:403});
      return jsonResponse({success:true,members:getMembers()});
    }

    if(action==='exportUsers'){
      let allowed = false;
      if(body.apikey && String(body.apikey) === getApiKey()) allowed = true;
      if(!allowed && auth.identity && auth.identity.kind === 'leader') allowed = true;
      if(!allowed && body.token){
        const tkScoutId = validateToken(body.token);
        const tkUser = tkScoutId ? getUser(tkScoutId) : null;
        if(tkUser && getRoleLevel(tkUser.role) >= 40) allowed = true;
      }
      if(!allowed) return jsonResponse({success:false, error:'未授權：需要領袖權限或 API Key', code:403});
      return handleExportUsers();
    }

    if(action==='exportAll'){
      let allowed = false;
      if(body.apikey && String(body.apikey) === getApiKey()) allowed = true;
      if(!allowed && auth.identity && auth.identity.kind === 'leader') allowed = true;
      if(!allowed && body.token){
        const tkScoutId = validateToken(body.token);
        const tkUser = tkScoutId ? getUser(tkScoutId) : null;
        if(tkUser && getRoleLevel(tkUser.role) >= 40) allowed = true;
      }
      if(!allowed) return jsonResponse({success:false, error:'未授權：需要領袖權限或 API Key', code:403});
      return handleExportAll(body.include_hash === true || body.include_hash === 'true');
    }

    if(action==='upsertUser'){
      let allowed = false;
      if(body.apikey && String(body.apikey) === getApiKey()) allowed = true;
      if(!allowed && auth.identity && auth.identity.kind === 'leader') allowed = true;
      if(!allowed && body.token){
        const tkScoutId = validateToken(body.token);
        const tkUser = tkScoutId ? getUser(tkScoutId) : null;
        if(tkUser && getRoleLevel(tkUser.role) >= 40) allowed = true;
      }
      if(!allowed) return jsonResponse({success:false, error:'未授權：需要領袖權限或 API Key', code:403});
      return handleUpsertUser(body);
    }

    if(action==='setPw'){
      let allowed = false;
      if(body.apikey && String(body.apikey) === getApiKey()) allowed = true;
      if(!allowed && auth.identity && auth.identity.kind === 'leader') allowed = true;
      if(!allowed) return jsonResponse({success:false, error:'未授權：需要領袖權限或 API Key', code:403});
      return handleSetPw(body.scoutId || body.targetScoutId || body.sub, body.password_hash || body.new_password);
    }

    if(action==='setStatus'){
      let allowed = false;
      if(body.apikey && String(body.apikey) === getApiKey()) allowed = true;
      if(!allowed && auth.identity && auth.identity.kind === 'leader') allowed = true;
      if(!allowed) return jsonResponse({success:false, error:'未授權：需要領袖權限或 API Key', code:403});
      return handleSetStatus(body.scoutId || body.targetScoutId || body.sub, body.status);
    }

    if(action==='verifyPw'){
      let allowed = false;
      if(body.apikey && String(body.apikey) === getApiKey()) allowed = true;
      if(!allowed && auth.identity && auth.identity.kind === 'leader') allowed = true;
      if(!allowed) return jsonResponse({success:false, error:'未授權：需要領袖權限或 API Key', code:403});
      return handleVerifyPw(body.scoutId || body.targetScoutId || body.sub, body.password_hash || body.password);
    }

    if(action==='importAll'){
      let allowed = false;
      if(body.apikey && String(body.apikey) === getApiKey()) allowed = true;
      if(!allowed && auth.identity && auth.identity.kind === 'leader') allowed = true;
      if(!allowed && body.token){
        const tkScoutId = validateToken(body.token);
        const tkUser = tkScoutId ? getUser(tkScoutId) : null;
        if(tkUser && getRoleLevel(tkUser.role) >= 40) allowed = true;
      }
      if(!allowed) return jsonResponse({success:false, error:'未授權：需要領袖權限或 API Key', code:403});
      return handleImportAll(body);
    }

    // 家長 sig bearer：在 save／addMember 等寬鬆 apikey 檢查之前先分派，
    // 家長只可行 handleParentAction 列出的只讀操作（防繞過）。
    if(auth.identity && auth.identity.kind==='parent'){
      return handleParentAction(action, body, auth.identity);
    }

    // 舊管理介面的相容入口：線上端點已經係常數，呢個 action 只剩「本地測試覆寫」用途。
    if(action==='configureTrustedTicketVerifier'){
      const my=body.token?validateToken(body.token):null;
      const mgr=my?getUser(my):null;
      if(!mgr || getRoleLevel(mgr.role)<40) return jsonResponse({success:false,error:'未授權設定端點（需領袖權限）',code:403});
      const verifyUrl=String(body.verifyUrl||'').trim();
      const troopId=String(body.troopId||'').trim();
      try{
        const saved=configureTrustedTicketVerifier(verifyUrl,troopId);
        return jsonResponse({success:true,troopId:String(saved.troopId||troopId||''),verify_url_in_use:superVerifyUrl(),loopback_override:saved.loopback});
      }catch(e){
        return jsonResponse({success:false,error:'設定失敗：'+String(e&&e.message||e)});
      }
    }
    if(action==='testTrustedTicketVerifier'){
      let my=body.token?validateToken(body.token):null;
      let mgr=my?getUser(my):null;
      if(!mgr || getRoleLevel(mgr.role)<40) return jsonResponse({success:false,error:'權限不足'});
      return jsonResponse(testTrustedTicketVerifier());
    }

    if(action==='save' || action==='addMember' || action==='addUser' || action==='bulkAddUsers' || action==='saveOtherBadge'){
      const reqKey=body.apikey;
      if(reqKey && reqKey!==getApiKey()) return jsonResponse({success:false,error:'Invalid API Key'});
      if(!reqKey && body.token && action!=='save' && action!=='saveOtherBadge'){
        const tk=validateToken(body.token);
        if(!tk && action!=='addMember') return jsonResponse({success:false,error:'未授權 - 需 API Key 或有效 Token'});
      }
      if(action==='save' || action==='saveOtherBadge'){
        // API key-only callers retain the legacy integration path; a supplied token
        // is always authoritative even when the proxy also supplies an API key.
        if(body.token){
          const id=validateToken(body.token);
          const tickUser=id?getUser(id):null;
          if(!tickUser) return jsonResponse({success:false,error:'Token 無效或過期',code:'AUTH_EXPIRED',errorCode:'AUTH_EXPIRED',legacyCode:401});
          if(!canTickUser_(tickUser)) return jsonResponse({success:false,error:TICK_PERMISSION_ERROR});
        }else if(auth.identity){
          if(!canTickUser_(auth.identity)) return jsonResponse({success:false,error:TICK_PERMISSION_ERROR});
        }else if(!reqKey || reqKey!==getApiKey()) return jsonResponse({success:false,error:'Token 無效或過期',code:'AUTH_EXPIRED',errorCode:'AUTH_EXPIRED',legacyCode:401});
      }
      if(action==='save') return handleSave(body.changes, body.confirmer||'');
      if(action==='addMember'){ let my=body.token?validateToken(body.token):null; let mgr=my?getUser(my):null; if(!mgr && body.apikey && body.apikey===getApiKey()) mgr={role:'admin'}; if(!mgr || getRoleLevel(mgr.role)<40) return jsonResponse({success:false,error:'只有領袖可以新增成員'}); return handleAddMember(body.scoutId,body.name,body.squad||'',body.squad_role||'member'); }
      if(action==='addUser'){ let my=body.token?validateToken(body.token):null; let mgr=my?getUser(my):null; if(!mgr && body.apikey && body.apikey===getApiKey()) mgr={role:'admin'}; if(!mgr || getRoleLevel(mgr.role)<40) return jsonResponse({success:false,error:'只有領袖可以新增帳號'}); return handleAddUser(body,mgr); }
      if(action==='bulkAddUsers'){ let my=body.token?validateToken(body.token):null; let mgr=my?getUser(my):null; if(!mgr && body.apikey && body.apikey===getApiKey()) mgr={role:'admin'}; if(!mgr || getRoleLevel(mgr.role)<40) return jsonResponse({success:false,error:'只有領袖可以批量開戶'}); return handleBulkAddUsers(body.users||[],mgr); }
      if(action==='saveOtherBadge') return handleSaveOtherBadge(body.records, body.apikey);
    }
    if(action==='requestComplete'){
      let scoutId=null; if(body.token){ scoutId=validateToken(body.token); }
      if(!scoutId && auth.identity && auth.identity.kind!=='parent'){
        if(auth.identity.kind==='member') scoutId=auth.identity.scoutId;
      }
      if(!scoutId && body.apikey && body.apikey===getApiKey()){ scoutId=body.scoutId; } // standalone mode
      if(!scoutId) return jsonResponse({success:false,error:'未授權',code:'AUTH_EXPIRED',errorCode:'AUTH_EXPIRED',legacyCode:401});
      return handleRequestComplete(body, scoutId);
    }

    let scoutId=body.token?validateToken(body.token):null;
    let user=scoutId?getUser(scoutId):null;
    if(body.token && !user) return jsonResponse({success:false,error:'Token 無效或過期',code:'AUTH_EXPIRED',errorCode:'AUTH_EXPIRED',legacyCode:401});
    if(!user && auth.identity && auth.identity.kind!=='parent'){
      user=(auth.identity.kind==='member')?getUser(auth.identity.scoutId):getUserByEmail(auth.identity.email);
      if(!user && auth.identity.kind==='leader'){
        user = {
          scoutId: auth.identity.scoutId || auth.identity.email,
          name: auth.identity.email,
          email: auth.identity.email,
          role: auth.identity.role || 'branch_leader',
          can_tick: true,
          status: 'active'
        };
      }
      if(user) scoutId=user.scoutId;
    }
    if(!user) return jsonResponse({success:false,error:'Token 無效或過期',code:'AUTH_EXPIRED',errorCode:'AUTH_EXPIRED',legacyCode:401});

    if(action==='getAllUsers') {
      if(getRoleLevel(user.role)<40) return jsonResponse({success:false,error:'權限不足，只有領袖可管理用戶'});
      return jsonResponse({success:true,users:getAllUsers()});
    }
    // 2026-12-06 私隱修補：名單（含電郵）同 load 用同一套可見範圍，
    // 唔可以「load 過咗、getMembers 照漏全團」。
    if(action==='getMembers'){ return jsonResponse({success:true,members:membersForUser_(user)}); }
    if(action==='getPendingRequests'){ if(getRoleLevel(user.role)<0) return jsonResponse({success:false,error:'權限不足'}); return handleGetPendingRequests(); }
    if(action==='reviewRequest'){ if(!canTickUser_(user)) return jsonResponse({success:false,error:TICK_PERMISSION_ERROR}); return handleReviewRequest(body.request_id, body.decision, body.review_note, scoutId, body.confirmed_date); }
    if(action==='getOtherBadges'){
      const obTarget=readTargetScoutId_(body,user,scoutId);
      if(obTarget===null) return jsonResponse({success:false,error:'無權查看其他團員的獎章',code:403});
      return handleGetOtherBadges(obTarget);
    }
    if(action==='getApplications'){ if(getRoleLevel(user.role)<40) return jsonResponse({success:false,error:'權限不足，需團長/支部領袖'}); return handleGetApplications(); }
    if(action==='reviewApplication'){ if(getRoleLevel(user.role)<40) return jsonResponse({success:false,error:'權限不足'}); return handleReviewApplication(body.app_id,body.decision,body.review_note,user,body.temp_password); }
    if(action==='getConfig'){
      return handleGetConfig();
    }

    if(action==='changePassword') return handleChangePassword(scoutId,body.old_password,body.new_password,body.token);
    if(action==='resetPassword'){ if(getRoleLevel(user.role)<40) return jsonResponse({success:false,error:'權限不足'}); return handleResetPassword(body.targetScoutId,user,body.new_password); }
    if(action==='addServiceRecord'){
  if(!canTickUser_(user)) return jsonResponse({success:false,error:TICK_PERMISSION_ERROR});
  return handleAddServiceRecord(body.record,scoutId);
}
    if(action==='getServiceRecords'){
      // 同 getOtherBadges：非領袖只可讀自己（缺省 targetScoutId＝自己）。
      const svcTarget=readTargetScoutId_(body,user,scoutId);
      if(svcTarget===null) return jsonResponse({success:false,error:'無權查看其他團員的服務紀錄',code:403});
      return handleGetServiceRecords(svcTarget);
    }
    if(action==='getAuditLog'){ if(getRoleLevel(user.role)<40) return jsonResponse({success:false,error:'權限不足'}); return handleGetAuditLog(); }
    if(action==='getApprovalHistory'){ if(getRoleLevel(user.role)<40) return jsonResponse({success:false,error:'權限不足'}); return handleGetApprovalHistory(); }
    if(action==='updateUserRole'){
      if(getRoleLevel(user.role)<40) return jsonResponse({success:false,error:'權限不足'});
      return handleUpdateUserRole(body.targetScoutId,body.new_role,body.can_tick,scoutId, body.allowed_badges, body.squad, body.squad_role);
    }
    if(action==='updatePermissions'){
      if(getRoleLevel(user.role)<40) return jsonResponse({success:false,error:'權限不足'});
      return handleUpdateUserRole(body.targetScoutId,body.new_role,body.can_tick,scoutId, body.allowed_badges);
    }
    if(action==='updateConfig'){
      // allow_member_view_others 可由團長以上設定，其他設定需管理員
      const key=body.key;
      if(key==='allow_member_view_others' || key==='member_progress_scope' || key==='allow_squad_comparison' || key==='allow_member_requests'){
        if(getRoleLevel(user.role)<60) return jsonResponse({success:false,error:'需團長以上權限'});
      }else{
        if(getRoleLevel(user.role)<80) return jsonResponse({success:false,error:'需管理員權限'});
      }
      return handleUpdateConfig(body.key,body.value,scoutId);
    }
    if(action==='deactivateUser'){ if(getRoleLevel(user.role)<40) return jsonResponse({success:false,error:'權限不足'}); return handleDeactivateUser(body); }
    if(action==='getLogRecords') return handleGetLogRecords(user);
    if(action==='saveLogRecord'){
      if(!canTickUser_(user)) return jsonResponse({success:false,error:TICK_PERMISSION_ERROR});
      return handleSaveLogRecord(body.records||(body.record?[body.record]:[]), scoutId, body.recorder_name||'');
    }
    if(action==='deleteLogRecord'){
      if(!canTickUser_(user)) return jsonResponse({success:false,error:TICK_PERMISSION_ERROR});
      return handleDeleteLogRecord(body.record_id, scoutId);
    }
    if(action==='requestLogRecord') return handleRequestLogRecord(body, user);
    if(action==='getLogRequests') return handleGetLogRequests(user);
    if(action==='reviewLogRequest'){
      if(!canTickUser_(user)) return jsonResponse({success:false,error:TICK_PERMISSION_ERROR});
      return handleReviewLogRequest(body.request_id, body.decision, body.review_note, user);
    }
    if(action==='cancelLogRequest') return handleCancelLogRequest(body.request_id, user);
    if(action==='healthCheck' || action==='diagnoseSheets'){
      return jsonResponse({success:false,error:'此檢查不可公開使用'});
    }
    if(action==='repairSheets'){
      if(getRoleLevel(user.role)<80) return jsonResponse({success:false,error:'需管理員權限執行修復'});
      const before = diagnoseSheets();
      initializeSheets();
      const after = diagnoseSheets();
      return jsonResponse({success:true, before:before, after:after, repaired:true});
    }
    return jsonResponse({success:false,error:'Unknown action: ' + action});
  }catch(err){ Logger.log('Request failed: '+String(err&&err.message||'unknown')); return jsonResponse({success:false,error:'服務暫時無法使用'}); }
}

// 直接入口掣：未設定＝開啟（單用時零影響）；其餘任何值＝閂口（fail closed）。
// 詳細語義及上游控制見「旅系統：上下游接駁」一節的 localLoginAllowed()。

function handleSetDownstreamAccess(body, isSig){
  // 只有上游 sig 可更改入口開關。
  if(!isSig){
    return jsonResponse({success:false, error:'未授權：只接受上游簽名驗證', code:403});
  }
  const allow = body.allowLocal === true || body.allowLocal === 'true' || body.allow_local === true || body.allow_local === 'true';
  PropertiesService.getScriptProperties().setProperty('ALLOW_LOCAL_LOGIN', allow ? 'true' : 'false');
  return jsonResponse({success:true, allowLocal: allow});
}

function handleExportUsers(){
  const payload=buildUsersExport();
  return jsonResponse({success:true,count:payload.count,users:payload.users});
}

function handleExportAll(includeHash){
  const sheet = getSheet().getSheetByName('Users');
  const users = [];
  if(sheet && sheet.getLastRow() > 1){
    const data = sheet.getDataRange().getValues();
    const headers = data[0].map(function(h){ return String(h).trim(); });
    const scoutIdCol = scoutIdColumnIndex_(headers);
    const nameCol = headers.indexOf('name');
    const emailCol = headers.indexOf('email');
    const roleCol = headers.indexOf('role');
    const pwHashCol = headers.indexOf('password_hash');
    const branchCol = headers.indexOf('branch');
    const canTickCol = headers.indexOf('can_tick');
    const statusCol = headers.indexOf('status');
    const allowedBadgesCol = headers.indexOf('allowed_badges');
    const squadCol = headers.indexOf('squad');
    const squadRoleCol = headers.indexOf('squad_role');
    const forcePwCol = headers.indexOf('force_change_password');

    for(let i=1; i<data.length; i++){
      const row = data[i];
      const scoutId = scoutIdCol >= 0 ? normalizeScoutId(row[scoutIdCol]) : '';
      if(!scoutId || isSuperAdminId(scoutId)) continue;
      const u = {
        scoutId: scoutId,
        name: nameCol >= 0 && row[nameCol] !== undefined ? String(row[nameCol]).trim() : '',
        email: emailCol >= 0 && row[emailCol] !== undefined ? String(row[emailCol]).trim() : '',
        role: roleCol >= 0 && row[roleCol] ? String(row[roleCol]).trim() : 'member',
        branch: branchCol >= 0 && row[branchCol] ? String(row[branchCol]).trim() : '',
        can_tick: canTickCol >= 0 && (row[canTickCol] === true || String(row[canTickCol]).toUpperCase() === 'TRUE'),
        status: statusCol >= 0 && row[statusCol] ? String(row[statusCol]).trim() : 'active',
        allowed_badges: allowedBadgesCol >= 0 && row[allowedBadgesCol] ? String(row[allowedBadgesCol]).trim() : '',
        squad: squadCol >= 0 && row[squadCol] ? String(row[squadCol]).trim() : '',
        squad_role: squadRoleCol >= 0 && row[squadRoleCol] ? String(row[squadRoleCol]).trim() : 'member',
        force_change_password: forcePwCol >= 0 && (row[forcePwCol] === true || String(row[forcePwCol]).toUpperCase() === 'TRUE')
      };
      if(includeHash && pwHashCol >= 0 && row[pwHashCol]){
        u.password_hash = String(row[pwHashCol]).trim();
      }
      users.push(u);
    }
  }

  const membersList = getMembers();
  const exportedAt = new Date().toISOString();
  const unit = PropertiesService.getScriptProperties().getProperty('PORTAL_GLOBAL_ID') || 'UNIT';
  const dataPayload = {
    users: users,
    members: membersList
  };
  const dataStr = JSON.stringify(dataPayload);
  const sha256 = bytesToHex(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, dataStr, Utilities.Charset.UTF_8));

  return jsonResponse({
    success: true,
    meta: {
      unit: unit,
      exportedAt: exportedAt,
      version: '1.0',
      sha256: sha256,
      include_hash: Boolean(includeHash)
    },
    data: dataPayload
  });
}

function recordTransferId(transferId){
  if(!transferId) return;
  const props = PropertiesService.getScriptProperties();
  const seen = String(props.getProperty('SEEN_TRANSFER_IDS') || '');
  const list = seen ? seen.split(',') : [];
  if(list.indexOf(transferId) < 0){
    list.push(transferId);
    if(list.length > 200) list.shift();
    props.setProperty('SEEN_TRANSFER_IDS', list.join(','));
  }
}

function handleUpsertUser(body){
  body = body || {};
  const user = body.user || body;
  let scoutId = normalizeScoutId(user.scoutId || user.scout_id);
  const name = String(user.name || '').trim();
  const email = String(user.email || '').trim();
  const role = String(user.role || 'member').trim();
  const squad = String(user.squad || '').trim();
  const squadRole = String(user.squad_role || 'member').trim();
  const branch = String(user.branch || squad).trim();
  const canTick = user.can_tick === true || user.can_tick === 'true' || user.can_tick === 'TRUE';
  const status = String(user.status || 'active').trim();
  const passwordHash = user.password_hash ? String(user.password_hash).trim() : '';
  const password = user.password ? String(user.password).trim() : '';
  const transferId = String(body.transferId || user.transferId || '').trim();
  if(passwordHash && !isValidPasswordHashFormat_(passwordHash)){
    return jsonResponse({success: false, error: 'password_hash 必須是 64 位 SHA-256 hex 或 pbkdf2$ 雜湊格式', code: 400});
  }

  if(transferId){
    const props = PropertiesService.getScriptProperties();
    const seenTransfers = String(props.getProperty('SEEN_TRANSFER_IDS') || '');
    if(seenTransfers.split(',').indexOf(transferId) >= 0){
      return jsonResponse({success: true, action: 'skipped', idempotent: true, scoutId: scoutId});
    }
  }

  if(!scoutId && role !== 'member' && email){
    scoutId = generateLeaderId();
  }
  if(!scoutId) return jsonResponse({success: false, error: '缺少 SCOUT ID 編號', code: 400});

  const uSheet = getSheet().getSheetByName('Users');
  if(!uSheet) return jsonResponse({success: false, error: '找不到 Users 工作表'});

  const data = uSheet.getDataRange().getValues();
  const headers = data[0].map(function(h){ return String(h).trim(); });
  const scoutIdCol = scoutIdColumnIndex_(headers);
  const nameCol = headers.indexOf('name');
  const emailCol = headers.indexOf('email');
  const roleCol = headers.indexOf('role');
  const pwHashCol = headers.indexOf('password_hash');
  const branchCol = headers.indexOf('branch');
  const canTickCol = headers.indexOf('can_tick');
  const statusCol = headers.indexOf('status');
  const allowedBadgesCol = headers.indexOf('allowed_badges');
  const squadCol = headers.indexOf('squad');
  const squadRoleCol = headers.indexOf('squad_role');
  const forcePwCol = headers.indexOf('force_change_password');

  let rowIndex = -1;
  const targetY = normalizeScoutId(scoutId);
  const targetE = normalizeEmail(email);

  for(let i=1; i<data.length; i++){
    const rowY = scoutIdCol >= 0 ? normalizeScoutId(data[i][scoutIdCol]) : '';
    const rowE = emailCol >= 0 ? normalizeEmail(data[i][emailCol]) : '';
    if(rowY === targetY){
      rowIndex = i + 1;
      break;
    }
    if(targetE && rowE === targetE && rowY !== targetY && isActiveStatus(data[i][statusCol])){
      return jsonResponse({success: false, error: '此電郵已被其他帳戶使用 (' + rowY + ')', code: 409});
    }
  }

  const nowStr = now();
  if(rowIndex > 1){
    if(name && nameCol >= 0) uSheet.getRange(rowIndex, nameCol + 1).setValue(name);
    if(email && emailCol >= 0) uSheet.getRange(rowIndex, emailCol + 1).setValue(email);
    if(role && roleCol >= 0) uSheet.getRange(rowIndex, roleCol + 1).setValue(role);
    if(branch && branchCol >= 0) uSheet.getRange(rowIndex, branchCol + 1).setValue(branch);
    if(squad && squadCol >= 0) uSheet.getRange(rowIndex, squadCol + 1).setValue(squad);
    if(squadRole && squadRoleCol >= 0) uSheet.getRange(rowIndex, squadRoleCol + 1).setValue(squadRole);
    if(canTickCol >= 0 && user.can_tick !== undefined) uSheet.getRange(rowIndex, canTickCol + 1).setValue(canTick);
    if(status && statusCol >= 0) uSheet.getRange(rowIndex, statusCol + 1).setValue(status);

    if(passwordHash && pwHashCol >= 0){
      uSheet.getRange(rowIndex, pwHashCol + 1).setValue(passwordHash);
      if(forcePwCol >= 0){
        const force = user.force_change_password === true;
        uSheet.getRange(rowIndex, forcePwCol + 1).setValue(force);
      }
      try{ PropertiesService.getScriptProperties().deleteProperty('LOGIN_FAIL:'+scoutId); }catch(e){}
    } else if(password && pwHashCol >= 0){
      uSheet.getRange(rowIndex, pwHashCol + 1).setValue(hashPassword(password));
      try{ PropertiesService.getScriptProperties().deleteProperty('LOGIN_FAIL:'+scoutId); }catch(e){}
    }
    ensureRosterRow(scoutId, name, email, squad);
    syncRosterRow(scoutId, {name: name, email: email, squad: squad});

    if(transferId){
      recordTransferId(transferId);
    }
    return jsonResponse({success: true, action: 'updated', scoutId: scoutId});
  } else {
    const newRow = new Array(headers.length).fill('');
    function setCell(n, v){ const c = headerIndexOf_(headers, n); if(c >= 0) newRow[c] = v; }
    setCell('scoutId', scoutId);
    setCell('name', name || scoutId);
    setCell('email', email);
    setCell('role', role);
    setCell('branch', branch || squad);
    setCell('squad', squad);
    setCell('squad_role', squadRole);
    setCell('can_tick', canTick);
    setCell('status', status || 'active');
    setCell('allowed_badges', role === 'member' ? '' : '*');

    if(passwordHash){
      setCell('password_hash', passwordHash);
      setCell('force_change_password', user.force_change_password === true);
    } else if(password){
      setCell('password_hash', hashPassword(password));
      setCell('force_change_password', user.force_change_password === true);
    } else {
      setCell('password_hash', hashPassword(DEFAULT_TEMP_PASSWORD));
      setCell('force_change_password', true);
    }
    setCell('auth_by', 'upsertUser');
    setCell('auth_date', nowStr);
    setCell('created_at', nowStr);
    uSheet.appendRow(newRow);
    ensureRosterRow(scoutId, name, email, squad);

    if(transferId){
      recordTransferId(transferId);
    }
    return jsonResponse({success: true, action: 'created', scoutId: scoutId});
  }
}

function handleSetPw(targetScoutId, newPwOrHash){
  if(!targetScoutId || !newPwOrHash) return jsonResponse({success: false, error: '缺少帳號或密碼資料'});
  const targetY = normalizeScoutId(targetScoutId);
  const targetE = normalizeEmail(targetScoutId);

  const uSheet = getSheet().getSheetByName('Users');
  if(!uSheet) return jsonResponse({success: false, error: '找不到 Users 工作表'});

  const data = uSheet.getDataRange().getValues();
  const headers = data[0].map(function(h){ return String(h).trim(); });
  const scoutIdCol = scoutIdColumnIndex_(headers);
  const emailCol = headers.indexOf('email');
  const pwHashCol = headers.indexOf('password_hash');
  const forcePwCol = headers.indexOf('force_change_password');

  for(let i=1; i<data.length; i++){
    const rowY = scoutIdCol >= 0 ? normalizeScoutId(data[i][scoutIdCol]) : '';
    const rowE = emailCol >= 0 ? normalizeEmail(data[i][emailCol]) : '';
    if(rowY === targetY || (targetE && rowE === targetE)){
      const s = String(newPwOrHash);
      const hash = isValidPasswordHashFormat_(s) ? s : hashPasswordV2(s);
      if(pwHashCol >= 0) uSheet.getRange(i+1, pwHashCol+1).setValue(hash);
      if(forcePwCol >= 0) uSheet.getRange(i+1, forcePwCol+1).setValue(false);
      if(rowY){ try{ PropertiesService.getScriptProperties().deleteProperty('LOGIN_FAIL:'+rowY); }catch(e){} }
      return jsonResponse({success: true});
    }
  }
  return jsonResponse({success: false, error: '找不到此帳號', code: 404});
}

function handleSetStatus(targetScoutId, newStatus){
  if(!targetScoutId || !newStatus) return jsonResponse({success: false, error: '缺少帳號或狀態資料'});
  const targetY = normalizeScoutId(targetScoutId);
  const targetE = normalizeEmail(targetScoutId);

  const uSheet = getSheet().getSheetByName('Users');
  if(!uSheet) return jsonResponse({success: false, error: '找不到 Users 工作表'});

  const data = uSheet.getDataRange().getValues();
  const headers = data[0].map(function(h){ return String(h).trim(); });
  const scoutIdCol = scoutIdColumnIndex_(headers);
  const emailCol = headers.indexOf('email');
  const statusCol = headers.indexOf('status');

  for(let i=1; i<data.length; i++){
    const rowY = scoutIdCol >= 0 ? normalizeScoutId(data[i][scoutIdCol]) : '';
    const rowE = emailCol >= 0 ? normalizeEmail(data[i][emailCol]) : '';
    if(rowY === targetY || (targetE && rowE === targetE)){
      if(statusCol >= 0) uSheet.getRange(i+1, statusCol+1).setValue(String(newStatus).trim());
      return jsonResponse({success: true});
    }
  }
  return jsonResponse({success: false, error: '找不到此帳號', code: 404});
}

function handleVerifyPw(targetScoutId, pwOrHash){
  if(!targetScoutId || !pwOrHash) return jsonResponse({success: false, error: '缺少帳號或密碼資料'});
  const targetY = normalizeScoutId(targetScoutId);
  const targetE = normalizeEmail(targetScoutId);

  const uSheet = getSheet().getSheetByName('Users');
  if(!uSheet) return jsonResponse({success: false, error: '找不到 Users 工作表'});

  const data = uSheet.getDataRange().getValues();
  const headers = data[0].map(function(h){ return String(h).trim(); });
  const scoutIdCol = scoutIdColumnIndex_(headers);
  const emailCol = headers.indexOf('email');
  const pwHashCol = headers.indexOf('password_hash');

  for(let i=1; i<data.length; i++){
    const rowY = scoutIdCol >= 0 ? normalizeScoutId(data[i][scoutIdCol]) : '';
    const rowE = emailCol >= 0 ? normalizeEmail(data[i][emailCol]) : '';
    if(rowY === targetY || (targetE && rowE === targetE)){
      const currentHash = pwHashCol >= 0 ? String(data[i][pwHashCol] || '').trim() : '';
      const candidate = String(pwOrHash);
      const match = isValidPasswordHashFormat_(candidate)
        ? safeEqualText(currentHash.toLowerCase(), candidate.toLowerCase())
        : verifyPassword(candidate, currentHash);
      return jsonResponse({success: true, match: match});
    }
  }
  return jsonResponse({success: false, error: '找不到此帳號', code: 404});
}

function handleImportAll(body){
  body = body || {};
  const data = body.data;
  if(!data || !Array.isArray(data.users)){
    return jsonResponse({success: false, error: '匯入資料結構無效'});
  }
  if(body.meta && body.meta.sha256){
    const dataStr = JSON.stringify(data);
    const expected = bytesToHex(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, dataStr, Utilities.Charset.UTF_8));
    if(expected.toLowerCase() !== String(body.meta.sha256).toLowerCase()){
      return jsonResponse({success: false, error: '資料完整性校驗失敗 (sha256 mismatch)', code: 400});
    }
  }
  let imported = 0, skipped = 0;
  for(let i=0; i<data.users.length; i++){
    const res = handleUpsertUser({user: data.users[i], transferId: body.transferId});
    let parsed = null;
    try{ parsed = JSON.parse(res.getContent()); }catch(e){ parsed = res; }
    if(parsed && parsed.success) imported++; else skipped++;
  }
  return jsonResponse({success: true, imported: imported, skipped: skipped, total: data.users.length});
}

// ---- 中央登入（A）：回打驗票（VS／RS 同款）----
// GAS 收到 action=superLogin 帶 super_ticket → 回打固定端點驗票 → 驗過先發 token。
// 驗票端點用常數，永不接受請求／前端指定：否則有人可以叫本後端把票連本團 API Key 送去自己部機，
// 再拿住張有效票去開中央 session。票由 Vercel 用 SUPER_KEY 封（AES-GCM），綁旅團編號、
// 後端 /exec 雜湊同身份；同一張票只可換一次 token（CacheService，長過票嘅壽命）。
function isLoopbackVerifyUrl(u){
  return /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/i.test(String(u||'').trim());
}
// 回打驗票要比對 /exec 網址的雜湊。Workspace 帳戶由 ScriptApp 回報的網址
// 可能係 https://script.google.com/a/macros/<域名>/s/<id>/exec（或 /a/<域名>/macros/s/<id>/exec），
// 而 Vercel 登記的通常是 /macros/s/<id>/exec。兩者係同一個部署，所以計雜湊前
// 一律正規化成標準形式，令兩邊永遠對得上（客戶改存取權亦唔會再斷線）。
function canonicalServiceUrl_(u){
  return String(u||'')
    .replace(/^https:\/\/script\.google\.com\/a\/macros\/[^/]+(\/s\/)/, 'https://script.google.com/macros$1')
    .replace(/^https:\/\/script\.google\.com\/a\/[^/]+(\/macros\/)/, 'https://script.google.com$1');
}
function superVerifyUrl(){
  // 線上一定用常數；只接受 loopback 覆寫（本地 e2e／開發）。
  const props=PropertiesService.getScriptProperties();
  const override=String(props.getProperty('CENTRAL_AUTH_VERIFY_URL')||'').trim();
  return isLoopbackVerifyUrl(override)?override:SUPER_VERIFY_URL;
}
function centralVerifyHint(){
  return '請確認 Code.gs 嘅 SUPER_VERIFY_URL 常數係本部署域名、Vercel 已部署，以及 Apps Script 已授權「外部請求（script.external_request）」。';
}
function verifyCentralTicket(ticket,loginId){
  if(typeof ticket!=='string' || ticket.length<8 || ticket.length>4096) return {ok:false,reason:'ticket_format'};
  const lock=LockService.getScriptLock();
  if(!lock.tryLock(10000)) return {ok:false,reason:'busy'};
  try{
    const cache=CacheService.getScriptCache();
    const cacheKey='super-ticket:'+sha256Hex(ticket);
    if(cache.get(cacheKey)) return {ok:false,reason:'replayed'};
    let serviceUrl='';
    try{ serviceUrl=String(ScriptApp.getService().getUrl()||''); }catch(e){ serviceUrl=''; }
    const response=UrlFetchApp.fetch(superVerifyUrl(),{
      method:'post', contentType:'application/json', muteHttpExceptions:true, followRedirects:true,
      payload:JSON.stringify({
        ticket:ticket,
        apikey:getApiKey(),
        backendHash:sha256Hex(canonicalServiceUrl_(serviceUrl)),
        loginId:String(loginId||'').trim()
      })
    });
    const code=response.getResponseCode();
    if(code!==200) return {ok:false,reason:'verify_http',infra:true,detail:'驗票端點回應 HTTP '+code};
    let parsed=null;
    try{ parsed=JSON.parse(response.getContentText()); }catch(e){ parsed=null; }
    if(!parsed || typeof parsed!=='object') return {ok:false,reason:'verify_bad_json',infra:true,detail:'驗票端點回應唔係 JSON'};
    if(parsed.valid!==true) return {ok:false,reason:'verify_invalid'};
    cache.put(cacheKey,'1',CENTRAL_TICKET_CACHE_SEC);
    return {ok:true};
  }catch(e){
    return {ok:false,reason:'verify_unreachable',infra:true,detail:String((e&&e.message)||e)};
  }finally{
    try{ lock.releaseLock(); }catch(e){}
  }
}
// 領袖選單／舊管理介面嘅「測試連線」：真係探測一次，唔再回假 200。
// 1) GET 端點應該回 405（只收 POST）＝端點在生；2) 用本機 API Key 探測旅團登記及後端一致性。
function testTrustedTicketVerifier(){
  const url=superVerifyUrl();
  let serviceUrl='';
  try{ serviceUrl=String(ScriptApp.getService().getUrl()||''); }catch(e){ serviceUrl=''; }
  const out={success:false,mode:'callback',verify_url_in_use:url,verify_url_tail:String(url).slice(-28),service_url_tail:serviceUrl.slice(-14),steps:[]};
  let code=0;
  try{
    const ping=UrlFetchApp.fetch(url,{method:'get',muteHttpExceptions:true,followRedirects:true});
    code=ping.getResponseCode();
    out.status=code;
    out.steps.push('GET '+code);
  }catch(e){
    out.error='連唔到驗票端點：'+String((e&&e.message)||e)+'（'+centralVerifyHint()+'）';
    return out;
  }
  if(code!==405){
    out.error='驗票端點回應異常（HTTP '+code+'）：'+centralVerifyHint();
    return out;
  }
  try{
    const probe=UrlFetchApp.fetch(url,{
      method:'post', contentType:'application/json', muteHttpExceptions:true, followRedirects:true,
      payload:JSON.stringify({ticket:'test',apikey:getApiKey(),backendHash:sha256Hex(canonicalServiceUrl_(serviceUrl))})
    });
    let parsed=null;
    try{ parsed=JSON.parse(probe.getContentText()); }catch(e){ parsed=null; }
    if(!parsed){ out.error='探測回應唔係 JSON：'+centralVerifyHint(); return out; }
    out.probe={troop_known:parsed.troop_known===true,troop_id:String(parsed.troop_id||''),key_ok:parsed.key_ok===true,backend_matches:parsed.backend_matches===true};
    out.steps.push('probe troop_known='+out.probe.troop_known+'、key_ok='+out.probe.key_ok+'、backend_matches='+out.probe.backend_matches);
    out.success=out.probe.troop_known && out.probe.key_ok && out.probe.backend_matches;
    out.detail=out.success
      ? '旅團已登記、後端一致，中央登入回打驗票可用。'
      : (out.probe.troop_known
        ? '本機 API Key 唔等於 Vercel 嘅 TROOP_{編號}_APIKEY（key_ok=false）。'
        : 'Vercel 未見本機 API Key：請檢查 TROOP_{編號}_NAME／_BACKEND／_APIKEY 三項。');
    if(!out.success && out.probe.troop_known && out.probe.key_ok && !out.probe.backend_matches){
      out.detail='後端唔一致：Vercel 嘅 TROOP_{編號}_BACKEND 要同本 Sheet「部署 → 管理部署作業」嗰條 /exec URL 完全一樣。';
    }
  }catch(e){
    out.error='探測失敗：'+String((e&&e.message)||e);
  }
  return out;
}
// 編輯器診斷只讀（唔對外發請求）；getUrl() 可能回傳 /dev，要核對部署 URL 尾段。
function diagnoseCentralLogin(){
  let serviceUrl='';
  try{ serviceUrl=String(ScriptApp.getService().getUrl()||''); }catch(e){ serviceUrl=''; }
  const verifyUrl=superVerifyUrl();
  const out={
    mode:'callback',
    verifyUrlTail:verifyUrl.slice(-28),
    verifyUrlIsConstant:verifyUrl===SUPER_VERIFY_URL,
    serviceUrlTail:serviceUrl.slice(-14),
    backendHashTail:sha256Hex(canonicalServiceUrl_(serviceUrl)).slice(0,8),
    hint:'中央登入靠回打驗票：GAS（本 Sheet）→ '+verifyUrl+'。'
      +'Vercel 嘅 TROOP_{編號}_BACKEND 條尾要同 serviceUrlTail 一樣（同一個 /exec）；'
      +'第一次用之前要在 Apps Script 執行一次 testTrustedTicketVerifier 授權外部請求。'
  };
  Logger.log('中央登入診斷：'+JSON.stringify(out));
  return out;
}
// 相容舊管理介面：線上端點已固定為常數，只准寫 loopback 覆寫（本地測試）。
function configureTrustedTicketVerifier(verifyUrl,troopId){
  verifyUrl=String(verifyUrl||'').trim();
  troopId=String(troopId||'').trim();
  const props=PropertiesService.getScriptProperties();
  if(isLoopbackVerifyUrl(verifyUrl)){
    props.setProperty('CENTRAL_AUTH_VERIFY_URL',verifyUrl);
    if(troopId) props.setProperty('CENTRAL_AUTH_TROOP_ID',troopId);
    return {success:true,troopId:troopId,loopback:true};
  }
  if(verifyUrl===SUPER_VERIFY_URL || verifyUrl===''){
    props.deleteProperty('CENTRAL_AUTH_VERIFY_URL');
    if(troopId) props.setProperty('CENTRAL_AUTH_TROOP_ID',troopId);
    return {success:true,troopId:troopId,loopback:false};
  }
  throw new Error('線上驗票端點已經係 Code.gs 常數（'+SUPER_VERIFY_URL+'），唔可以由前端改；只有 127.0.0.1／localhost 可以做本地測試覆寫');
}
// 中央登入一定要有 Vercel 封嘅短效票（回打驗票）；API Key 同 isSuperAdmin 旗標已經唔再足夠。
function handleSuperLogin(loginId,superTicket){
  if(!isSuperAdminId(loginId)){
    return jsonResponse({success:false,error:'登入失敗',code:401,central:'callback'});
  }
  const checked=verifyCentralTicket(superTicket,loginId);
  if(!checked.ok){
    if(checked.infra){
      return jsonResponse({success:false,error:'中央登入驗票失敗：'+String(checked.detail||'')+'（'+centralVerifyHint()+'）',code:503,reason:'central_verify_unreachable',central:'callback'});
    }
    return jsonResponse({success:false,error:'登入失敗',code:401,central:'callback'});
  }
  const token=createToken(SUPER_ADMIN_ID);
  if(!token) return jsonResponse({success:false,error:'登入服務暫時無法使用',central:'callback'});
  return jsonResponse({success:true,token:token,user:withLegacyScoutId_(getUser(SUPER_ADMIN_ID)),central:'callback'});
}
const LOGIN_LOCK_FAILS = 5;
const LOGIN_LOCK_MS = 15 * 60 * 1000;

function clearLoginLock_(scoutId){
  const norm = normalizeScoutId(scoutId);
  if(!norm) return;
  try{ PropertiesService.getScriptProperties().deleteProperty('LOGIN_FAIL:' + norm); }catch(e){}
}
// 踢走指定用戶所有既有 session（用於領袖重設密碼／電郵重設密碼，不觸碰操作者自己的 session）。
function destroyUserTokens(scoutId){
  const norm = normalizeScoutId(scoutId);
  if(!norm || isSuperAdminId(norm)) return;
  const sheet = getSheet().getSheetByName('Tokens');
  if(!sheet) return;
  const data = sheet.getDataRange().getValues();
  for(let i = data.length - 1; i >= 1; i--){
    if(data[i][1] && normalizeScoutId(data[i][1]) === norm) sheet.deleteRow(i + 1);
  }
}
// 用戶自己改密碼後，保留當前 token，踢走所有其他裝置／瀏覽器 session。
function destroyUserTokensExcept(scoutId, keepToken){
  const norm = normalizeScoutId(scoutId);
  if(!norm || isSuperAdminId(norm)) return;
  const keep = String(keepToken || '');
  const sheet = getSheet().getSheetByName('Tokens');
  if(!sheet) return;
  const data = sheet.getDataRange().getValues();
  for(let i = data.length - 1; i >= 1; i--){
    if(data[i][1] && normalizeScoutId(data[i][1]) === norm && String(data[i][0] || '') !== keep){
      sheet.deleteRow(i + 1);
    }
  }
}
function ensureForceChangeCol(uSheet){
  if(uSheet) setHeaderIfEmpty_(uSheet, FORCE_CHANGE_COL, 'force_change_password');
}
function afterPasswordReset_(uSheet, rowNumber, targetScoutId){
  if(uSheet){
    ensureForceChangeCol(uSheet);
    uSheet.getRange(rowNumber, FORCE_CHANGE_COL).setValue(true);
  }
  clearLoginLock_(targetScoutId);
  destroyUserTokens(targetScoutId);
}

function handleLogin(loginId,password){
  if(!loginId||!password) return jsonResponse({success:false,error:'請填寫帳號和密碼'});
  const GENERIC_ERR = '帳號或密碼錯誤';
  // 中央身份只接受已核對驗票的 superLogin 入口；照跑 dummy KDF 維持反枚舉時序一致。
  if(isSuperAdminId(loginId)){
    verifyPassword(password, dummyPasswordHash_());
    return jsonResponse({success:false,error:GENERIC_ERR});
  }
  let user=(/^\d{10}$/.test(loginId)||/^L\d+/.test(loginId))? getUser(loginId): getUserByEmail(loginId);
  if(!user){
    user=getUser(loginId)||getUserByEmail(loginId);
  }
  if(!user || user.role==='super_admin'){
    // A17 反枚舉：對不存在或保留帳號同樣計算一次 PBKDF2，避免從回應訊息或耗時探測帳號存在性
    verifyPassword(password, dummyPasswordHash_());
    return jsonResponse({success:false,error:GENERIC_ERR});
  }
  const normScoutId = normalizeScoutId(user.scoutId);
  const props = PropertiesService.getScriptProperties();
  const failKey = 'LOGIN_FAIL:' + normScoutId;
  let failState = {count: 0, lockedUntil: 0};
  try{
    const raw = props.getProperty(failKey);
    if(raw) failState = JSON.parse(raw) || failState;
  }catch(e){}
  const nowMs = Date.now();
  if(failState.lockedUntil && nowMs < Number(failState.lockedUntil)){
    verifyPassword(password, dummyPasswordHash_());
    const mins = Math.max(1, Math.ceil((Number(failState.lockedUntil) - nowMs) / 60000));
    return jsonResponse({success:false,error:'登入失敗次數過多，請於 ' + mins + ' 分鐘後再試，或使用「忘記密碼」重設'});
  }
  if(failState.lockedUntil && nowMs >= Number(failState.lockedUntil)){
    failState = {count: 0, lockedUntil: 0};
  }
  const sheet=getSheet().getSheetByName('Users'); const data=sheet.getDataRange().getValues();
  let matchedRow = -1, storedHash = '';
  for(let i=1;i<data.length;i++){
    if(isLegacySuperRow_(data[i])) continue; // 舊版殘留 super_admin 列不可作為登入身分（保留不刪）
    if(!isActiveStatus(data[i][11])) continue;
    const rowY=normalizeScoutId(data[i][0]); const rowE=normalizeEmail(data[i][2]);
    if(rowY===normScoutId || (rowE && rowE===normalizeEmail(user.email)) || rowY===normalizeScoutId(loginId)){
      matchedRow = i;
      storedHash = String(data[i][4]||'').trim();
      break;
    }
  }
  if(matchedRow < 0 || !storedHash){
    verifyPassword(password, dummyPasswordHash_());
    return jsonResponse({success:false,error:GENERIC_ERR});
  }
  if(verifyPassword(password, storedHash)){
    try{ props.deleteProperty(failKey); }catch(e){}
    let currentHash = storedHash;
    // A3 舊帳透明升級：成功登入後自動改寫為本版雜湊（原密碼不變）。
    // 舊版 64-hex SHA-256 及舊 pbkdf2$120000$ 都會收斂到本版 pbkdf2$10000$，
    // 令下一次登入唔使再等 20–40 秒（見 PBKDF2_ITERATIONS 註解）。
    if(passwordHashNeedsRehash_(storedHash)){
      currentHash = hashPasswordV2(password);
      try{ sheet.getRange(matchedRow+1, 5).setValue(currentHash); }catch(e){}
    }
    const token=createToken(user.scoutId);
    sheet.getRange(matchedRow+1,11).setValue(now());
    // 強制改密：旗標為 TRUE，或密碼仍是預設值（讀取時判斷；不寫入用戶資料）。
    // 預設密碼判斷改為直接比較輸入密碼（上面已驗證成功，兩者等價），唔再額外跑一次 KDF。
    const force=(sheet.getLastColumn()>=FORCE_CHANGE_COL && (data[matchedRow][FORCE_CHANGE_COL-1]===true || String(data[matchedRow][FORCE_CHANGE_COL-1]).toUpperCase()==='TRUE'))
      || isDefaultPasswordHash_(currentHash)
      || String(password)===String(ADMIN_PASS);
    return jsonResponse({success:true,token:token,user:withLegacyScoutId_(user),force_change_password:force});
  }
  const nextCount = Number(failState.count || 0) + 1;
  if(nextCount >= LOGIN_LOCK_FAILS){
    const until = nowMs + LOGIN_LOCK_MS;
    try{ props.setProperty(failKey, JSON.stringify({count: nextCount, lockedUntil: until})); }catch(e){}
    writeAudit(user.scoutId, 'login_locked', user.scoutId, '連續 ' + nextCount + ' 次密碼錯誤，鎖定 15 分鐘');
    return jsonResponse({success:false,error:'登入失敗次數過多，請於 15 分鐘後再試，或使用「忘記密碼」重設'});
  }
  try{ props.setProperty(failKey, JSON.stringify({count: nextCount, lockedUntil: 0})); }catch(e){}
  return jsonResponse({success:false,error:GENERIC_ERR});
}
function handleResetPassword(targetScoutId,managerRef,newPassword){
  if(isSuperAdminId(targetScoutId)) return jsonResponse({success:false,error:'此為系統保留帳號，不能重設密碼'});
  targetScoutId=normalizeScoutId(targetScoutId);
  if(!targetScoutId) return jsonResponse({success:false,error:'請提供 SCOUT ID'});
  // 只接受由已驗證 session（doPost）或已驗簽上游請求（handleSignedRequest）傳入的 manager 物件（含 role）；
  // 絕不可單憑自報 scoutId 字串反查本地帳號冒充更高權限。
  const manager=(managerRef && typeof managerRef==='object' && managerRef.role) ? managerRef : null;
  if(!manager || getRoleLevel(manager.role)<40) return jsonResponse({success:false,error:'未授權'});
  const actorScoutId = String(manager.scoutId || '');
  if(actorScoutId && normalizeScoutId(actorScoutId)===targetScoutId){
    return jsonResponse({success:false,error:'請使用「更改密碼」修改自己的密碼'});
  }
  const target=getUser(targetScoutId) || findUsersAccountByScoutId(targetScoutId) || findRosterAccountByScoutId(targetScoutId);
  if(!target) return jsonResponse({success:false,error:'找不到成員'});
  const targetRole=target.role||'member';
  if(targetRole==='super_admin' || isSuperAdminId(target.scoutId)){
    return jsonResponse({success:false,error:'此為系統保留帳號，不能重設密碼'});
  }
  if(!canManageUser(manager, targetRole)){
    return jsonResponse({success:false,error:'權限不足，不能重設同級或更高角色帳號的密碼'});
  }
  const temp=String(newPassword||'').trim() || DEFAULT_TEMP_PASSWORD;
  if(temp.length<MIN_PASSWORD_LEN) return jsonResponse({success:false,error:'新密碼至少 '+MIN_PASSWORD_LEN+' 位'});
  if(temp.length>32) return jsonResponse({success:false,error:'新密碼不可超過32位'});
  const sh=getSheet().getSheetByName('Users');
  if(sh){
    const data=sh.getDataRange().getValues();
    for(let i=1;i<data.length;i++){
      if(isLegacySuperRow_(data[i])) continue;
      if(normalizeScoutId(data[i][0])===targetScoutId){
        sh.getRange(i+1,5).setValue(hashPasswordV2(temp));
        if(sh.getLastColumn()>=12) sh.getRange(i+1,12).setValue('active');
        afterPasswordReset_(sh, i+1, targetScoutId);
        writeAudit(actorScoutId,'reset_password',targetScoutId,'領袖設定新密碼');
        return jsonResponse({success:true,temp_password:temp,message:'密碼已更新，請親自告知該成員'});
      }
    }
  }
  const roster=findRosterAccountByScoutId(targetScoutId);
  if(!roster) return jsonResponse({success:false,error:'找不到成員'});
  const nowStr=now();
  appendUserRow({
    scoutId:targetScoutId, name:roster.name, email:roster.email||'', role:'member',
    password_hash:hashPasswordV2(temp), branch:roster.squad||'', can_tick:false,
    auth_by:sheetActor(actorScoutId), auth_date:nowStr, created_at:nowStr, last_login:'',
    status:'active', allowed_badges:'', squad:roster.squad||'', squad_role:'member',
    force_change_password:true
  });
  clearLoginLock_(targetScoutId);
  destroyUserTokens(targetScoutId);
  writeAudit(actorScoutId,'reset_password',targetScoutId,'為成員名單補開登入並設定密碼');
  return jsonResponse({success:true,temp_password:temp,message:'已開登入並設定密碼，請親自告知該成員'});
}
function writeAudit(actor,action,target,detail){ const sh=getSheet().getSheetByName('操作紀錄'); if(sh) sh.appendRow([now(),sheetActor(actor),action,target,detail||'']); }
function handleAddServiceRecord(r,actor){ const sh=getSheet().getSheetByName('服務紀錄'); if(!sh)return jsonResponse({success:false,error:'Sheet not found'}); const id='SRV_'+Date.now(); sh.appendRow([id,r.scoutId,r.name||'',r.activity||'',r.date||'',Number(r.hours||0),r.place||'',r.detail||'',sheetActor(actor),'approved',r.note||'']); writeAudit(actor,'add_service',r.scoutId,r.activity||''); return jsonResponse({success:true,record_id:id}); }
function handleGetServiceRecords(scoutId){ const sh=getSheet().getSheetByName('服務紀錄'); const out=[]; if(sh){const d=sh.getDataRange().getValues();for(let i=1;i<d.length;i++)if(String(d[i][1])===String(scoutId))out.push({id:d[i][0],activity:d[i][3],date:formatDate(d[i][4]),hours:d[i][5],place:d[i][6],detail:d[i][7],status:d[i][9],note:d[i][10]});} return jsonResponse({success:true,records:out,totalHours:out.reduce((a,x)=>a+Number(x.hours||0),0)}); }
function handleGetApprovalHistory(){ const out=[]; ['Applications','待批完成'].forEach(n=>{const sh=getSheet().getSheetByName(n);if(!sh)return;const d=sh.getDataRange().getValues();for(let i=1;i<d.length;i++){if(n==='Applications' && d[i][6] && d[i][6].toString()!=='pending')out.push({type:'帳戶申請',id:d[i][0],scoutId:d[i][1],name:d[i][2],status:d[i][6],reviewer:d[i][8],date:d[i][9]});if(n==='待批完成' && d[i][7] && d[i][7].toString()!=='pending')out.push({type:'進度申請',id:d[i][0],scoutId:d[i][1],name:d[i][2],status:d[i][7],reviewer:d[i][9],date:d[i][10],item:d[i][4]});}});return jsonResponse({success:true,records:out}); }
function handleGetAuditLog(){ const sh=getSheet().getSheetByName('操作紀錄'); const out=[]; if(sh){const d=sh.getDataRange().getValues();for(let i=Math.max(1,d.length-200);i<d.length;i++)out.push(d[i]);} return jsonResponse({success:true,records:out}); }
function handleChangePassword(scoutId,oldP,newP,currentToken){
  newP = String(newP === undefined || newP === null ? '' : newP);
  oldP = String(oldP === undefined || oldP === null ? '' : oldP);
  if(newP.length<MIN_PASSWORD_LEN) return jsonResponse({success:false,error:'新密碼至少 '+MIN_PASSWORD_LEN+' 位'});
  if(newP.length>32) return jsonResponse({success:false,error:'新密碼不可超過32位'});
  if(newP===oldP) return jsonResponse({success:false,error:'新密碼不可與原密碼相同'});
  if(isSuperAdminId(scoutId)) return jsonResponse({success:false,error:'此帳號不可在此更改密碼'});
  const targetY = normalizeScoutId(scoutId);
  const sheet=getSheet().getSheetByName('Users'); const data=sheet.getDataRange().getValues();
  for(let i=1;i<data.length;i++){
    if(isLegacySuperRow_(data[i])) continue;
    if(normalizeScoutId(data[i][0])===targetY && isActiveStatus(data[i][11])){
      if(verifyPassword(oldP, String(data[i][4]||''))){
        sheet.getRange(i+1,5).setValue(hashPasswordV2(newP));
        ensureForceChangeCol(sheet);
        sheet.getRange(i+1,FORCE_CHANGE_COL).setValue(false);
        clearLoginLock_(targetY);
        destroyUserTokensExcept(targetY, currentToken);
        writeAudit(targetY, 'change_password', targetY, '用戶自行更改密碼（已踢走其他舊 session）');
        return jsonResponse({success:true});
      }
    }
  }
  return jsonResponse({success:false,error:'原密碼錯誤'});
}

// ======================================================
// 領袖以登記電郵自助重設密碼（第 2 條路徑；公開入口，嚴格反枚舉與限速）
// ======================================================
const PWD_RESET_COLS = {reset_id:0,scoutId:1,email:2,code_hash:3,created_ms:4,expires_ms:5,attempts:6,status:7,used_at:8};
const PWD_RESET_TTL_MS = 15 * 60 * 1000;
const PWD_RESET_MAX_ATTEMPTS = 5;
const PWD_RESET_MAX_PER_EMAIL = 3;
const PWD_RESET_EMAIL_WINDOW_MS = 30 * 60 * 1000;
const PWD_RESET_MAX_GLOBAL = 30;
const PWD_RESET_GLOBAL_WINDOW_MS = 60 * 60 * 1000;
const PWD_RESET_KEEP_MS = 24 * 60 * 60 * 1000;
const PWD_RESET_MAIL_FLAG = 'PWD_RESET_MAIL_ERROR';
const PWD_RESET_NEUTRAL_MSG = '若此帳號已登記電郵，重設碼已發送到登記電郵（15 分鐘內有效）';

function normalizeResetEmail_(v){ return String(v===undefined||v===null?'':v).trim().toLowerCase().substring(0,120); }
function normalizeResetCode_(v){ return String(v===undefined||v===null?'':v).toUpperCase().replace(/[^0-9A-Z]/g,'').substring(0,16); }
// 電郵寫入工作表前擋掉 = + - @ 開頭，避免儲存格變成算式。
function validResetEmail_(email){
  return !!email && email.length<=120 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) && !/^[=+\-@]/.test(email);
}
// 以 SCOUT ID 或登記電郵查找啟用中帳戶（跳過舊版殘留 super_admin 列與系統保留帳號）
function findResetUser_(loginId){
  const v = String(loginId || '').trim();
  if(!v || isSuperAdminId(v)) return null;
  const sh = getSheet().getSheetByName('Users');
  if(!sh) return null;
  const data = sh.getDataRange().getValues();
  const isEmailInput = v.indexOf('@') >= 0;
  const normY = isEmailInput ? '' : normalizeScoutId(v);
  const normE = normalizeResetEmail_(v);
  for(let i = 1; i < data.length; i++){
    if(isLegacySuperRow_(data[i])) continue;
    if(!isActiveStatus(data[i][11])) continue;
    const y = normalizeScoutId(data[i][0]);
    const em = String(data[i][2] || '').trim();
    const match = isEmailInput
      ? (em.toLowerCase() === normE)
      : ((normY && y === normY) || (em && em.toLowerCase() === normE));
    if(match){
      return {
        rowIndex: i + 1,
        scoutId: y,
        email: em,
        role: String(data[i][3] || ''),
        status: String(data[i][11] || ''),
        hasPassword: !!String(data[i][4] || '').trim()
      };
    }
  }
  return null;
}
function findResetUserByScoutId_(scoutId){
  return findResetUser_(String(scoutId || ''));
}
function isDeliverableResetEmail_(email){
  const norm = normalizeResetEmail_(email);
  return validResetEmail_(norm) && norm !== normalizeResetEmail_(ADMIN_EMAIL);
}
// 限速／查表 key：有可寄信登記電郵就用電郵，否則用輸入本身（加 scoutId: 前綴避免撞到電郵格式）
function resolveResetKey_(loginId){
  const u = findResetUser_(loginId);
  if(u && isDeliverableResetEmail_(u.email)) return normalizeResetEmail_(u.email);
  const v = normalizeResetEmail_(loginId);
  if(v.indexOf('@') >= 0) return v;
  const ny = normalizeScoutId(loginId);
  return 'scoutId:' + (ny || v);
}
function getPasswordResetSheet(){
  const ss = getSheet();
  if(!ss) return null;
  let sh = ss.getSheetByName(PWD_RESET_SHEET);
  if(!sh){
    // 向下兼容舊旅團 Sheet：未執行 initializeSheets() 亦會在首次使用「忘記密碼」時自動補建空白表，不改動既有資料
    sh = ss.insertSheet(PWD_RESET_SHEET);
    sh.appendRow(PWD_RESET_HEADERS);
    sh.getRange(1, 1, 1, PWD_RESET_HEADERS.length).setFontWeight('bold').setBackground('#8B0000').setFontColor('#FFFFFF');
    sh.setFrozenRows(1);
    return sh;
  }
  if(sh.getLastRow() === 0){
    sh.appendRow(PWD_RESET_HEADERS);
    sh.getRange(1, 1, 1, PWD_RESET_HEADERS.length).setFontWeight('bold').setBackground('#8B0000').setFontColor('#FFFFFF');
    sh.setFrozenRows(1);
    return sh;
  }
  // 只補齊缺失表頭欄，絕不覆蓋或刪除既有欄位與資料
  const lastCol = Math.max(sh.getLastColumn(), 1);
  const existing = sh.getRange(1, 1, 1, lastCol).getValues()[0].map(function(h){ return String(h || '').trim().toLowerCase(); });
  for(let i = 0; i < PWD_RESET_HEADERS.length; i++){
    // 舊表可能仍然用 ymis／YMIS 做同一欄：唔可以再加一個 scout_id 空欄
    if(isScoutIdHeader_(PWD_RESET_HEADERS[i]) && existing.some(isScoutIdHeader_)) continue;
    if(existing.indexOf(PWD_RESET_HEADERS[i]) < 0){
      const nextCol = sh.getLastColumn() + 1;
      sh.getRange(1, nextCol).setValue(PWD_RESET_HEADERS[i]);
    }
  }
  return sh;
}
function passwordResetTable_(){
  const sheet = getPasswordResetSheet();
  if(!sheet) return null;
  const data = sheet.getDataRange().getValues();
  const headers = (data[0] || []).map(function(h){ return String(h === undefined || h === null ? '' : h).trim().toLowerCase(); });
  const col = {};
  Object.keys(PWD_RESET_COLS).forEach(function(k){
    const i = headers.indexOf(k);
    col[k] = i >= 0 ? i : PWD_RESET_COLS[k];
  });
  const rows = [];
  for(let r = 1; r < data.length; r++){
    const d = data[r];
    rows.push({
      rowIndex: r + 1,
      reset_id: String(d[col.reset_id] || ''),
      scoutId: String(d[col.scoutId] || ''),
      email: String(d[col.email] || '').toLowerCase(),
      code_hash: String(d[col.code_hash] || ''),
      created_ms: Number(d[col.created_ms] || 0),
      expires_ms: Number(d[col.expires_ms] || 0),
      attempts: Number(d[col.attempts] || 0),
      status: String(d[col.status] || ''),
      used_at: String(d[col.used_at] || '')
    });
  }
  return {sheet: sheet, col: col, data: data, rows: rows};
}
function passwordResetSetCell_(t, row, name, value){
  t.sheet.getRange(row.rowIndex, t.col[name] + 1).setValue(value);
  row[name] = value;
}
function passwordResetRateLimit_(t, key, nowMs){
  let perKey = 0, globalCount = 0;
  for(let i = 0; i < t.rows.length; i++){
    const r = t.rows[i];
    if(r.created_ms > nowMs - PWD_RESET_GLOBAL_WINDOW_MS) globalCount++;
    if(r.email === key && r.created_ms > nowMs - PWD_RESET_EMAIL_WINDOW_MS) perKey++;
  }
  if(perKey >= PWD_RESET_MAX_PER_EMAIL || globalCount >= PWD_RESET_MAX_GLOBAL){
    return '請求過於頻密，請稍後再試（約 30 分鐘後）';
  }
  return '';
}
function prunePasswordResets_(t, nowMs){
  let deleted = false;
  for(let i = t.data.length - 1; i >= 1; i--){
    const r = t.rows[i - 1];
    if(!r) continue;
    if(r.created_ms && r.created_ms < nowMs - PWD_RESET_KEEP_MS){
      t.sheet.deleteRow(i + 1);
      deleted = true;
    }
  }
  return deleted;
}
function generateResetCode_(){
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const raw = (Utilities.getUuid() + Utilities.getUuid()).replace(/-/g, '');
  let out = '';
  for(let i = 0; i < 8; i++){
    const byteVal = parseInt(raw.substr(i * 2, 2), 16) ^ Math.floor(Math.random() * 256);
    out += alphabet[byteVal % alphabet.length];
  }
  return out;
}
function sendPasswordResetEmail_(email, code){
  const display = code.substring(0, 4) + '-' + code.substring(4);
  const subject = '【童軍進度追蹤】忘記密碼重設碼 / Password reset code';
  const bodyText = [
    '童軍進度追蹤系統',
    '',
    '我們收到「忘記密碼」申請。請回到登入頁按「忘記密碼？」，輸入以下 8 位重設碼並設定新密碼（4–32 位）。',
    'We received a "Forgot password" request. Return to the sign-in page, open "Forgot password?", enter the 8-character code below, and set a new password (4–32 characters).',
    '',
    '重設碼 / Reset code：' + display,
    '有效時間 / Valid for：15 分鐘 / 15 minutes（不分大小寫 / case-insensitive）',
    '',
    '如非你本人申請，請忽略此電郵，你的密碼不會改變；切勿將重設碼轉發給任何人。',
    'If you did not request this, ignore this email and never share the code.',
    '',
    '收不到或已過期？可重新索取新碼（舊碼會即時作廢），或請旅團領袖在「用戶管理」協助重設密碼。',
    'Did not receive it or expired? Request a new code, or ask your troop leader to reset it in User Management.',
    '',
    '（此電郵由旅團 Google Apps Script 自動發出，請勿回覆 / Do not reply）'
  ].join('\n');
  MailApp.sendEmail(email, subject, bodyText);
}
// 公開重設入口：嚴格忽略任何傳入的 token、role、on_behalf、sig 等自報身分欄位。
function handleRequestPasswordReset(body){
  body = body || {};
  const loginId = String(body.login_id || body.identifier || body.email || body.scoutId || '').trim().substring(0, 120);
  if(!loginId) return jsonResponse({success: false, error: '請填寫童軍編號（SCOUT ID）或登記電郵'});
  if(loginId.indexOf('@') >= 0 && !validResetEmail_(normalizeResetEmail_(loginId))){
    return jsonResponse({success: false, error: '請輸入有效的登記電郵 / Please enter a valid email'});
  }
  const nowMs = Date.now();
  const lock = LockService.getScriptLock();
  if(!lock.tryLock(8000)) return jsonResponse({success: false, error: '系統繁忙，請稍後再試'});
  try{
    let t = passwordResetTable_();
    if(!t) return jsonResponse({success: false, error: '系統尚未初始化'});
    if(prunePasswordResets_(t, nowMs)) t = passwordResetTable_();
    const key = resolveResetKey_(loginId);
    const rate = passwordResetRateLimit_(t, key, nowMs);
    if(rate) return jsonResponse({success: false, error: rate});
    // 新申請一律作廢同一 key 先前未用的重設碼：同一時間最多只有一組有效碼
    for(let i = 0; i < t.rows.length; i++){
      const r = t.rows[i];
      if(r.email === key && r.status === 'pending') passwordResetSetCell_(t, r, 'status', 'superseded');
    }
    const user = findResetUser_(loginId);
    const email = user ? normalizeResetEmail_(user.email) : '';
    const eligible = !!user && isDeliverableResetEmail_(email) && user.hasPassword && user.role !== 'super_admin' && !isSuperAdminId(user.scoutId);
    const code = eligible ? generateResetCode_() : '';
    const resetId = 'PWR_' + nowMs + '_' + Utilities.getUuid().replace(/-/g, '').substring(0, 8);
    if(!eligible){
      // 對無帳號／無登記電郵／預設管理員同樣寫入限速列並跑一次 dummy KDF，杜絕回應與時序枚舉
      verifyPassword('dummy-reset-check', dummyPasswordHash_());
      t.sheet.appendRow([resetId, '', key, '', nowMs, nowMs + PWD_RESET_TTL_MS, 0, 'no_account', '']);
      return jsonResponse({success: true, message: PWD_RESET_NEUTRAL_MSG});
    }
    let sentOk = false;
    try{
      sendPasswordResetEmail_(email, code);
      sentOk = true;
      try{ linkProps().deleteProperty(PWD_RESET_MAIL_FLAG); }catch(e2){}
    }catch(e){
      Logger.log('password reset email failed: ' + e);
      try{ linkProps().setProperty(PWD_RESET_MAIL_FLAG, String(nowMs)); }catch(e2){}
      writeAudit('system', 'password_reset_mail_failed', user.scoutId, '重設碼寄信失敗（請在 Apps Script 執行 testPasswordResetMail 授權 MailApp）');
    }
    if(sentOk){
      // 工作表只存重設碼的 SHA-256 雜湊，絕不儲存或回傳明文重設碼
      t.sheet.appendRow([resetId, String(user.scoutId), key, sha256Hex(code), nowMs, nowMs + PWD_RESET_TTL_MS, 0, 'pending', '']);
      writeAudit(user.scoutId, 'password_reset_requested', user.scoutId, '已發送電郵重設碼（15 分鐘有效）');
    } else {
      t.sheet.appendRow([resetId, String(user.scoutId), key, '', nowMs, nowMs + PWD_RESET_TTL_MS, 0, 'mail_failed', '']);
    }
    // 無論帳號是否存在或 MailApp 寄信是否成功，一律回傳完全相同的中性訊息
    return jsonResponse({success: true, message: PWD_RESET_NEUTRAL_MSG});
  }finally{
    try{ lock.releaseLock(); }catch(e){}
  }
}
// 公開確認重設入口：嚴格忽略任何傳入的 token、role、on_behalf、sig 等自報身分欄位。
function handleConfirmPasswordReset(body){
  body = body || {};
  const loginId = String(body.login_id || body.identifier || body.email || body.scoutId || '').trim().substring(0, 120);
  const code = normalizeResetCode_(body.code);
  const newPw = String(body.new_password === undefined || body.new_password === null ? '' : body.new_password);
  const generic = '重設碼不正確或已過期，請重新索取重設碼';
  if(!loginId || code.length !== 8) return jsonResponse({success: false, error: generic});
  if(!newPw || newPw.length < MIN_PASSWORD_LEN) return jsonResponse({success: false, error: '新密碼至少 ' + MIN_PASSWORD_LEN + ' 位'});
  if(newPw.length > 32) return jsonResponse({success: false, error: '新密碼不可超過32位'});
  const nowMs = Date.now();
  const lock = LockService.getScriptLock();
  if(!lock.tryLock(8000)) return jsonResponse({success: false, error: '系統繁忙，請稍後再試'});
  try{
    const t = passwordResetTable_();
    if(!t) return jsonResponse({success: false, error: '系統尚未初始化'});
    const key = resolveResetKey_(loginId);
    let target = null;
    for(let i = 0; i < t.rows.length; i++){
      const r = t.rows[i];
      if(r.email !== key || r.status !== 'pending' || !r.code_hash) continue;
      if(r.expires_ms <= nowMs){
        passwordResetSetCell_(t, r, 'status', 'expired');
        continue;
      }
      if(!target || r.created_ms > target.created_ms) target = r;
    }
    if(!target){
      verifyPassword(newPw, dummyPasswordHash_());
      return jsonResponse({success: false, error: generic});
    }
    if(target.attempts >= PWD_RESET_MAX_ATTEMPTS){
      passwordResetSetCell_(t, target, 'status', 'locked');
      verifyPassword(newPw, dummyPasswordHash_());
      return jsonResponse({success: false, error: generic});
    }
    if(!safeEqualText(sha256Hex(code), target.code_hash)){
      const nextAttempts = target.attempts + 1;
      passwordResetSetCell_(t, target, 'attempts', nextAttempts);
      if(nextAttempts >= PWD_RESET_MAX_ATTEMPTS){
        passwordResetSetCell_(t, target, 'status', 'locked');
        writeAudit('system', 'password_reset_code_locked', target.scoutId, '重設碼連續輸錯 ' + nextAttempts + ' 次已作廢');
      }
      verifyPassword(newPw, dummyPasswordHash_());
      return jsonResponse({success: false, error: generic});
    }
    // 重設碼正確後再次核對帳戶最新狀態（防止期間被停用、改電郵或保留帳號）
    const u = findResetUserByScoutId_(target.scoutId);
    if(!u || !u.hasPassword || u.role === 'super_admin' || isSuperAdminId(u.scoutId) || !isDeliverableResetEmail_(u.email) || normalizeResetEmail_(u.email) !== key){
      passwordResetSetCell_(t, target, 'status', 'void');
      return jsonResponse({success: false, error: generic});
    }
    const uSheet = getSheet().getSheetByName('Users');
    uSheet.getRange(u.rowIndex, 5).setValue(hashPasswordV2(newPw));
    ensureForceChangeCol(uSheet);
    uSheet.getRange(u.rowIndex, FORCE_CHANGE_COL).setValue(false);
    passwordResetSetCell_(t, target, 'status', 'used');
    passwordResetSetCell_(t, target, 'used_at', now());
    for(let i = 0; i < t.rows.length; i++){
      const r = t.rows[i];
      if(r !== target && (r.email === key || r.scoutId === target.scoutId) && r.status === 'pending'){
        passwordResetSetCell_(t, r, 'status', 'superseded');
      }
    }
    clearLoginLock_(target.scoutId);
    destroyUserTokens(target.scoutId);
    writeAudit('system', 'password_reset_by_email', target.scoutId, '以登記電郵重設碼自助重設密碼（不記錄重設碼／密碼）');
    return jsonResponse({success: true, message: '密碼已重設，請用新密碼登入'});
  }finally{
    try{ lock.releaseLock(); }catch(e){}
  }
}
// 旅團管理員更新 Code.gs 後在 Apps Script 編輯器執行一次，觸發 Google 授權「傳送電郵」（MailApp）範圍並寄出測試信給自己。
// 不寫入任何工作表、不改動任何帳號資料。
function testPasswordResetMail(){
  const me = String(Session.getActiveUser().getEmail() || '').trim();
  if(!me) throw new Error('找不到執行者電郵，請在試算表的 Apps Script 編輯器執行');
  MailApp.sendEmail(me, '【童軍進度追蹤】忘記密碼發信測試',
    '此測試電郵確認本旅團 Apps Script 已取得「傳送電郵」授權，「忘記密碼」重設碼可以正常寄出。\n請勿回覆。');
  try{ linkProps().deleteProperty(PWD_RESET_MAIL_FLAG); }catch(e){}
  return '測試電郵已寄出至 ' + me;
}
function handleApply(scoutId,name,email,role,branch){
  scoutId=normalizeScoutId(scoutId); name=safeSheetText(name,100);
  email=String(email||'').trim().substring(0,160); branch=safeSheetText(branch,100);
  role=String(role||'member').trim()||'member';
  if(APPLY_ROLES.indexOf(role)<0) return jsonResponse({success:false,error:'無效的申請角色'});
  if(!name) return jsonResponse({success:false,error:'請填寫姓名'});
  if(role==='member'){
    if(!/^\d{10}$/.test(scoutId)) return jsonResponse({success:false,error:'成員需 10位 SCOUT ID'});
  }else{
    // 領袖申請忽略傳入 SCOUT ID，批准時編配內部 L 編號。
    scoutId='';
    if(!email) return jsonResponse({success:false,error:'領袖申請必須填寫聯絡電郵'});
  }
  if(email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return jsonResponse({success:false,error:'Email 格式不正確'});
  const uniqApply=uniquenessError(scoutId,email,{});
  if(uniqApply) return jsonResponse({success:false,error:uniqApply});
  const sheet=getSheet().getSheetByName('Applications');
  if(!sheet) return jsonResponse({success:false,error:'Applications 工作表不存在，請先執行 initializeSheets()'});
  sheet.appendRow(['APP_'+Date.now(),scoutId,name,email,role,branch||'','pending',now(),'','','']);
  return jsonResponse({success:true,message:'申請已提交，請等待領袖在前端審批'});
}
function handleGetApplications(){
  const sheet=getSheet().getSheetByName('Applications'); const apps=[];
  if(!sheet) return jsonResponse({success:true,applications:apps});
  const data=sheet.getDataRange().getValues();
  for(let i=1;i<data.length;i++){ if(data[i][6].toString()==='pending'){ apps.push({app_id:data[i][0].toString(),scoutId:data[i][1]?data[i][1].toString():'',name:data[i][2].toString(),email:data[i][3]?data[i][3].toString():'',requested_role:(data[i][4]||'member').toString()||'member',branch:data[i][5]?data[i][5].toString():'',applied_at:data[i][7]?formatDate(data[i][7]):''}); } }
  return jsonResponse({success:true,applications:apps});
}
function handleReviewApplication(appId,decision,note,manager,tempPassword){
  // 審批者不能設定要求的角色時退回 member。
  if(decision!=='approved' && decision!=='rejected') return jsonResponse({success:false,error:'無效決定'});
  const sheet=getSheet().getSheetByName('Applications');
  if(!sheet) return jsonResponse({success:false,error:'找不到 Applications 工作表'});
  const data=sheet.getDataRange().getValues();
  let rowIndex=-1, appData=null;
  for(let i=1;i<data.length;i++){ if(String(data[i][0])===String(appId)){ rowIndex=i+1; appData=data[i]; break; } }
  if(!appData || String(appData[6])!=='pending') return jsonResponse({success:false,error:'找不到待審批申請'});
  const reviewerScoutId=(manager && manager.scoutId)?String(manager.scoutId):String(manager||'');
  if(decision==='rejected'){
    sheet.getRange(rowIndex,7).setValue('rejected');
    sheet.getRange(rowIndex,9).setValue(sheetActor(reviewerScoutId));
    sheet.getRange(rowIndex,10).setValue(now());
    sheet.getRange(rowIndex,11).setValue(note||'');
    writeAudit(reviewerScoutId,'reject_application',String(appData[1]),String(appId));
    return jsonResponse({success:true,message:'已拒絕申請'});
  }
  const requestedRole=String(appData[4]||'member');
  const finalRole=(APPLY_ROLES.indexOf(requestedRole)>=0 && canManageUser(manager,requestedRole))?requestedRole:'member';
  let scoutId=String(appData[1]||'').trim();
  const appName=String(appData[2]||'');
  const appEmail=String(appData[3]||'').trim();
  const branchVal=safeSheetText(appData[5],100);
  // 領袖申請即使退回 member 仍須編配 L 編號，避免空 SCOUT ID 卡住批准。
  if(!scoutId){ scoutId=generateLeaderId(); }
  // 批准時：Users 表（含停用）不可重覆；若只在成員名單則掛上登入帳號，不重開另一戶
  const uniq=uniquenessError(scoutId,appEmail,{checkRoster:false, checkPending:true, excludeAppId:appId});
  if(uniq) return jsonResponse({success:false,error:uniq});
  const password=String(tempPassword||generateTemporaryPassword());
  const isLeaderFinal=(finalRole!=='member');
  // member：branch 欄沿用小隊（向後兼容舊申請）；leader：squad 留空，branch 存旅團／分支名稱
  const userBranch=branchVal;
  const userSquad=isLeaderFinal?'':branchVal;
  const uSheet=getSheet().getSheetByName('Users');
  if(!uSheet) return jsonResponse({success:false,error:'找不到 Users 工作表'});
  // 按表頭寫入（兼容 15／16 欄舊表；缺欄自動補上，確保首次登入強制更改密碼生效）
  let headers=uSheet.getRange(1,1,1,Math.max(uSheet.getLastColumn(),1)).getValues()[0].map(function(h){return String(h).trim();});
  ['allowed_badges','squad','squad_role','force_change_password'].forEach(function(h){
    if(headers.indexOf(h)<0){ uSheet.getRange(1,headers.length+1).setValue(h); headers.push(h); }
  });
  const row=new Array(headers.length).fill('');
  function set(n,v){ const c=headerIndexOf_(headers,n); if(c>=0) row[c]=v; }
  const nowStr=now();
  set('scoutId',scoutId); set('name',appName); set('email',appEmail); set('role',finalRole);
  set('password_hash',hashPassword(password)); set('branch',userBranch);
  set('can_tick',isLeaderFinal); set('auth_by',sheetActor(reviewerScoutId)); set('auth_date',nowStr);
  set('created_at',nowStr); set('last_login',''); set('status','active');
  set('allowed_badges',isLeaderFinal?'*':''); set('squad',userSquad); set('squad_role','member');
  set('force_change_password',true);
  uSheet.appendRow(row);
  ensureRosterRow(scoutId,appName,appEmail,userSquad);
  sheet.getRange(rowIndex,7).setValue('approved');
  sheet.getRange(rowIndex,9).setValue(sheetActor(reviewerScoutId));
  sheet.getRange(rowIndex,10).setValue(nowStr);
  sheet.getRange(rowIndex,11).setValue(note||'');
  writeAudit(reviewerScoutId,'approve_application',scoutId,String(appId)+' → '+finalRole);
  return jsonResponse({success:true,message:'已批准並建立帳戶',temp_password:password,final_role:finalRole,scoutId:scoutId});
}
function handleUpdateUserRole(targetScoutId,newRole,canTick,managerScoutId, allowedBadges, squad, squadRole){
  const manager=getUser(managerScoutId);
  if(!manager) return jsonResponse({success:false,error:'找不到管理員'});
  if(newRole!==undefined && (typeof newRole!=='string' || VALID_ROLES.indexOf(newRole)<0)) return jsonResponse({success:false,error:'無效角色：'+String(newRole)});
  if(canTick!==undefined && typeof canTick!=='boolean' && canTick!=='TRUE' && canTick!=='FALSE' && canTick!=='true' && canTick!=='false') return jsonResponse({success:false,error:'無效勾選權限'});
  if(allowedBadges!==undefined && typeof allowedBadges!=='string') return jsonResponse({success:false,error:'無效獎章權限'});
  if(newRole!==undefined && !canManageRole(manager.role,newRole)) return jsonResponse({success:false,error:'權限不足，你的等級不可設定此角色'});
  const targetUser=getUser(targetScoutId);
  if(targetUser && !canManageRole(manager.role,targetUser.role)) return jsonResponse({success:false,error:'權限不足，你的等級不可管理此用戶'});
  if(newRole==='group_leader'){
    const cur=findActiveGroupLeader(targetScoutId);
    if(cur) return jsonResponse({success:false,error:gslLockMsg(cur.name)});
  }
  targetScoutId=normalizeScoutId(targetScoutId);
  const sheet=getSheet().getSheetByName('Users');
  if(sheet){
    const data=sheet.getDataRange().getValues();
    for(let i=1;i<data.length;i++){
      if(normalizeScoutId(data[i][0])===targetScoutId && isActiveStatus(data[i][11])){
        if(newRole) sheet.getRange(i+1,4).setValue(newRole);
        if(canTick!==undefined) sheet.getRange(i+1,7).setValue(canTick===true||canTick==='TRUE'||canTick==='true');
        sheet.getRange(i+1,8).setValue(sheetActor(managerScoutId));
        sheet.getRange(i+1,9).setValue(now());
        if(sheet.getLastColumn()>=14 && squad!==undefined) sheet.getRange(i+1,14).setValue(squad||'');
        if(sheet.getLastColumn()>=15 && squadRole!==undefined) sheet.getRange(i+1,15).setValue(squadRole||'member');
        if(sheet.getLastColumn()>=13){
          if(allowedBadges!==undefined && allowedBadges!==null){
            sheet.getRange(i+1,13).setValue(allowedBadges);
          }
        }
        if(squad!==undefined) syncRosterRow(targetScoutId,{squad:squad||''});
        return jsonResponse({success:true,role:newRole===undefined?String(data[i][3]||'member'):newRole,can_tick:canTick===undefined?(data[i][6]===true||data[i][6]==='TRUE'):(canTick===true||canTick==='TRUE'||canTick==='true')});
      }
    }
  }
  const roster=findRosterAccountByScoutId(targetScoutId);
  if(!roster) return jsonResponse({success:false,error:'找不到用戶'});
  const nowStr=now();
  const finalRole=newRole||'member';
  appendUserRow({
    scoutId:targetScoutId, name:roster.name, email:roster.email||'', role:finalRole,
    password_hash:'', branch:squad!==undefined?squad:(roster.squad||''),
    can_tick:canTick===true||canTick==='TRUE'||canTick==='true',
    auth_by:sheetActor(managerScoutId), auth_date:nowStr, created_at:nowStr, last_login:'',
    status:'active', allowed_badges:allowedBadges===undefined?'':allowedBadges,
    squad:squad!==undefined?squad:(roster.squad||''), squad_role:squadRole||'member',
    force_change_password:true
  });
  if(squad!==undefined) syncRosterRow(targetScoutId,{squad:squad||''});
  return jsonResponse({success:true,role:finalRole,can_tick:canTick===true||canTick==='TRUE'||canTick==='true'});
}
function handleUpdateConfig(key,value,scoutId){
  const sheet=getSheet().getSheetByName('SystemConfig'); const data=sheet.getDataRange().getValues();
  for(let i=1;i<data.length;i++){ if(data[i][0]===key){ sheet.getRange(i+1,2).setValue(value); sheet.getRange(i+1,3).setValue(now()); sheet.getRange(i+1,4).setValue(sheetActor(scoutId)); return jsonResponse({success:true}); } }
  sheet.appendRow([key,value,now(),sheetActor(scoutId)]); return jsonResponse({success:true});
}
function handleGetConfig(){
  const sheet=getSheet().getSheetByName('SystemConfig');
  const cfg={};
  if(sheet){
    const data=sheet.getDataRange().getValues();
    for(let i=1;i<data.length;i++){
      if(data[i][0]) cfg[data[i][0].toString()]=data[i][1]?data[i][1].toString():'';
    }
  }
  if(!cfg['allow_member_view_others']) cfg['allow_member_view_others']='false';
  if(!cfg['member_progress_scope']) cfg['member_progress_scope']='private';
  if(!cfg['allow_squad_comparison']) cfg['allow_squad_comparison']='false';
  return jsonResponse({success:true,config:cfg});
}
function getMembers(){
  const mSheet=getSheet().getSheetByName('成員名單'); const members=[]; const seen={};
  if(mSheet){ const data=mSheet.getDataRange().getValues(); for(let i=1;i<data.length;i++){ if(data[i][0]){ const y=normalizeScoutId(data[i][0]); if(!y || isSuperAdminId(y)) continue; seen[y]=true; members.push(withLegacyScoutId_({scoutId:y,name:data[i][1]?data[i][1].toString():'',email:data[i][4]?String(data[i][4]):'',squad:data[i][5]?data[i][5].toString():''})); } } }
  const uSheet=getSheet().getSheetByName('Users'); if(uSheet){ const data=uSheet.getDataRange().getValues(); for(let i=1;i<data.length;i++){ const y=normalizeScoutId(data[i][0]); if(isActiveStatus(data[i][11]) && y && !isSuperAdminReserved(y)){ if(!seen[y]){ seen[y]=true; members.push(withLegacyScoutId_({scoutId:y,name:data[i][1]?data[i][1].toString():'',email:data[i][2]?String(data[i][2]):'',squad:data[i][13]?data[i][13].toString():''})); } } } }
  return members;
}
// 成員資料可見範圍一律由後端決定。前端 tab 只係 UI，唔可以當權限。
// 回傳 'troop' | 'squad' | 'squad_if_leader' | 'self' | 'children'
// 2026-12-06 私隱修補：以前只靠 index.html 過濾，直接打 API 就繞過（fail-closed：
// 冇設定＝只見自己；領袖／獲授權勾選者照舊見全旅）。
function memberVisibilityPolicy_(u){
  if(!u) return 'self';
  if(u.role==='parent') return 'children';
  if(canTickUser_(u) || getRoleLevel(u.role)>=40) return 'troop';   // 領袖／可勾選者照舊見全旅
  const sheet=getSheet().getSheetByName('SystemConfig');
  let allow='false', scope='private';
  if(sheet){
    const d=sheet.getDataRange().getValues();
    for(let i=1;i<d.length;i++){
      const k=String(d[i][0]||'');
      if(k==='allow_member_view_others') allow=String(d[i][1]||'').trim().toLowerCase();
      if(k==='member_progress_scope') scope=String(d[i][1]||'').trim().toLowerCase();
    }
  }
  if(allow!=='true') return 'self';        // 預設：只見自己
  if(scope==='team') return 'squad';
  if(scope==='team_leaders') return 'squad_if_leader';
  if(scope==='troop') return 'troop';
  return 'self';
}
// 小隊職務（與前端 index.html:3966 同一份定義）
function isSquadLeaderUser_(u){
  const r=String((u&&u.squad_role)||'').trim().toLowerCase();
  return ['隊長','副隊長','patrol_leader','patrol_assistant'].indexOf(r)>=0;
}
// getMembers／讀取面共用同一套可見範圍，避免「load 過咗、getMembers 照漏」。
function membersForUser_(u){
  const all=getMembers();
  if(!u) return [];
  const policy=memberVisibilityPolicy_(u);
  if(policy==='troop') return all;
  const myId=String(u.scoutId||'');
  if(policy==='squad' || policy==='squad_if_leader'){
    const me=getUser(myId)||u;
    const mySquad=String(me.squad||'');
    const leaderOk=(policy==='squad') || isSquadLeaderUser_(me);
    if(mySquad && leaderOk){
      return all.filter(function(m){ return String(m.scoutId)===myId || String(m.squad||'')===mySquad; });
    }
  }
  return all.filter(function(m){ return String(m.scoutId)===myId; });
}
function handleLoad(loadUser){
  const ss=getSheet();
  const pSheet=ss.getSheetByName('進度追蹤'); const progress={};
  if(pSheet){ const data=pSheet.getDataRange().getValues(); for(let i=1;i<data.length;i++){ const scoutId=data[i][0].toString(); if(!scoutId) continue; if(!progress[scoutId]) progress[scoutId]={}; progress[scoutId][data[i][1].toString()]={date:data[i][2]?formatDate(data[i][2]):'',confirmer:data[i][4]?data[i][4].toString():''}; } }
  const flat={}; for(const y in progress){ flat[y]={}; for(const k in progress[y]){ flat[y][k]=progress[y][k].date; } }
  let members=getMembers();
  const prSheet=ss.getSheetByName('待批完成'); const pending=[];
  if(prSheet){ const data=prSheet.getDataRange().getValues(); for(let i=1;i<data.length;i++){ if(data[i][7].toString()==='pending'){ pending.push({request_id:data[i][0].toString(),scoutId:data[i][1].toString(),name:data[i][2].toString(),item_id:data[i][3].toString(),item_name:data[i][4].toString(),requested_date:data[i][5]?formatDate(data[i][5]):'',evidence:data[i][6]?data[i][6].toString():'',status:'pending',created_at:data[i][8]?formatDate(data[i][8]):''}); } } }
  const oSheet=ss.getSheetByName('其他獎章'); const other={};
  if(oSheet){ const data=oSheet.getDataRange().getValues(); for(let i=1;i<data.length;i++){ const y=data[i][0].toString(); if(!y) continue; if(!other[y]) other[y]={}; other[y][data[i][1].toString()]={name:data[i][2]?data[i][2].toString():'',date:data[i][3]?formatDate(data[i][3]):'',cert:data[i][4]?data[i][4].toString():''}; } }
  const lSheet=ss.getSheetByName(LOG_SHEET_NAME);
  const lrSheet=ss.getSheetByName(LOG_REQ_SHEET_NAME);
  const isLogReviewer=canTickUser_(loadUser);
  const isParent=!!(loadUser && loadUser.role==='parent');
  let parentSet=null;
  if(isParent){
    parentSet={};
    (loadUser.children||[]).forEach(function(y){ parentSet[String(y)]=true; });
    const inSet=function(y){ return !!parentSet[String(y)]; };
    members=members.filter(function(m){ return inSet(m.scoutId); });
    for(const y in progress){ if(!inSet(y)) delete progress[y]; }
    for(const y in flat){ if(!inSet(y)) delete flat[y]; }
    for(let i=pending.length-1;i>=0;i--){ if(!inSet(pending[i].scoutId)) pending.splice(i,1); }
    for(const y in other){ if(!inSet(y)) delete other[y]; }
  }
  // 2026-12-06 私隱修補：普通成員只可見到 policy 範圍內的人。
  if(loadUser && loadUser.role!=='parent'){
    const policy=memberVisibilityPolicy_(loadUser);
    const myId=String(loadUser.scoutId||'');
    let inScope;
    if(policy==='troop'){
      inScope=function(){ return true; };
    } else if(policy==='squad' || policy==='squad_if_leader'){
      const me=getUser(myId)||loadUser;
      const mySquad=String(me.squad||'');
      const squadOk=!!mySquad;
      const leaderOk=(policy==='squad') || isSquadLeaderUser_(me);
      inScope=function(y,m){ return y===myId || (leaderOk && squadOk && String((m&&m.squad)||'')===mySquad); };
    } else {
      inScope=function(y){ return y===myId; };
    }
    members=members.filter(function(m){ return inScope(String(m.scoutId),m); });
    const keep={}; keep[myId]=true;
    members.forEach(function(m){ keep[String(m.scoutId)]=true; });
    for(const y in progress){ if(!keep[y]) delete progress[y]; }
    for(const y in flat){ if(!keep[y]) delete flat[y]; }
    for(const y in other){ if(!keep[y]) delete other[y]; }
    for(let i=pending.length-1;i>=0;i--){ if(!keep[String(pending[i].scoutId)]) pending.splice(i,1); }
  }
  // 未登入（apikey 載入）→ 不回傳待批申報；領袖 → 全部；團員 → 只見自己；家長 → 只見子女
  const logReqList=(lrSheet && loadUser) ? getLogRequestsList(isParent?null:(isLogReviewer?null:loadUser.scoutId), parentSet) : [];
  const logsViewerScoutId=loadUser?(isParent?null:(canTickUser_(loadUser)?null:loadUser.scoutId)):null;
  const gsInfo=gsVersionInfo_();
  return jsonResponse({success:true,me:loadUser&&loadUser.role!=='parent'?{scoutId:loadUser.scoutId,name:loadUser.name||'',role:loadUser.role,can_tick:loadUser.can_tick===true,allowed_badges:loadUser.allowed_badges||''}:null,members:members,progress:progress,flatProgress:flat,pendingRequests:pending,otherBadges:other,logs:getLogRecordsList(logsViewerScoutId, canTickUser_(loadUser), parentSet),logsSupported:!!lSheet,logRequests:logReqList,logRequestsSupported:!!lrSheet,view_as:isParent?'parent':(loadUser?loadUser.role:'anonymous'),gsVersion:gsInfo.gsVersion,gsReleaseDate:gsInfo.gsReleaseDate,initRequired:gsInfo.initRequired,initializedGsVersion:gsInfo.initializedGsVersion});
}
function handleSave(changes, confirmer){
  confirmer = sheetActor(confirmer);
  const sheet=getSheet().getSheetByName('進度追蹤'); if(!sheet) return jsonResponse({success:false,error:'Sheet not found'});
  let processed=0;
  changes.forEach(function(c){
    const data=sheet.getDataRange().getValues(); let found=false;
    const cConfirmer = sheetActor(confirmer || c.confirmer || '');
    for(let i=1;i<data.length;i++){
      if(data[i][0].toString()===c.scoutId && data[i][1].toString()===c.itemId){
        if(c.uncomplete){ sheet.deleteRow(i+1); } else { sheet.getRange(i+1,3).setValue(c.date); sheet.getRange(i+1,4).setValue(new Date()); sheet.getRange(i+1,5).setValue(cConfirmer); sheet.getRange(i+1,6).setValue(c.note||''); }
        found=true; processed++; break;
      }
    }
    if(!found && !c.uncomplete){
      sheet.appendRow([c.scoutId,c.itemId,c.date,new Date(),cConfirmer,c.note||'']);
      processed++;
    }
  });
  return jsonResponse({success:true,processed:processed});
}
function handleAddMember(scoutId,name,squad,squadRole){
  scoutId=normalizeScoutId(scoutId); name=String(name||'').trim(); squad=String(squad||'').trim();
  if(!/^\d{10}$/.test(scoutId)) return jsonResponse({success:false,error:'SCOUT ID 須為 10 位數字'});
  if(!name) return jsonResponse({success:false,error:'請填寫姓名'});
  const uniqMem=uniquenessError(scoutId,'',{});
  if(uniqMem) return jsonResponse({success:false,error:uniqMem});
  ensureRosterRow(scoutId,name,'',squad);
  const nowStr=now();
  appendUserRow({
    scoutId:scoutId, name:name, email:'', role:'member', password_hash:'',
    branch:squad, can_tick:false, auth_by:'add_member', auth_date:nowStr,
    created_at:nowStr, last_login:'', status:'active', allowed_badges:'',
    squad:squad, squad_role:squadRole||'member', force_change_password:true
  });
  return jsonResponse({success:true,scoutId:scoutId});
}

function handleAddUser(body,mgr){
  let scoutId=normalizeScoutId(body.scoutId);
  const name=(body.name||'').toString().trim();
  const role=(body.role||'member').toString().trim();
  const email=(body.email||'').toString().trim();
  const password=(body.password||DEFAULT_TEMP_PASSWORD).toString();
  const squad=(body.squad||'').toString().trim();
  const squadRole=(body.squad_role||'member').toString().trim();
  const canTick=body.can_tick===true||body.can_tick==='true'||body.can_tick==='TRUE';
  if(VALID_ROLES.indexOf(role)<0) return jsonResponse({success:false,error:'無效角色：'+role});
  if(!canManageUser(mgr,role)) return jsonResponse({success:false,error:'權限不足，你的等級不可開立此角色'});
  if(!scoutId && role!=='member'){
    if(!email) return jsonResponse({success:false,error:'領袖開戶必須填寫 Email（用作登入帳號）'});
    scoutId=generateLeaderId();
  }
  if(!/^(\d{10}|L\d+)$/.test(scoutId)) return jsonResponse({success:false,error:'SCOUT ID 須為 10 位數字（領袖可留空，會自動編配）'});
  if(!name) return jsonResponse({success:false,error:'請填寫姓名'});
  if(password && !role) return jsonResponse({success:false,error:'開立帳號需指定 role'});
  const uniqAdd=uniquenessError(scoutId,email,{checkRoster:false});
  if(uniqAdd) return jsonResponse({success:false,error:uniqAdd});
  if(role==='group_leader'){
    const cur=findActiveGroupLeader('');
    if(cur) return jsonResponse({success:false,error:gslLockMsg(cur.name)});
  }
  const nowStr=now();
  const uSheet=getSheet().getSheetByName('Users');
  if(!uSheet) return jsonResponse({success:false,error:'找不到 Users 工作表'});
  const row=new Array(uSheet.getLastColumn()).fill('');
  const headers=uSheet.getRange(1,1,1,uSheet.getLastColumn()).getValues()[0].map(h=>String(h).trim());
  function set(n,v){ const c=headerIndexOf_(headers,n); if(c>=0) row[c]=v; }
  set('scoutId',scoutId); set('name',name); set('email',(body.email||'').toString().trim());
  set('role',role); set('branch',squad); set('squad',squad); set('squad_role',squadRole);
  set('can_tick',canTick);
  if(password){ set('password_hash',hashPassword(password)); set('auth_by',sheetActor((mgr&&mgr.scoutId)||'bulk_onboard')); set('auth_date',nowStr); set('status','active'); set('allowed_badges', role==='member'?'':'*'); set('force_change_password',true); }
  else { set('status','active'); }
  set('created_at',nowStr);
  uSheet.appendRow(row);
  ensureRosterRow(scoutId,name,email,squad);
  return jsonResponse({success:true,message:'帳號已建立，首次登入必須更改密碼',scoutId:scoutId});
}
function handleBulkAddUsers(users,mgr){
  if(!Array.isArray(users) || !users.length) return jsonResponse({success:false,error:'沒有開戶資料',created:0,failed:0,results:[]});
  if(users.length>200) return jsonResponse({success:false,error:'每批最多 200 個帳號',created:0,failed:users.length,results:[]});
  const results=[]; let created=0;
  users.forEach(function(raw){
    const body=aliasLegacyScoutId_(Object.assign({}, raw)); // 每筆都接受舊 ymis
    if(!body.password) body.password=DEFAULT_TEMP_PASSWORD;
    const res=handleAddUser(body,mgr);
    let obj={};
    try{ obj=JSON.parse(res.getContent()); }catch(e){ obj={success:false,error:String(e)}; }
    if(obj.success){ created++; results.push({success:true,scoutId:obj.scoutId||body.scoutId,name:body.name,email:body.email,role:body.role}); }
    else results.push({success:false,scoutId:body.scoutId,name:body.name,email:body.email,role:body.role,error:obj.error||'建立帳號失敗'});
  });
  return jsonResponse({success:true,created:created,failed:users.length-created,results:withLegacyScoutIdList_(results)});
}
function handleDeactivateUser(body){
  const scoutId=normalizeScoutId(body.targetScoutId);
  if(!scoutId) return jsonResponse({success:false,error:'請提供 SCOUT ID'});
  if(isSuperAdminId(scoutId)) return jsonResponse({success:false,error:'不能停用系統維護帳號'});
  const manager=getUser(validateToken(body.token));
  if(!manager) return jsonResponse({success:false,error:'未授權'});
  if(normalizeScoutId(manager.scoutId)===scoutId) return jsonResponse({success:false,error:'不能停用自己'});
  const target=getUser(scoutId) || findUsersAccountByScoutId(scoutId) || findRosterAccountByScoutId(scoutId);
  if(!target) return jsonResponse({success:false,error:'找不到用戶'});
  const targetRole=target.role||'member';
  if(manager.role!=='super_admin' && !canManageRole(manager.role, targetRole)) return jsonResponse({success:false,error:'權限不足，不能停用該角色'});
  let deactivated=false;
  const sheet=getSheet().getSheetByName('Users');
  if(sheet){
    const data=sheet.getDataRange().getValues();
    for(let i=1;i<data.length;i++){
      if(normalizeScoutId(data[i][0])===scoutId && isActiveStatus(data[i][11])){
        sheet.getRange(i+1,12).setValue('inactive');
        deactivated=true;
        break;
      }
    }
  }
  try{
    const tSheet=getSheet().getSheetByName('Tokens');
    if(tSheet){
      const td=tSheet.getDataRange().getValues();
      for(let j=td.length-1;j>=1;j--){ if(td[j][1] && normalizeScoutId(td[j][1])===scoutId) tSheet.deleteRow(j+1); }
    }
  }catch(e){}
  try{
    const mSheet=getSheet().getSheetByName('成員名單');
    if(mSheet){ const md=mSheet.getDataRange().getValues(); for(let k=md.length-1;k>=1;k--){ if(md[k][0] && normalizeScoutId(md[k][0])===scoutId){ mSheet.deleteRow(k+1); deactivated=true; } } }
  }catch(e){}
  if(!deactivated) return jsonResponse({success:false,error:'找不到活躍用戶'});
  writeAudit(manager.scoutId,'deactivate_user',scoutId,'帳號停用');
  return jsonResponse({success:true,message:'已停用'});
}

// SCOUTBOOK 全文獎章／AYP 分項只存本機，不是本目錄的項目編號。與 lib/book-sync.js 保持同一組規則。
function bookLocalOnlyItem_(itemId){
  const id=String(itemId||'').trim();
  if(/^OT-LD(?:-|$)/.test(id)) return {officialId:'SC-OTH-002',name:'領導才獎章',verifier:'團長'};
  if(/^OT-SF(?:-|$)/.test(id)) return {officialId:'SC-OTH-001',name:'服務獎章',verifier:'團長'};
  if(/^OT-VS(?:-|$)/.test(id)) return {officialId:'SC-OTH-008',name:'深資童軍先修章',verifier:'團長'};
  if(/^OT-RG(?:-|$)/.test(id)) return {officialId:'SC-OTH-005',name:'宗教章',verifier:'團長（可安排神職或導師考核後記錄）'};
  if(/^OT-CM(?:-|$)/.test(id)) return {officialId:'SC-OTH-004',name:'社區參與章',verifier:'團長'};
  if(/^AYP-/.test(id)) return {officialId:'SC-OTH-009',name:'香港青年獎勵計劃',verifier:'AYP 評核員（不是團長在進度表按 CONFIRM）'};
  return null;
}
function bookLocalOnlyError_(itemId){
  const info=bookLocalOnlyItem_(itemId);
  if(!info) return null;
  return {success:false,code:'VALIDATION',errorCode:'VALIDATION',localOnly:true,officialId:info.officialId,error:'此項目尚未納入旅團同步，只可留在紀錄冊本機。整章官方編號是 '+info.officialId+'（'+info.name+'），核實者：'+info.verifier+'。'};
}
function normalizeRequestedDate_(value){
  if(value instanceof Date && !isNaN(value.getTime())) return formatDate(value);
  const s=String(value==null?'':value).trim();
  const m=s.match(/^(\d{4}-\d{2}-\d{2})/);
  if(m) return m[1];
  const head=s.split(' ')[0];
  return head||'';
}
// 冪等鍵＝(登入身分的 SCOUT ID／舊稱 ymis, itemId, requested_date)。
// 只合併仍是 pending 的同一鍵；已拒絕的可以再申報。不寫入「進度追蹤」。
function handleRequestComplete(body, requesterScoutId){
  const sheet=getSheet().getSheetByName('待批完成');
  if(!sheet) return jsonResponse({success:false,error:'Sheet not found',code:'NOT_FOUND',errorCode:'NOT_FOUND'});
  const itemId=String((body&&(body.itemId||body.item_id))||'').trim();
  if(!itemId) return jsonResponse({success:false,error:'缺少項目編號',code:'VALIDATION',errorCode:'VALIDATION'});
  const blocked=bookLocalOnlyError_(itemId);
  if(blocked) return jsonResponse(blocked);
  const requested=normalizeRequestedDate_(body&&(body.requested_date||body.requestedDate))||formatDate(new Date());
  if(!requested) return jsonResponse({success:false,error:'缺少申報日期',code:'VALIDATION',errorCode:'VALIDATION'});
  const memberId=normalizeScoutId(requesterScoutId);
  const lock=LockService.getScriptLock();
  if(!lock.tryLock(15000)) return jsonResponse({success:false,error:'系統正處理另一項寫入，請稍後重試'});
  try{
    const data=sheet.getDataRange().getValues();
    for(let i=1;i<data.length;i++){
      if(String(data[i][7])!=='pending') continue;
      const rowMemberId=normalizeScoutId(data[i][1]);
      const rowItem=String(data[i][3]||'').trim();
      const rowDate=normalizeRequestedDate_(data[i][5]);
      if(rowMemberId===memberId && rowItem===itemId && rowDate===requested){
        return jsonResponse({success:true,duplicate:true,request_id:String(data[i][0]||''),status:'pending'});
      }
    }
    const reqId='REQ_'+Date.now()+'_'+Math.random().toString(36).substr(2,5);
    const user=getUser(requesterScoutId)||{name:(body&&body.name)||requesterScoutId};
    sheet.appendRow([reqId,requesterScoutId,user.name||(body&&body.name)||'',itemId,(body&&(body.itemName||body.itemId))||itemId,requested,(body&&body.evidence)||'','pending',now(),'','','','']);
    return jsonResponse({success:true,request_id:reqId,status:'pending'});
  }finally{
    lock.releaseLock();
  }
}
function handleGetPendingRequests(){
  const sheet=getSheet().getSheetByName('待批完成'); const list=[];
  if(sheet){ const data=sheet.getDataRange().getValues(); for(let i=1;i<data.length;i++){ if(data[i][7].toString()==='pending'){ list.push({request_id:data[i][0].toString(),scoutId:data[i][1].toString(),name:data[i][2].toString(),item_id:data[i][3].toString(),item_name:data[i][4].toString(),requested_date:data[i][5]?formatDate(data[i][5]):'',evidence:data[i][6]?data[i][6].toString():'',status:'pending',created_at:data[i][8]?formatDate(data[i][8]):''}); } } }
  return jsonResponse({success:true,requests:list});
}
function handleReviewRequest(reqId,decision,note,reviewer,confirmed_date){
  const sheet=getSheet().getSheetByName('待批完成'); if(!sheet) return jsonResponse({success:false,error:'Sheet not found'});
  const data=sheet.getDataRange().getValues(); let row=null;
  for(let i=1;i<data.length;i++){ if(data[i][0].toString()===reqId){ row=data[i]; sheet.getRange(i+1,8).setValue(decision); sheet.getRange(i+1,10).setValue(sheetActor(reviewer)); sheet.getRange(i+1,11).setValue(now()); sheet.getRange(i+1,12).setValue(note||''); sheet.getRange(i+1,13).setValue(confirmed_date||formatDate(new Date())); break; } }
  if(!row) return jsonResponse({success:false,error:'找不到申請'});
  if(decision==='approved'){
    const pSheet=getSheet().getSheetByName('進度追蹤');
    pSheet.appendRow([row[1],row[3],confirmed_date||row[5],new Date(),sheetActor(reviewer), '由申請轉入：'+(note||'')]);
    return jsonResponse({success:true,message:'已批准並寫入進度'});
  }
  return jsonResponse({success:true,message:'已拒絕'});
}
function handleGetOtherBadges(scoutId){
  const sheet=getSheet().getSheetByName('其他獎章'); const list=[];
  if(sheet){ const data=sheet.getDataRange().getValues(); for(let i=1;i<data.length;i++){ if(data[i][0].toString()===scoutId){ list.push({id:data[i][1].toString(),name:data[i][2].toString(),date:data[i][3]?formatDate(data[i][3]):'',cert:data[i][4]?data[i][4].toString():''}); } } }
  return jsonResponse({success:true,other:list});
}
function getLogRecordsList(viewerScoutId,isReviewer,allowedSet){
  const sheet=getSheet().getSheetByName(LOG_SHEET_NAME); const logs=[];
  if(sheet){
    const data=sheet.getDataRange().getValues();
    for(let i=1;i<data.length;i++){
      if(!data[i][0]) continue;
      // allowedSet 將家長讀取範圍限制為本團子女聯集。
      if(allowedSet && !allowedSet[String(data[i][2])]) continue;
      // 非領袖（團員）只可讀自己的履歷；領袖／無登入（apikey 載入）讀全部
      if(!isReviewer && viewerScoutId && String(data[i][2]||'')!==String(viewerScoutId)) continue;
      logs.push({
        record_id:String(data[i][0]), type:String(data[i][1]||'activity'),
        scoutId:String(data[i][2]||''), name:String(data[i][3]||''),
        date:data[i][4]?formatDate(data[i][4]):'', title:String(data[i][5]||''),
        role:String(data[i][6]||''), hours:String(data[i][7]||''),
        cert_no:String(data[i][8]||''), detail:String(data[i][9]||''),
        recorder:String(data[i][10]||''),
        recorded_at:data[i][11]?String(data[i][11]):''
      });
    }
  }
  return logs;
}
function handleGetLogRecords(user){
  if(!getSheet().getSheetByName(LOG_SHEET_NAME)) return jsonResponse({success:false,error:'\u300c'+LOG_SHEET_NAME+'\u300d工作表不存在：請在 Apps Script 執行 initializeSheets() 補建'});
  const isReviewer=!user || canTickUser_(user);
  return jsonResponse({success:true,logs:getLogRecordsList(user&&!isReviewer?user.scoutId:null, isReviewer)});
}
function sanitizeLogRecord(r){
  r=r||{};
  return {
    type: LOG_TYPES.indexOf(r.type)>=0 ? r.type : 'activity',
    scoutId: String(r.scoutId||'').trim().substring(0,20),
    name: safeSheetText(r.name,60),
    date: String(r.date||'').substring(0,20),
    title: safeSheetText(r.title,120),
    role: safeSheetText(r.role,60),
    hours: String(r.hours==null?'':r.hours).substring(0,20),
    cert_no: safeSheetText(r.cert_no,60),
    detail: safeSheetText(r.detail,500)
  };
}
function handleSaveLogRecord(records, recorderScoutId, recorderName){
  const sheet=getSheet().getSheetByName(LOG_SHEET_NAME);
  if(!sheet) return jsonResponse({success:false,error:'\u300c'+LOG_SHEET_NAME+'\u300d工作表不存在：請在 Apps Script 執行 initializeSheets() 補建'});
  if(!Array.isArray(records)||records.length===0) return jsonResponse({success:false,error:'沒有可儲存的紀錄'});
  if(records.length>200) return jsonResponse({success:false,error:'一次最多 200 筆，請分批'});
  const results=[]; let processed=0;
  records.forEach(function(r){
    const rec=sanitizeLogRecord(r);
    if(!rec.scoutId||!rec.title||!rec.date){ results.push({success:false,scoutId:rec.scoutId,title:rec.title,error:'SCOUT ID、名稱及日期必填'}); return; }
    const rid=String((r&&r.record_id)||'');
    if(rid){
      const data=sheet.getDataRange().getValues();
      for(let i=1;i<data.length;i++){
        if(String(data[i][0])===rid){
          // 更新第 2–13 欄，共 12 欄；須與 setValues 長度一致。
          sheet.getRange(i+1,2,1,12).setValues([[rec.type,rec.scoutId,rec.name,rec.date,rec.title,rec.role,rec.hours,rec.cert_no,rec.detail,sheet.getRange(i+1,11).getValue()||recorderName||recorderScoutId,String(data[i][11]||''),now()]]);
          results.push({success:true,record_id:rid}); processed++;
          writeAudit(recorderScoutId,'update_log',rec.scoutId,rec.type+': '+rec.title+' '+rec.date);
          return;
        }
      }
      results.push({success:false,record_id:rid,error:'找不到紀錄'}); return;
    }
    const newId='LOG_'+Date.now()+'_'+Math.random().toString(36).substr(2,5);
    sheet.appendRow([newId,rec.type,rec.scoutId,rec.name,rec.date,rec.title,rec.role,rec.hours,rec.cert_no,rec.detail,recorderName||recorderScoutId,now(),'']);
    results.push({success:true,record_id:newId}); processed++;
    writeAudit(recorderScoutId,'add_log',rec.scoutId,rec.type+': '+rec.title+' '+rec.date);
  });
  const failed=results.filter(function(x){return !x.success;}).length;
  return jsonResponse({success:(results.length>0&&failed===0),processed:processed,results:results,message:processed+' 筆已儲存'+(failed?'，'+failed+' 筆失敗':'')});
}
function handleDeleteLogRecord(recordId, recorderScoutId){
  const sheet=getSheet().getSheetByName(LOG_SHEET_NAME);
  if(!sheet) return jsonResponse({success:false,error:'\u300c'+LOG_SHEET_NAME+'\u300d工作表不存在：請在 Apps Script 執行 initializeSheets() 補建'});
  recordId=String(recordId||'');
  if(!recordId) return jsonResponse({success:false,error:'缺少 record_id'});
  const data=sheet.getDataRange().getValues();
  for(let i=1;i<data.length;i++){
    if(String(data[i][0])===recordId){
      const label=String(data[i][1]||'')+': '+String(data[i][5]||'')+' '+String(data[i][4]||'');
      const target=String(data[i][2]||'');
      sheet.deleteRow(i+1);
      writeAudit(recorderScoutId,'delete_log',target,label);
      return jsonResponse({success:true,message:'已刪除紀錄'});
    }
  }
  return jsonResponse({success:false,error:'找不到紀錄'});
}

function handleSaveOtherBadge(records){
  const sheet=getSheet().getSheetByName('其他獎章'); if(!sheet) return jsonResponse({success:false,error:'Sheet missing'});
  let c=0;
  records.forEach(function(r){
    const data=sheet.getDataRange().getValues(); let found=false;
    for(let i=1;i<data.length;i++){ if(data[i][0].toString()===r.scoutId && data[i][1].toString()===r.badgeId){ sheet.getRange(i+1,3).setValue(r.date); sheet.getRange(i+1,4).setValue(r.cert||''); sheet.getRange(i+1,5).setValue(r.note||''); sheet.getRange(i+1,6).setValue(new Date()); found=true; c++; break; } }
    if(!found){ sheet.appendRow([r.scoutId,r.badgeId,r.name||r.badgeId,r.date,r.cert||'',r.note||'',new Date()]); c++; }
  });
  return jsonResponse({success:true,processed:c});
}

function getLogRequestsList(onlyScoutId,allowedSet){
  const sheet=getSheet().getSheetByName(LOG_REQ_SHEET_NAME); const list=[];
  if(sheet){
    const data=sheet.getDataRange().getValues();
    for(let i=1;i<data.length;i++){
      if(!data[i][0] || String(data[i][12])!=='pending') continue;
      if(allowedSet && !allowedSet[String(data[i][4])]) continue;
      if(onlyScoutId!==null && onlyScoutId!==undefined && onlyScoutId!=='' && String(data[i][4])!==String(onlyScoutId)) continue;
      list.push({
        request_id:String(data[i][0]), kind:String(data[i][1]||'new'),
        target_record_id:String(data[i][2]||''), type:String(data[i][3]||'activity'),
        scoutId:String(data[i][4]||''), name:String(data[i][5]||''),
        date:data[i][6]?formatDate(data[i][6]):'', title:String(data[i][7]||''),
        role:String(data[i][8]||''), hours:String(data[i][9]||''),
        cert_no:String(data[i][10]||''), detail:String(data[i][11]||''),
        status:'pending', created_at:data[i][13]?String(data[i][13]):''
      });
    }
  }
  return list;
}
function handleRequestLogRecord(body, user){
  const sheet=getSheet().getSheetByName(LOG_REQ_SHEET_NAME);
  if(!sheet) return jsonResponse({success:false,error:'「'+LOG_REQ_SHEET_NAME+'」工作表不存在：請在 Apps Script 執行 initializeSheets() 補建'});
  const rec=sanitizeLogRecord(body.record||{});
  // 只能為自己申報：scoutId／姓名一律以登入者為準，不接受偽冒他人
  rec.scoutId=String(user.scoutId); rec.name=safeSheetText(user.name||rec.name,60);
  if(!rec.title||!rec.date) return jsonResponse({success:false,error:'名稱及日期必填'});
  const kind=body.kind==='edit'?'edit':'new';
  let targetId='';
  if(kind==='edit'){
    targetId=String(body.target_record_id||'');
    if(!targetId) return jsonResponse({success:false,error:'缺少 target_record_id'});
    const lSheet=getSheet().getSheetByName(LOG_SHEET_NAME);
    if(!lSheet) return jsonResponse({success:false,error:'「'+LOG_SHEET_NAME+'」工作表不存在：請在 Apps Script 執行 initializeSheets() 補建'});
    const ld=lSheet.getDataRange().getValues(); let found=null;
    for(let i=1;i<ld.length;i++){ if(String(ld[i][0])===targetId){ found=ld[i]; break; } }
    if(!found) return jsonResponse({success:false,error:'找不到原紀錄，可能已被刪除，請重新載入'});
    if(String(found[2])!==String(user.scoutId)) return jsonResponse({success:false,error:'只可申請修改自己的紀錄'});
    // 修改申報不可變更原紀錄類型。
    if(LOG_TYPES.indexOf(String(found[1]))>=0) rec.type=String(found[1]);
    // 同一紀錄同時只可有一個待批修改申報。
    const rd=sheet.getDataRange().getValues();
    for(let i=1;i<rd.length;i++){ if(String(rd[i][2])===targetId && String(rd[i][12])==='pending') return jsonResponse({success:false,error:'此紀錄已有待批修改申報，請等待領袖審批或先取消'}); }
  }
  const reqId='LREQ_'+Date.now()+'_'+Math.random().toString(36).substr(2,5);
  sheet.appendRow([reqId,kind,targetId,rec.type,rec.scoutId,rec.name,rec.date,rec.title,rec.role,rec.hours,rec.cert_no,rec.detail,'pending',now(),'','','']);
  writeAudit(user.scoutId, kind==='edit'?'request_log_edit':'request_log_new', rec.scoutId, rec.type+': '+rec.title+' '+rec.date+(targetId?'（原紀錄 '+targetId+'）':''));
  return jsonResponse({success:true,request_id:reqId,message:'申報已提交，待領袖審批'});
}
function handleGetLogRequests(user){
  if(!getSheet().getSheetByName(LOG_REQ_SHEET_NAME)) return jsonResponse({success:false,error:'「'+LOG_REQ_SHEET_NAME+'」工作表不存在：請在 Apps Script 執行 initializeSheets() 補建'});
  const isReviewer=canTickUser_(user);
  return jsonResponse({success:true,requests:getLogRequestsList(isReviewer?null:user.scoutId)});
}
function handleReviewLogRequest(requestId, decision, note, reviewer){
  if(decision!=='approved' && decision!=='rejected') return jsonResponse({success:false,error:'無效決定'});
  const sheet=getSheet().getSheetByName(LOG_REQ_SHEET_NAME);
  if(!sheet) return jsonResponse({success:false,error:'「'+LOG_REQ_SHEET_NAME+'」工作表不存在：請在 Apps Script 執行 initializeSheets() 補建'});
  const data=sheet.getDataRange().getValues(); let rowIndex=-1,row=null;
  for(let i=1;i<data.length;i++){ if(String(data[i][0])===String(requestId)){ rowIndex=i+1; row=data[i]; break; } }
  if(!row || String(row[12])!=='pending') return jsonResponse({success:false,error:'找不到待批申報'});
  const kind=String(row[1]||'new');
  const rec={
    type:String(row[3]||'activity'), scoutId:String(row[4]||''), name:String(row[5]||''),
    date:row[6]?formatDate(row[6]):'', title:String(row[7]||''), role:String(row[8]||''),
    hours:String(row[9]||''), cert_no:String(row[10]||''), detail:String(row[11]||'')
  };
  if(decision==='rejected'){
    sheet.getRange(rowIndex,13).setValue('rejected'); sheet.getRange(rowIndex,15).setValue(sheetActor(reviewer.scoutId)); sheet.getRange(rowIndex,16).setValue(now()); sheet.getRange(rowIndex,17).setValue(note||'');
    writeAudit(reviewer.scoutId, kind==='edit'?'reject_log_edit':'reject_log_new', rec.scoutId, rec.type+': '+rec.title+' '+rec.date);
    return jsonResponse({success:true,message:'已拒絕申報'});
  }
  const lSheet=getSheet().getSheetByName(LOG_SHEET_NAME);
  if(!lSheet) return jsonResponse({success:false,error:'「'+LOG_SHEET_NAME+'」工作表不存在：請在 Apps Script 執行 initializeSheets() 補建'});
  let recordId=''; let recorder='';
  if(kind==='edit'){
    // 批准修改沿用原 record_id。
    const targetId=String(row[2]||'');
    const ld=lSheet.getDataRange().getValues(); let li=-1;
    for(let i=1;i<ld.length;i++){ if(String(ld[i][0])===targetId){ li=i; break; } }
    if(li<0) return jsonResponse({success:false,error:'找不到原紀錄（可能已被刪除），無法批准修改'});
    recorder=sheetActor(String(ld[li][10]||''));
    lSheet.getRange(li+1,2,1,12).setValues([[rec.type,rec.scoutId,rec.name,rec.date,rec.title,rec.role,rec.hours,rec.cert_no,rec.detail,recorder,String(ld[li][11]||''),now()]]);
    recordId=targetId;
  }else{
    recordId='LOG_'+Date.now()+'_'+Math.random().toString(36).substr(2,5);
    recorder=rec.name+'（自行申報 / self-reported）';
    lSheet.appendRow([recordId,rec.type,rec.scoutId,rec.name,rec.date,rec.title,rec.role,rec.hours,rec.cert_no,rec.detail,sheetActor(recorder),now(),'']);
  }
  sheet.getRange(rowIndex,13).setValue('approved'); sheet.getRange(rowIndex,15).setValue(sheetActor(reviewer.scoutId)); sheet.getRange(rowIndex,16).setValue(now()); sheet.getRange(rowIndex,17).setValue(note||'');
  writeAudit(reviewer.scoutId, kind==='edit'?'approve_log_edit':'approve_log_new', rec.scoutId, rec.type+': '+rec.title+' '+rec.date+'（'+recordId+'）');
  return jsonResponse({success:true,message:kind==='edit'?'已批准修改並更新紀錄':'已批准並寫入活動履歷',record_id:recordId,record:{record_id:recordId,type:rec.type,scoutId:rec.scoutId,name:rec.name,date:rec.date,title:rec.title,role:rec.role,hours:rec.hours,cert_no:rec.cert_no,detail:rec.detail,recorder:recorder}});
}
function handleCancelLogRequest(requestId, user){
  const sheet=getSheet().getSheetByName(LOG_REQ_SHEET_NAME);
  if(!sheet) return jsonResponse({success:false,error:'「'+LOG_REQ_SHEET_NAME+'」工作表不存在：請在 Apps Script 執行 initializeSheets() 補建'});
  requestId=String(requestId||'');
  if(!requestId) return jsonResponse({success:false,error:'缺少 request_id'});
  const data=sheet.getDataRange().getValues();
  for(let i=1;i<data.length;i++){
    if(String(data[i][0])===requestId){
      if(String(data[i][12])!=='pending') return jsonResponse({success:false,error:'此申報已被審批，不能取消'});
      const isReviewer=canTickUser_(user);
      if(!isReviewer && String(data[i][4])!==String(user.scoutId)) return jsonResponse({success:false,error:'只可取消自己的申報'});
      const label=String(data[i][3]||'')+': '+String(data[i][7]||'')+' '+String(data[i][6]||'');
      sheet.deleteRow(i+1);
      writeAudit(user.scoutId,'cancel_log_request',String(data[i][4]||''),label);
      return jsonResponse({success:true,message:'已取消申報'});
    }
  }
  return jsonResponse({success:false,error:'找不到申報'});
}

// ===== 旅系統：Sheet 選單（匯出／匯入／登記下游／直接入口掣）=====
// 選單只在 Sheet 內給擁有者按；匯出的 JSON 含 password_hash，只寫去 Drive（私人），绝不寫入工作表。
function onOpen(){
  try{
    const ui=SpreadsheetApp.getUi();
    ui.createMenu('🔗 旅系統')
      .addItem('📤 匯出 JSON（含 hash）','menuExportUsersJson')
      .addItem('📥 匯入 JSON（upsertUser 直插 hash）','menuImportUsersJson')
      .addSeparator()
      .addItem('🧭 本機接駁狀態','menuShowLinkState')
      .addItem('🔑 顯示 API KEY（交 ADMIN）','menuShowLinkCredentials')
      .addItem('🔧 初始化／更新（執行 initializeSheets）','menuInitializeSheets')
      .addItem('⏱️ 密碼雜湊效能測試（登入逾時排查）','menuBenchmarkPasswordKdf')
      .addItem('🔑 重設某帳號密碼（救援）','menuForceResetUserPassword')
      .addSeparator()
      .addItem('➕ 登記下游（URL + SHEET KEY）','menuRegisterDownstream')
      .addItem('📡 測試下游連線（sig）','menuPingDownstream')
      .addItem('👤 為下游開戶（揀團）','menuCreateDownstreamUser')
      .addSubMenu(ui.createMenu('🚪 下游直接入口')
        .addItem('🔒 閂口（只收 sig）','menuCloseDownstreamGate')
        .addItem('🔓 開啟（容許本地登入）','menuOpenDownstreamGate'))
      .addItem('🗑️ 移除下游登記','menuRemoveDownstream')
      .addSeparator()
      .addSubMenu(ui.createMenu('🚪 本機直接入口')
        .addItem('🔒 閂口（只收 sig）','menuLocalLoginOff')
        .addItem('🔓 開啟（容許本地登入）','menuLocalLoginOn'))
      .addToUi();
  }catch(e){}
}
function linkUi(){ return SpreadsheetApp.getUi(); }
function linkAlert(title,message){
  const text=String(message||'');
  try{ const ui=linkUi(); if(ui) ui.alert(String(title||'旅系統'),text,ui.ButtonSet.OK); }catch(e){}
  try{ Logger.log(String(title||'旅系統')+': '+text); }catch(e){}
  return text;
}
function linkPrompt(title,message){
  const ui=linkUi();
  if(!ui) return null;
  const res=ui.prompt(String(title||'旅系統'),String(message||''),ui.ButtonSet.OK_CANCEL);
  if(res.getSelectedButton()!==ui.Button.OK) return null;
  return String(res.getResponseText()||'').trim();
}
function linkConfirm(title,message){
  const ui=linkUi();
  if(!ui) return false;
  return ui.alert(String(title||'旅系統'),String(message||''),ui.ButtonSet.YES_NO)===ui.Button.YES;
}
function linkSummarizeResults(results,limit){
  const bad=(results||[]).filter(function(r){ return !r.success; });
  if(!bad.length) return '';
  return '\n\n首 '+Math.min(bad.length,limit||8)+' 筆失敗：\n'+bad.slice(0,limit||8).map(function(r){
    return '・'+String(r.scoutId||'?')+'：'+String(r.error||'');
  }).join('\n');
}
function menuExportUsersJson(){
  const r=exportUsersJson();
  if(!r.success) return linkAlert('匯出 JSON','匯出失敗：'+String(r.error||''));
  const lines=['已匯出 '+r.count+' 個帳戶（含 password_hash）。'];
  if(r.file_url) lines.push('\nDrive 檔（已設為私人；匯入零失敗會自動移入垃圾桶，有失敗就保留）：\n'+r.file_url+'\n\n檔案 ID：'+r.file_id);
  else lines.push('\nDrive 寫入失敗（'+String(r.drive_error||'')+'）；完整 JSON 已寫入「檢視 → 執行紀錄（Logger）」，可在那裡複製。');
  lines.push('\n⚠️ 檔案含密碼 hash，只用於搬到上游／新支部，切勿公開分享或留在共用資料夾。');
  return linkAlert('匯出 JSON（含 hash）',lines.join(''));
}
function menuImportUsersJson(){
  const input=linkPrompt('匯入 JSON（upsertUser）','貼上「匯出 JSON（含 hash）」檔案的 Drive 連結或檔案 ID：\n\n（匯入會逐個 upsertUser 直插 hash，保留舊密碼；既有帳戶只更新，不會重複開戶）');
  if(input===null) return '';
  const r=importUsersFromDrive(input,'menu-import');
  // 硬錯誤（讀唔到檔／壞 JSON／缺 users 陣列）才當失敗；有失敗筆數仍要顯示「新增／更新／失敗」。
  if(!r || r.count===undefined) return linkAlert('匯入 JSON','匯入失敗：'+String((r&&r.error)||'未知錯誤'));
  let tail='\n\n確認無誤後，可閂下游直接入口（只收 sig）。';
  if(r.file_deleted) tail='\n\n🔒 匯出檔（含 hash）已移入 Drive 垃圾桶（可還原 30 天）。'+tail;
  else if(r.delete_error) tail='\n\n⚠️ 未能自動刪除匯出檔（'+String(r.delete_error)+'）：請自行刪除，唔好留在共用資料夾。'+tail;
  else if(r.failed>0) tail='\n\n⚠️ 有 '+r.failed+' 筆失敗，匯出檔已保留：修好原因後再匯一次（匯入係冪等，唔會開重複帳戶）。'+tail;
  return linkAlert('匯入 JSON',(r.success?'匯入完成：':'匯入完成（有失敗）：')+'共 '+r.count+' 筆\n新增 '+r.created+'、更新 '+r.updated+'、失敗 '+r.failed+linkSummarizeResults(r.results)+tail);
}
function menuShowLinkState(){
  const s=getLinkState();
  const lines=[
    '節點：'+s.node,
    '本機直接入口（'+LINK_FLAG+'）：'+(s.allow_local_login?'開啟（未閂）':'已閂 — 只收上游 sig'),
    '設定值：'+s.link_flag_set,
    '本機 API KEY（遮罩）：'+s.api_key_masked,
    '已登記下游：'+s.downstreams.length+' 個'
  ];
  s.downstreams.forEach(function(d){ lines.push('・'+d.id+(d.name?'（'+d.name+'）':'')+' '+d.url_masked+' 登記於 '+d.registered_at); });
  lines.push('\n匯出格式：'+s.export_format);
  return linkAlert('本機接駁狀態',lines.join('\n'));
}
// 單一更新入口：貼上新 Code.gs 之後，用戶只需要按呢個，唔需要再搵其他按鈕。
// initializeSheets() 只增不刪、可安全重跑，並會寫入版本標記。
function menuInitializeSheets(){
  const r = initializeSheets();
  try {
    Logger.log('initializeSheets 完成：gsVersion=' + GS_VERSION +
      '／initializedGsVersion=' + String((r && r.initializedGsVersion) || ''));
  } catch (e) {}
  return r;
}
function menuForceResetUserPassword(){
  const scoutId=linkPrompt('重設帳號密碼（救援）1/2','要重設的 SCOUT ID（10 位數字）或已登記電郵：\n\n（唔需要登入 App；用嚟救「後端服務連線逾時」入唔到嘅帳號——重設後該帳號即時改用本版較快嘅密碼雜湊）');
  if(scoutId===null) return '';
  if(!scoutId) return linkAlert('重設帳號密碼','已取消：未輸入帳號');
  const pw=linkPrompt('重設帳號密碼（救援）2/2','輸入新密碼（至少 '+MIN_PASSWORD_LEN+' 位；用戶下次登入會強制改密）：');
  if(pw===null) return '';
  const r=forceResetUserPasswordFromSheet(scoutId,pw);
  return linkAlert('重設帳號密碼',r.success?r.message:'重設失敗：'+String(r.error||''));
}
function menuBenchmarkPasswordKdf(){
  return linkAlert('密碼雜湊效能測試', benchmarkPasswordKdf());
}
function menuShowLinkCredentials(){
  // 只顯示 API Key（不顯示、不推算、不探測任何部署網址；亦不改動任何既有屬性）。
  const lines = initStatusWarningLines_().concat(vercelEnvLines()).concat([
    '',
    'API Key 由本節點產生，只交 APP ADMIN，請勿公開分享。',
    DEPLOYMENT_URL_NOTICE,
    REGISTRATION_FORM_NOTICE
  ]);
  return linkAlert('API KEY（交 ADMIN）', lines.join('\n'));
}
function menuRegisterDownstream(){
  const id=linkPrompt('登記下游 1/4','下游編號（例：progress、vs0082、branch-a；只可用英文、數字、底線、連字號）：');
  if(id===null) return '';
  const url=linkPrompt('登記下游 2/4','下游 GAS 正式 /exec URL（B）：');
  if(url===null) return '';
  const key=linkPrompt('登記下游 3/4','下游 SHEET KEY（下游 Script Properties 的 API_KEY，即 D）：');
  if(key===null) return '';
  const name=linkPrompt('登記下游 4/4','下游名稱（可留空；按「取消」亦視為留空）：');
  const r=registerDownstream(id,url,key,name||'');
  return linkAlert('登記下游',r.success?('已登記下游 '+r.id+'\n\n（URL 及 SHEET KEY 只存 Script Properties，不寫入工作表）\n下一步：按「📡 測試下游連線（sig）」確認可讀可寫。'):('登記失敗：'+String(r.error||'')));
}
function menuRemoveDownstream(){
  const id=linkPrompt('移除下游登記','要移除的下游編號：\n\n'+listDownstreams().map(function(d){ return '・'+d.id+(d.name?'（'+d.name+'）':''); }).join('\n'));
  if(id===null) return '';
  const r=removeDownstream(id);
  return linkAlert('移除下游登記',r.success?String(r.message):('移除失敗：'+String(r.error||'')));
}
function menuPingDownstream(){
  const id=linkPrompt('測試下游連線','下游編號：');
  if(id===null) return '';
  const r=pingDownstream(id);
  if(!r||!r.success) return linkAlert('測試下游連線','連線失敗：'+String((r&&r.error)||'下游無回應'));
  return linkAlert('測試下游連線','✅ sig 驗證通過，可讀可寫。\n\n下游節點：'+String(r.node||'')+'\n下游直接入口：'+(r.allow_local_login?'開啟（未閂）':'已閂 — 只收上游 sig')+'\n下游已登記的再下一層：'+((r.downstreams&&r.downstreams.length)||0)+' 個');
}
function menuCreateDownstreamUser(){
  const list=listDownstreams();
  if(!list.length) return linkAlert('為下游開戶','尚未登記任何下游；請先按「➕ 登記下游（URL + SHEET KEY）」。');
  const id=linkPrompt('為下游開戶 1/6','揀團（下游編號）：\n\n'+list.map(function(d){ return '・'+d.id+(d.name?'（'+d.name+'）':''); }).join('\n'));
  if(id===null) return '';
  const scoutId=linkPrompt('為下游開戶 2/6','SCOUT ID（10 位數字；領袖可留空自動編 L 號）：');
  if(scoutId===null) return '';
  const name=linkPrompt('為下游開戶 3/6','姓名：');
  if(name===null) return '';
  const email=linkPrompt('為下游開戶 4/6','Email（領袖必填，團員可留空）：');
  if(email===null) return '';
  const role=linkPrompt('為下游開戶 5/6','角色：member / branch_leader / group_leader / admin');
  if(role===null) return '';
  const password=linkPrompt('為下游開戶 6/6','臨時密碼（最少 '+MIN_PASSWORD_LEN+' 位；預設 '+DEFAULT_TEMP_PASSWORD+'）：');
  const tempPassword=(password===null||!password)?DEFAULT_TEMP_PASSWORD:password;
  const r=createAccountForDownstream(id,{
    scoutId:scoutId,name:name,email:email,role:String(role||'member').trim(),
    password:tempPassword,can_tick:true,squad:''
  },{scoutId:ADMIN_SCOUT_ID,name:ADMIN_NAME,role:'admin',can_tick:true});
  if(!r.success) return linkAlert('為下游開戶','開戶失敗：'+String(r.error||'')+linkSummarizeResults(r.results));
  return linkAlert('為下游開戶','✅ 已在上游開戶並經 sig 寫入下游 '+r.downstream+'\n\nSCOUT ID：'+r.scoutId+'\n姓名：'+r.name+'\n臨時密碼：'+tempPassword+'\n（首次登入必須更改）');
}
function menuCloseDownstreamGate(){
  const id=linkPrompt('閂下游直接入口','下游編號：\n\n'+listDownstreams().map(function(d){ return '・'+d.id+(d.name?'（'+d.name+'）':''); }).join('\n'));
  if(id===null) return '';
  if(!linkConfirm('閂下游直接入口','確定閂口？\n\n下游 '+id+' 之後只接受本上游的 sig 請求：\n・下游直接登入／申請帳戶會被拒\n・進度、帳戶、履歷一律由上游讀寫\n\n請先確認已完成匯入（upsertUser）及測試連線。')) return '';
  const r=setDownstreamLocalLogin(id,false);
  return linkAlert('閂下游直接入口',(r&&r.success)?('✅ 下游 '+id+' 直接入口已閂，只收 sig。'):('閂口失敗：'+String((r&&r.error)||'下游無回應')));
}
function menuOpenDownstreamGate(){
  const id=linkPrompt('開下游直接入口','下游編號：');
  if(id===null) return '';
  const r=setDownstreamLocalLogin(id,true);
  return linkAlert('開下游直接入口',(r&&r.success)?('下游 '+id+' 直接入口已重開（本地登入恢復）。'):('開啟失敗：'+String((r&&r.error)||'下游無回應')));
}
function menuLocalLoginOff(){
  if(!linkConfirm('閂本機直接入口','確定閂口？\n\n本節點之後只接受上游 sig 請求：\n・前端直接登入／申請帳戶會被拒\n・資料只由上游讀寫\n\n請先確認上游已登記本節點的 URL 及 SHEET KEY，並已通過「測試下游連線」。')) return '';
  setLocalLoginAllowed(false,'menu');
  return linkAlert('閂本機直接入口','✅ '+LINK_FLAG+'=false：本節點只收上游 sig。如需重開，按「🔓 開啟（容許本地登入）」。');
}
function menuLocalLoginOn(){
  setLocalLoginAllowed(true,'menu');
  return linkAlert('開本機直接入口','✅ '+LINK_FLAG+'=true：本節點直接入口已重開。');
}
