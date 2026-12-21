// ui.js —— 管理面板 HTML（内嵌，Worker 直接返回，无需静态资源绑定）
// 注意：外层用 String.raw 模板，内部禁止出现反引号与 ${，前端 JS 一律用字符串拼接。
export const HTML = String.raw`<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="icon" type="image/svg+xml" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64'%3E%3Crect width='64' height='64' rx='14' fill='%232563eb'/%3E%3Ccircle cx='32' cy='32' r='19' fill='none' stroke='%23fff' stroke-width='4'/%3E%3Cpath d='M32 20v13l9 6' fill='none' stroke='%23fff' stroke-width='4' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E">
<title>Web Cron</title>
<style>
:root{--bg:#f4f6fb;--card:#fff;--line:#e5e9f2;--txt:#1f2937;--muted:#6b7280;--blue:#2563eb;--green:#16a34a;--green-bg:#f0fdf4;--red:#dc2626;--red-bg:#fef2f2;--gray-bg:#f3f4f6;--shadow:0 1px 3px rgba(16,24,40,.08)}
*{box-sizing:border-box;margin:0;padding:0}
body{font-family:"Segoe UI","Microsoft YaHei",system-ui,sans-serif;background:var(--bg);color:var(--txt);font-size:14px}
header{background:var(--card);border-bottom:1px solid var(--line);padding:14px 24px;display:flex;align-items:center;justify-content:space-between;position:sticky;top:0;z-index:20}
.brand{font-size:18px;font-weight:700;display:flex;align-items:center;gap:8px}
.brand small{color:var(--muted);font-weight:400;font-size:12px}
.hd-actions{display:flex;gap:8px;flex-wrap:wrap}
button{cursor:pointer;border:1px solid var(--line);background:var(--card);color:var(--txt);border-radius:8px;padding:7px 14px;font-size:13px;transition:.15s}
button:hover{border-color:var(--blue);color:var(--blue)}
button.primary{background:var(--blue);border-color:var(--blue);color:#fff}
button.primary:hover{background:#1d4ed8;color:#fff}
button.danger:hover{border-color:var(--red);color:var(--red)}
button.icon{width:30px;height:30px;padding:0;display:inline-flex;align-items:center;justify-content:center;font-size:14px;line-height:1;border-radius:8px;color:var(--muted)}
button.icon:hover{color:var(--blue);border-color:var(--blue);background:#eff6ff}
button.icon.danger{color:var(--red)}
button.icon.danger:hover{background:var(--red-bg);border-color:var(--red);color:var(--red)}
main{max-width:1200px;margin:0 auto;padding:20px 24px}
.stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:14px;margin-bottom:20px}
.stat{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:16px 18px;box-shadow:var(--shadow)}
.stat .v{font-size:24px;font-weight:700;margin-top:4px}
.stat .l{color:var(--muted);font-size:12px}
.panel{background:var(--card);border:1px solid var(--line);border-radius:12px;box-shadow:var(--shadow);overflow:hidden}
table{width:100%;border-collapse:collapse}
th{font-size:12px;color:var(--muted);text-align:left;padding:12px 16px;border-bottom:1px solid var(--line);background:#fafbfd;font-weight:600;white-space:nowrap}
td{padding:12px 16px;border-bottom:1px solid var(--line);vertical-align:middle}
tr:last-child td{border-bottom:none}
tr:hover td{background:#fafbfd}
.tname{font-weight:600}
.turl{color:var(--muted);font-size:12px;max-width:340px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;display:block}
.badge{display:inline-block;padding:2px 10px;border-radius:999px;font-size:12px;font-weight:600;white-space:nowrap}
.badge.on{background:var(--green-bg);color:var(--green)}
.badge.off{background:var(--gray-bg);color:var(--muted)}
.badge.ok{background:var(--green-bg);color:var(--green)}
/* 失败徽章可能是长错误串（含不可断行 URL），限宽防撑爆表格把右侧列挤出面板；全文在 title 悬浮可见 */
.badge.fail{background:var(--red-bg);color:var(--red);max-width:180px;overflow:hidden;text-overflow:ellipsis}
.badge.idle{background:var(--gray-bg);color:var(--muted)}
.filterbar{display:flex;align-items:center;gap:8px;padding:10px 14px;border-bottom:1px solid var(--line);font-size:13px;flex-wrap:wrap}
.filterbar select,.filterbar .ftext{border:1px solid var(--line);border-radius:8px;padding:5px 8px;font-size:13px;background:#fff;color:var(--txt)}
.filterbar .ftext{width:200px}
.filterbar .ftext:focus{outline:none;border-color:var(--blue)}
/* 自定义分组下拉（combobox）：面板内每项带 改/删 按钮，增删改都在面板内完成 */
.combo{position:relative}
.combo-box{border:1px solid var(--line);border-radius:8px;padding:8px 10px;font-size:13px;background:#fff;color:var(--txt);cursor:pointer;display:flex;justify-content:space-between;align-items:center;gap:8px;user-select:none}
.combo-box:hover{border-color:var(--blue)}
.combo-caret{color:var(--muted);font-size:11px}
.combo-pop{position:absolute;top:calc(100% + 4px);left:0;right:0;background:#fff;border:1px solid var(--line);border-radius:10px;box-shadow:0 12px 30px rgba(15,23,42,.18);z-index:30;max-height:220px;overflow:auto;padding:4px}
.combo-item{display:flex;align-items:center;gap:4px;padding:3px 4px 3px 6px;font-size:13px;border-radius:7px}
.combo-item:hover{background:#f1f5f9}
.combo-item .cname{flex:1;cursor:pointer;padding:4px 6px;border-radius:6px;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.combo-item .cname:hover{background:#e8edf4}
.combo-item .cname.on{font-weight:700}
.combo-item .mini{padding:1px 6px;font-size:11px;flex:none}
.combo-rename{display:flex;gap:6px;flex:1;align-items:center}
.combo-rename input{flex:1;border:1px solid var(--line);border-radius:7px;padding:6px 8px;font-size:13px;min-width:0}
.combo-rename input:focus{outline:none;border-color:var(--blue)}
.combo-add{display:flex;gap:6px;padding:6px 4px 4px;border-top:1px solid var(--line);margin-top:4px;position:sticky;bottom:0;background:#fff}
.combo-add input{flex:1;border:1px solid var(--line);border-radius:7px;padding:6px 8px;font-size:13px;min-width:0}
.combo-add input:focus{outline:none;border-color:var(--blue)}
.muted{color:var(--muted);font-size:12px}
.ops{display:flex;gap:6px;justify-content:flex-end}
.empty{text-align:center;padding:48px 0;color:var(--muted)}
.empty .big{font-size:36px;margin-bottom:8px}
.overlay{position:fixed;inset:0;background:rgba(15,23,42,.45);display:none;align-items:center;justify-content:center;z-index:50;padding:20px}
.overlay.show{display:flex}
.modal{background:var(--card);border-radius:14px;width:100%;max-width:560px;max-height:90vh;overflow:auto;padding:22px 24px;box-shadow:0 20px 50px rgba(0,0,0,.25)}
.modal h3{margin-bottom:16px;font-size:16px}
.frow{margin-bottom:12px}
.frow label{display:block;font-size:12px;color:var(--muted);margin-bottom:5px;font-weight:600}
.frow input,.frow select,.frow textarea{width:100%;border:1px solid var(--line);border-radius:8px;padding:8px 10px;font-size:13px;font-family:inherit;background:#fff;color:var(--txt)}
.frow textarea{resize:vertical;min-height:64px}
.frow input[type=checkbox]{width:auto;margin-right:6px}
.checkline{display:flex;align-items:center;font-size:13px;gap:2px}
/* .frow label 的 display:block 优先级(0,1,1)更高会压掉 .checkline 的 flex，这里提级保勾选框垂直居中 */
.frow .checkline{display:flex;align-items:center}
.grid2{display:grid;grid-template-columns:1fr 1fr;gap:12px}
.grid3{display:grid;grid-template-columns:1fr 1fr 1fr;gap:12px}
.mfoot{display:flex;justify-content:flex-end;gap:8px;margin-top:18px}
#editOverlay .mfoot,#logOverlay .mfoot,#gistOverlay .mfoot{position:sticky;bottom:0;background:var(--card);margin:18px -24px -22px;padding:14px 24px 22px;z-index:1}
.err{color:var(--red);font-size:12px;min-height:16px;margin-top:6px}
.histok{color:var(--green);font-weight:700}
.histfail{color:var(--red);font-weight:700}
.snippet{background:#f8fafc;border:1px solid var(--line);border-radius:8px;padding:8px;font-size:12px;color:var(--muted);white-space:pre-wrap;word-break:break-all;margin-top:4px;max-height:120px;overflow:auto}
#toast{position:fixed;bottom:24px;left:50%;transform:translateX(-50%);background:#1f2937;color:#fff;padding:10px 20px;border-radius:10px;font-size:13px;opacity:0;pointer-events:none;transition:.25s;z-index:99}
#toast.show{opacity:1}
.login-box{max-width:340px}
td .muted{margin-top:3px}
#taskBody tr[draggable]{cursor:grab}
#taskBody tr.dragging{opacity:.4}
#taskBody tr.drop-before td{box-shadow:inset 0 2px 0 var(--blue)}
#taskBody tr.drop-after td{box-shadow:inset 0 -2px 0 var(--blue)}
button:disabled{opacity:.55;cursor:wait}
button.spin svg{animation:spin .8s linear infinite}
@keyframes spin{to{transform:rotate(360deg)}}
.badge.running{background:#eff6ff;color:#1d4ed8}
/* 窄屏：表格横向滚动而不是被 panel 的 overflow:hidden 裁掉操作列 */
.table-wrap{overflow-x:auto;-webkit-overflow-scrolling:touch}
.table-wrap table{min-width:840px}
#logBody{overflow-x:auto}
#logBody table{min-width:640px}
@media (max-width:720px){
  header{flex-wrap:wrap;row-gap:8px}
  .brand{white-space:nowrap;flex:none}
  .brand small{display:none}
  header button{white-space:nowrap}
  header{padding:12px 14px}
  main{padding:14px 10px}
  .grid2,.grid3{grid-template-columns:1fr}
  .modal{padding:18px 14px}
  .overlay{padding:10px}
  .stats{grid-template-columns:repeat(2,1fr);gap:10px}
  .filterbar .ftext{flex:1;width:auto;min-width:140px}
}
@media (prefers-reduced-motion:reduce){
  button{transition:none}
  button.spin svg{animation:none}
}

/* ---- 视觉升级：渐变品牌、玻璃顶栏、卡片质感、暗色模式 ---- */
:root{--field:#fff;--hover:#f6f8fc;--head-bg:#fafbfd;--ring:rgba(79,70,229,.16)}
body{font-family:-apple-system,"Segoe UI","Microsoft YaHei","PingFang SC",system-ui,sans-serif;
  background:linear-gradient(180deg,#eef2ff 0,#f4f6fb 220px,var(--bg) 420px);min-height:100vh;
  -webkit-font-smoothing:antialiased}
header{background:rgba(255,255,255,.82);backdrop-filter:blur(14px);-webkit-backdrop-filter:blur(14px);
  border-bottom:1px solid rgba(226,232,240,.7);padding:12px 24px}
.brand{font-size:19px;letter-spacing:-.02em}
.brand-logo{width:34px;height:34px;border-radius:10px;flex:none;display:inline-flex;align-items:center;justify-content:center;
  background:linear-gradient(135deg,#4f46e5,#7c3aed 55%,#2563eb);box-shadow:0 6px 16px rgba(79,70,229,.35)}
.brand-logo svg{width:20px;height:20px}
.brand small{font-size:12px;margin-left:2px}
button{border-radius:10px;padding:7px 15px;font-weight:500;transition:all .16s ease}
button:hover{border-color:#c7d2fe;color:#4f46e5;background:#eef2ff;transform:translateY(-1px)}
button:active{transform:translateY(0)}
button.primary{background:linear-gradient(135deg,#4f46e5,#2563eb);border-color:transparent;color:#fff;
  box-shadow:0 6px 16px rgba(79,70,229,.32)}
button.primary:hover{background:linear-gradient(135deg,#4338ca,#1d4ed8);color:#fff;box-shadow:0 8px 20px rgba(79,70,229,.4)}
button.danger:hover{background:var(--red-bg)}
button.icon{border-radius:9px}
button:focus-visible,input:focus-visible,select:focus-visible,textarea:focus-visible{
  outline:none;border-color:#818cf8;box-shadow:0 0 0 3px var(--ring)}
main{padding:24px}
.stats{gap:16px;margin-bottom:22px}
.stat{border-radius:16px;padding:18px 20px;position:relative;overflow:hidden;
  box-shadow:0 1px 2px rgba(16,24,40,.05),0 8px 24px -12px rgba(16,24,40,.12);transition:transform .16s ease,box-shadow .16s ease}
.stat:hover{transform:translateY(-2px);box-shadow:0 2px 4px rgba(16,24,40,.06),0 14px 30px -12px rgba(16,24,40,.18)}
.stat::before{content:"";position:absolute;left:0;top:0;bottom:0;width:4px;background:linear-gradient(180deg,#4f46e5,#2563eb)}
.stat:nth-child(2)::before{background:linear-gradient(180deg,#16a34a,#059669)}
.stat:nth-child(3)::before{background:linear-gradient(180deg,#d97706,#f59e0b)}
.stat:nth-child(4)::before{background:linear-gradient(180deg,#7c3aed,#db2777)}
.stat .l{font-size:12px;letter-spacing:.04em}
.stat .v{font-size:28px;font-weight:750;letter-spacing:-.02em;font-variant-numeric:tabular-nums}
.panel{border-radius:16px;box-shadow:0 1px 2px rgba(16,24,40,.05),0 12px 32px -16px rgba(16,24,40,.14)}
th{background:var(--head-bg);letter-spacing:.05em;text-transform:uppercase;font-size:11px;padding:13px 16px}
td{padding:13px 16px}
tr:hover td{background:var(--hover)}
.tname{font-size:14px}
.badge{padding:3px 11px;border:1px solid transparent}
.badge.on,.badge.ok{border-color:#bbf7d0}
.badge.fail{border-color:#fecaca}
.filterbar{padding:12px 16px;background:var(--head-bg)}
.filterbar select,.filterbar .ftext,.combo-box,.combo-pop,.combo-add,.frow input,.frow select,.frow textarea{
  background:var(--field);border-radius:10px}
.combo-pop{border-radius:12px}
.combo-item:hover{background:var(--hover)}
.overlay{background:rgba(15,23,42,.5);backdrop-filter:blur(6px);-webkit-backdrop-filter:blur(6px)}
.overlay.show .modal{animation:modalIn .22s cubic-bezier(.21,1.02,.55,1.1)}
@keyframes modalIn{from{opacity:0;transform:translateY(14px) scale(.98)}to{opacity:1;transform:none}}
.modal{border-radius:18px;padding:24px 26px;box-shadow:0 24px 60px -12px rgba(15,23,42,.35)}
.modal h3{font-size:17px;letter-spacing:-.01em}
.snippet{background:var(--hover);border-radius:10px}
#toast{background:rgba(17,24,39,.92);backdrop-filter:blur(8px);border-radius:999px;padding:11px 22px;
  box-shadow:0 12px 32px rgba(15,23,42,.35);transform:translate(-50%,8px)}
#toast.show{transform:translate(-50%,0)}
.empty{padding:56px 0}
.empty .big{font-size:42px;filter:grayscale(.15)}
.skel td{padding:16px}
.skel-bar{height:14px;border-radius:7px;background:linear-gradient(90deg,var(--gray-bg) 25%,var(--line) 50%,var(--gray-bg) 75%);
  background-size:200% 100%;animation:skel 1.2s infinite}
@keyframes skel{to{background-position:-200% 0}}
::-webkit-scrollbar{width:10px;height:10px}
::-webkit-scrollbar-thumb{background:#cbd5e1;border-radius:8px;border:2px solid transparent;background-clip:content-box}
::-webkit-scrollbar-thumb:hover{background:#94a3b8;border:2px solid transparent;background-clip:content-box}
@media (prefers-color-scheme:dark){
  :root{--bg:#0b1120;--card:#111827;--line:#1f2937;--txt:#e5e7eb;--muted:#94a3b8;
    --green:#4ade80;--green-bg:#052e16;--red:#f87171;--red-bg:#450a0a;--amber:#fbbf24;--amber-bg:#451a03;
    --gray-bg:#1f2937;--purple:#c4b5fd;--purple-bg:#2e1065;--field:#0f172a;--hover:#16213a;--head-bg:#0f172a;
    --ring:rgba(129,140,248,.28);--shadow:0 1px 3px rgba(0,0,0,.4)}
  body{background:linear-gradient(180deg,#111a33 0,#0b1120 260px)}
  header{background:rgba(17,24,39,.82);border-bottom-color:rgba(31,41,55,.8)}
  button:hover{background:#1e1b4b;border-color:#4338ca;color:#c7d2fe}
  button.icon:hover{background:#1e1b4b}
    .badge.running{background:#172554;color:#93c5fd}
  ::-webkit-scrollbar-thumb{background:#334155;border:2px solid transparent;background-clip:content-box}
}
.hidden{display:none!important}
</style>
</head>
<body>
<header>
  <div class="brand"><span class="brand-logo"><svg viewBox="0 0 64 64" fill="none" stroke="#fff" stroke-width="5" stroke-linecap="round" stroke-linejoin="round"><circle cx="32" cy="32" r="21"/><path d="M32 19v14l10 6"/></svg></span>web-cron <small>多功能定时任务管理</small></div>
  <div class="hd-actions">
    <button id="btnExport">导出备份</button>
    <button id="btnImport">导入备份</button>
    <button id="btnGist">Gist 同步</button>
    <button id="btnLogout" class="hidden">退出登录</button>
    <button id="btnNew" class="primary">＋ 新建任务</button>
  </div>
</header>
<main>
  <section class="stats">
    <div class="stat"><div class="l">任务总数</div><div class="v" id="stTasks">-</div></div>
    <div class="stat"><div class="l">运行中</div><div class="v" id="stEnabled">-</div></div>
    <div class="stat"><div class="l">24h 成功率</div><div class="v" id="stRate">-</div></div>
    <div class="stat"><div class="l">24h 执行次数</div><div class="v" id="stRuns">-</div></div>
  </section>
  <section class="panel">
    <div class="filterbar hidden" id="filterBar">
      <input id="filterText" class="ftext" placeholder="搜索名称/URL" oninput="scheduleRender()">
      <select id="filterEnabled" onchange="render(LASTDATA)">
        <option value="">全部状态</option><option value="1">运行中</option><option value="0">已暂停</option>
      </select>
      <select id="filterGroup" onchange="render(LASTDATA)"></select>
      <button class="mini" onclick="resetFilter()">清空</button>
      <span class="muted" id="filterCount"></span>
    </div>
    <div class="table-wrap"><table>
      <thead><tr>
        <th style="width:80px">状态</th><th>任务</th><th style="width:170px">调度规则</th>
        <th style="width:190px">上次执行</th><th style="width:160px">下次执行</th>
        <th style="width:210px;text-align:right">操作</th>
      </tr></thead>
      <tbody id="taskBody"><tr class="skel"><td colspan="6"><div class="skel-bar"></div></td></tr><tr class="skel"><td colspan="6"><div class="skel-bar" style="width:72%"></div></td></tr><tr class="skel"><td colspan="6"><div class="skel-bar" style="width:55%"></div></td></tr></tbody>
    </table></div>
    <div class="empty hidden" id="emptyBox"><div class="big">📭</div>还没有任务，点击右上角「新建任务」添加第一个定时访问任务</div>
    <div class="empty hidden" id="noMatchBox"><div class="big">🔍</div>当前筛选条件下没有匹配的任务</div>
  </section>
</main>

<div class="overlay" id="editOverlay" data-dismiss="outside">
  <div class="modal">
    <h3 id="editTitle">新建任务</h3>
    <div class="grid2">
      <div class="frow"><label>任务名称 *</label><input id="fName" placeholder="例：站点保活"></div>
      <div class="frow"><label>所属分组</label>
        <input type="hidden" id="fGroup">
        <div class="combo" id="groupCombo">
          <div class="combo-box" id="groupComboBox" onclick="groupComboToggle()"><span id="groupComboLabel">无分组</span><span class="combo-caret">▾</span></div>
          <div class="combo-pop hidden" id="groupComboPop">
            <div id="groupComboItems"></div>
            <div class="combo-add">
              <input id="groupAddInput" placeholder="自定义分组…" onkeydown="if(event.key==='Enter'){event.preventDefault();groupComboAdd();}">
              <button type="button" class="mini" onclick="groupComboAdd()" title="添加分组">＋</button>
            </div>
          </div>
        </div>
      </div>
    </div>
    <div class="frow"><label>访问地址 URL *</label><input id="fUrl" placeholder="https://example.com/ping"></div>
    <div class="grid3">
      <div class="frow"><label>请求方法</label><select id="fMethod"><option>GET</option><option>POST</option><option>PUT</option><option>DELETE</option><option>HEAD</option><option>PATCH</option></select></div>
      <div class="frow"><label>超时（秒，1-120）</label><input id="fTimeout" type="number" value="30" min="1" max="120"></div>
      <div class="frow"><label>失败重试次数（0-5）</label><input id="fRetries" type="number" value="0" min="0" max="5"></div>
    </div>
    <div class="frow"><label>随机加时（分钟，0-1440，0=关闭）</label><input id="fJitter" type="number" value="0" min="0" max="1440"><div class="muted">每次触发前在 0~N 分钟内取随机数累加到固定触发时间，固定间隔与 Cron 均生效，每次触发重新随机</div></div>
    <div class="grid2">
      <div class="frow"><label>调度方式</label>
        <select id="fStype" onchange="document.getElementById('intervalBox').classList.toggle('hidden',this.value!=='interval');document.getElementById('cronBox').classList.toggle('hidden',this.value!=='cron')">
          <option value="interval">固定间隔（每 N 分钟）</option><option value="cron">Cron 表达式（分 时 日 月 周）</option>
        </select>
      </div>
      <div class="frow" id="intervalBox"><label>间隔（分钟，≥1）</label><input id="fInterval" type="number" value="5" min="1"></div>
      <div class="frow hidden" id="cronBox"><label>Cron 表达式（5 段式，按设置时区判定）</label><input id="fCron" placeholder="*/5 * * * *"></div>
    </div>
    <div class="frow"><label>请求头（每行 Key: Value，或 JSON 对象，可覆盖默认浏览器头）</label><textarea id="fHeaders" placeholder="Authorization: Bearer xxx"></textarea></div>
    <div class="frow"><label>请求体 Body（非 GET 时生效，可选）</label><textarea id="fBody" placeholder="{&quot;keepalive&quot;: true}"></textarea></div>
    <div class="err" id="editErr"></div>
    <div class="mfoot"><button onclick="tryCloseEdit()">取消</button><button class="primary" id="btnSave">保存</button></div>
  </div>
</div>

<div class="overlay" id="logOverlay" data-dismiss="outside">
  <div class="modal" style="max-width:760px">
    <h3 id="logTitle">执行日志</h3>
    <div id="logBody"></div>
    <div class="mfoot"><button class="danger" id="btnClearLog" onclick="clearLog(this)">清空日志</button><button onclick="document.getElementById('logOverlay').classList.remove('show')">关闭</button></div>
  </div>
</div>

<div class="overlay" id="gistOverlay" data-dismiss="outside">
  <div class="modal" style="max-width:500px">
    <h3>☁️ Gist 同步</h3>
    <div class="muted" style="margin-bottom:12px">把任务配置备份到 GitHub 私密 Gist，在多个部署之间同步。</div>
    <div class="frow"><label>GitHub Token（ghp_ xxx）</label><input id="gToken" type="password" autocomplete="off" placeholder="ghp_xxxxxxxx"></div>
    <div class="frow"><label>Gist ID（留空即可，首次上传自动创建并回填）</label><input id="gGistId" placeholder="留空则上传时自动创建新 Gist"></div>
    <div class="frow" style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
      <label class="checkline" style="display:flex;align-items:center;font-size:13px;font-weight:400;color:var(--txt);margin:0"><input type="checkbox" id="gAuto"> 自动同步</label>
      <span class="muted">每</span>
      <input id="gInterval" type="number" value="5" min="1" max="1440" style="width:76px">
      <span class="muted">分钟检查一次（1-1440）</span>
    </div>
    <div class="muted" id="gStatus" style="margin:2px 0 0"></div>
    <div class="err" id="gistErr"></div>
    <div class="mfoot"><button onclick="document.getElementById('gistOverlay').classList.remove('show')">取消</button><button id="btnGistSave">保存配置</button><button id="btnGistPull">⬇ 从 Gist 下载</button><button id="btnGistPush" class="primary">⬆ 上传到 Gist</button></div>
  </div>
</div>

<div class="overlay" id="loginOverlay">
  <div class="modal login-box">
    <h3>🔐 web-cron 管理登录</h3>
    <div class="frow"><label>访问密码</label><input id="loginPwd" type="password" onkeydown="if(event.key==='Enter')doLogin()"></div>
    <div class="err" id="loginErr"></div>
    <div class="mfoot"><button class="primary" onclick="doLogin()">登录</button></div>
  </div>
</div>

<div id="toast"></div>
<input type="file" id="importFile" accept=".json" class="hidden">

<script>
let TASKS = [], TZ = 'UTC', editingId = null, authRequired = false;
function $(id){ return document.getElementById(id); }
function esc(s){ return String(s == null ? '' : s).replace(/[&<>"']/g, function(c){ return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]; }); }
var fmtCache={};
function fmt(ts){
  if(!ts) return '';
  try{
    // formatter 构造很贵且每行调用两次，旧实现每次新建；按时区缓存复用
    var f=fmtCache[TZ];
    if(!f){
      f=new Intl.DateTimeFormat('zh-CN',{timeZone:TZ,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false});
      fmtCache[TZ]=f;
    }
    return f.format(new Date(ts)).replace(/\//g,'-');
  }
  catch(e){ return new Date(ts).toISOString(); }
}
function hdr(){ return {'Content-Type':'application/json'}; }
try{ localStorage.removeItem('cw_pwd'); }catch(_){} // 旧版明文密码残留，认证已改 HttpOnly cookie
function toast(msg){ var t=$('toast'); t.textContent=msg; t.classList.add('show'); clearTimeout(t._h); t._h=setTimeout(function(){t.classList.remove('show');},2200); }

// ---- 刷新与反馈优化 ----
// 搜索输入去抖：旧实现每个按键都全量重建任务表 DOM，任务多时打字发涩。
var renderTimer=null;
function scheduleRender(){
  clearTimeout(renderTimer);
  renderTimer=setTimeout(function(){ render(LASTDATA); },120);
}
// 数据与筛选条件都没变时跳过整表重建（每 15 秒自动刷新大多数时候无变化，
// 旧实现照样重建 tbody、分组下拉，hover/选中/滚动位置都被打断）。
function renderSig(d){
  var ft=document.getElementById('filterText');
  var fm=document.getElementById('filterMode');
  var fe=document.getElementById('filterEnabled');
  var fg=document.getElementById('filterGroup');
  return JSON.stringify(d)+'|'+(ft?ft.value:'')+'|'+(fm?fm.value:'')+'|'+(fe?fe.value:'')+'|'+(fg?fg.value:'');
}
function setBusy(btn,on){
  if(!btn) return;
  btn.disabled=on;
  btn.classList.toggle('spin',on);
}

async function api(path, opts){
  opts = opts || {};
  var timeoutMs = opts.timeoutMs === undefined ? 30000 : opts.timeoutMs;
  delete opts.timeoutMs;
  opts.headers = Object.assign({}, hdr(), opts.headers || {});
  var ctrl = null, timer = null;
  if(timeoutMs > 0 && typeof AbortController !== 'undefined'){
    ctrl = new AbortController();
    opts.signal = ctrl.signal;
    timer = setTimeout(function(){ ctrl.abort(); }, timeoutMs);
  }
  try{
    var r = await fetch(path, opts);
    if(r.status===401){ $('loginOverlay').classList.add('show'); throw new Error('unauthorized'); }
    var d = await r.json().catch(function(){return {};});
    if(!r.ok) throw new Error(d.error || ('HTTP '+r.status));
    return d;
  }catch(e){
    if(e && e.name==='AbortError') throw new Error('请求超时，请稍后重试');
    throw e;
  }finally{
    if(timer) clearTimeout(timer);
  }
}
async function doLogin(){
  var btn = document.querySelector('#loginOverlay .primary');
  if(btn && btn.disabled) return;
  if(btn) btn.disabled = true;
  try{
    var r = await fetch('/api/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({password:$('loginPwd').value})});
    var d = await r.json().catch(function(){return {};});
    if(!r.ok) throw new Error(d.error || '密码错误');
    $('loginPwd').value='';
    $('loginOverlay').classList.remove('show'); $('loginErr').textContent=''; load();
  }catch(e){ $('loginErr').textContent=e.message || '密码错误'; }
  finally{ if(btn) btn.disabled = false; }
}
function schedText(t){ return t.schedule_type==='cron' ? 'cron: '+t.cron_expr : '每 '+t.interval_minutes+' 分钟'; }
function distinctGroups(tasks){
  var gs=[];
  for(var i=0;i<tasks.length;i++){ var g=tasks[i].group; if(g && gs.indexOf(g)<0) gs.push(g); }
  return gs.sort();
}
// 筛选匹配文本：名称 + URL
function taskMatchText(t){
  return ((t.name||'')+' '+(t.url||'')).toLowerCase();
}
function resetFilter(){
  $('filterText').value=''; $('filterEnabled').value=''; $('filterGroup').value='';
  render(LASTDATA);
}
// 自定义分组下拉（combobox）：fGroup 隐藏 input 存值；面板内每项带 改/删，
// 重命名/删除走 /api/tasks/batch-group 作用于整组任务（重命名撞名即合并，先确认）。
var sessionGroups=[]; // 经 ＋ 新建、尚未随任务保存的分组（自动刷新重建选项时保留）
var renamingGroup=null;
function refreshGroupCombo(){
  var v=$('fGroup').value||'';
  var gs=distinctGroups(TASKS).slice();
  for(var i=0;i<sessionGroups.length;i++) if(gs.indexOf(sessionGroups[i])<0) gs.push(sessionGroups[i]);
  gs.sort();
  $('groupComboLabel').textContent = v || '无分组';
  var html='<div class="combo-item"><span class="cname'+(v?'':' on')+'" data-v="" onclick="groupComboPick(this)">无分组</span></div>';
  for(var i=0;i<gs.length;i++){
    var g=gs[i], gv=esc(g);
    if(renamingGroup===g){
      html+='<div class="combo-item"><div class="combo-rename">'+
        '<input id="groupRenameInput" value="'+gv+'" onkeydown="if(event.key===\'Enter\'){event.preventDefault();groupRenameApply();}else if(event.key===\'Escape\'){renamingGroup=null;refreshGroupCombo();}">'+
        '<button class="mini" onclick="groupRenameApply()" title="确认修改">✓</button></div></div>';
    }else{
      html+='<div class="combo-item"><span class="cname'+(g===v?' on':'')+'" data-v="'+gv+'" onclick="groupComboPick(this)" title="'+gv+'">'+gv+'</span>'+
        '<button class="mini" data-v="'+gv+'" onclick="groupRenameStart(this)" title="重命名">'+svgIcon('edit')+'</button>'+
        '<button class="mini" data-v="'+gv+'" onclick="groupDelete(this)" title="删除分组">'+svgIcon('del')+'</button></div>';
    }
  }
  $('groupComboItems').innerHTML=html;
}
function groupComboToggle(){
  var pop=$('groupComboPop');
  if(pop.classList.contains('hidden')){
    renamingGroup=null;
    refreshGroupCombo();
    $('groupAddInput').value='';
    pop.classList.remove('hidden');
  }else{
    pop.classList.add('hidden');
  }
}
function groupComboPick(el){
  $('fGroup').value = el.getAttribute('data-v');
  refreshGroupCombo();
  $('groupComboPop').classList.add('hidden');
}
function groupComboAdd(){
  var inp=$('groupAddInput');
  var name=(inp.value||'').trim();
  if(!name) return;
  if(sessionGroups.indexOf(name)<0) sessionGroups.push(name);
  $('fGroup').value=name;
  refreshGroupCombo();
  $('groupComboPop').classList.add('hidden');
}
function groupRenameStart(btn){
  renamingGroup=btn.getAttribute('data-v');
  refreshGroupCombo();
  var inp=$('groupRenameInput');
  if(inp){ inp.focus(); inp.select(); }
}
async function groupRenameApply(){
  var from=renamingGroup;
  if(!from) return;
  var to=($('groupRenameInput').value||'').trim();
  if(!to || to===from){ renamingGroup=null; refreshGroupCombo(); return; }
  var merge=distinctGroups(TASKS).indexOf(to)>=0;
  if(merge && !confirm('分组「'+to+'」已存在，重命名将把两组合并，确认？')) return;
  var ids=TASKS.filter(function(t){return t.group===from;}).map(function(t){return t.id;});
  if(!ids.length){
    // 会话内 ＋ 新建、尚未随任务保存的分组：无任务可批量改，本地改名即可
    var si=sessionGroups.indexOf(from);
    if(si>=0) sessionGroups[si]=to;
    if($('fGroup').value===from) $('fGroup').value=to;
    renamingGroup=null;
    refreshGroupCombo();
    toast('已重命名');
    return;
  }
  try{
    await api('/api/tasks/batch-group',{method:'POST',body:JSON.stringify({ids:ids,group:to})});
    renamingGroup=null;
    var si=sessionGroups.indexOf(from);
    if(si>=0) sessionGroups[si]=to;
    if($('fGroup').value===from) $('fGroup').value=to; // 正在编辑的任务若属于该组，同步当前值
    toast('已重命名'+(merge?'（两组已合并）':''));
    await load();
    refreshGroupCombo();
  }catch(e){ toast('重命名失败: '+e.message); }
}
async function groupDelete(btn){
  var name=btn.getAttribute('data-v');
  var ids=TASKS.filter(function(t){return t.group===name;}).map(function(t){return t.id;});
  if(!ids.length){
    // 会话内新建、无任务的分组：本地移除即可
    var si=sessionGroups.indexOf(name);
    if(si>=0) sessionGroups.splice(si,1);
    if($('fGroup').value===name) $('fGroup').value='';
    refreshGroupCombo();
    toast('分组已删除');
    return;
  }
  if(!confirm('删除分组「'+name+'」？其中 '+ids.length+' 个任务将变为无分组（任务本身保留）。')) return;
  try{
    await api('/api/tasks/batch-group',{method:'POST',body:JSON.stringify({ids:ids,group:''})});
    var si=sessionGroups.indexOf(name);
    if(si>=0) sessionGroups.splice(si,1);
    if($('fGroup').value===name) $('fGroup').value='';
    toast('分组已删除');
    await load();
    refreshGroupCombo();
  }catch(e){ toast('删除失败: '+e.message); }
}
function lastBadge(t){
  if(t.last_run_at == null) return '<span class="badge idle">未运行</span>';
  if(t.last_ok===1) return '<span class="badge ok">✓ '+(t.last_status_code==null?'-':t.last_status_code)+' · '+t.last_duration_ms+'ms</span>';
  return '<span class="badge fail" title="'+esc(t.last_error||'')+'">✗ '+(t.last_status_code==null?'-':t.last_status_code)+' · '+esc(t.last_error||'失败')+'</span>';
}
function render(d){
  if(!d) return;
  TASKS = d.tasks; TZ = d.timezone || 'UTC'; authRequired = d.auth_required;
  LASTDATA = d;
  var sig=renderSig(d);
  if(sig===render._sig) return;
  render._sig=sig;
  if(authRequired) $('btnLogout').classList.remove('hidden');
  var s=d.stats;
  $('stTasks').textContent=s.tasks; $('stEnabled').textContent=s.enabled;
  $('stRate').textContent=(s.rate24==null?'—':s.rate24+'%'); $('stRuns').textContent=s.runs24;
  // 筛选：分组下拉重建（还原当前选择），关键字/状态/分组叠加过滤
  var gs=distinctGroups(TASKS);
  var sel=$('filterGroup'), cur=sel.value;
  var oh='<option value="">全部分组</option><option value="__none__">（无分组）</option>';
  for(var i=0;i<gs.length;i++) oh+='<option value="'+esc(gs[i])+'">'+esc(gs[i])+'</option>';
  sel.innerHTML=oh; sel.value=cur;
  var fg=sel.value;
  var ft=($('filterText').value||'').trim().toLowerCase();
  var fe=$('filterEnabled').value;
  var list=TASKS.filter(function(t){
    if(ft && taskMatchText(t).indexOf(ft)<0) return false;
    if(fe && String(t.enabled)!==fe) return false;
    if(fg==='__none__') return !t.group;
    if(fg && t.group!==fg) return false;
    return true;
  });
  $('filterBar').classList.toggle('hidden', TASKS.length===0);
  $('filterCount').textContent = (ft||fe||fg) ? ('匹配 '+list.length+'/'+TASKS.length) : ('共 '+TASKS.length+' 个');
  $('taskBody').innerHTML = list.map(function(t){
    var grp=t.group?'<span class="badge idle" style="margin-left:6px">'+esc(t.group)+'</span>':'';
    return '<tr draggable="true" data-id="'+t.id+'">'+
      '<td>'+(t.enabled?'<span class="badge on">● 运行中</span>':'<span class="badge off">⏸ 已暂停</span>')+'</td>'+
      '<td><span class="tname">'+esc(t.name)+'</span>'+grp+'<span class="turl" title="'+esc(t.url)+'">'+esc(t.method)+' '+esc(t.url)+'</span></td>'+
      '<td>'+esc(schedText(t))+(t.retries>0?'<div class="muted">失败重试 '+t.retries+' 次</div>':'')+(t.jitter_minutes>0?'<div class="muted">+ 随机 0~'+t.jitter_minutes+' 分钟</div>':'')+'</td>'+
      '<td>'+lastBadge(t)+'<div class="muted">'+esc(t.last_run_at_str||'')+'</div></td>'+
      '<td class="muted">'+(t.enabled?esc(t.next_run_at_str||'等待调度'):'—')+'</td>'+
      '<td><div class="ops">'+
        '<button class="icon" title="立即执行" onclick="runNow('+t.id+',this)">'+svgIcon('play')+'</button>'+
        '<button class="icon" title="'+(t.enabled?'暂停':'启动')+'" onclick="toggleTask('+t.id+',this)">'+svgIcon(t.enabled?'pause':'power')+'</button>'+
        '<button class="icon" title="执行日志" onclick="showLog('+t.id+')">'+svgIcon('log')+'</button>'+
        '<button class="icon" title="编辑" onclick="openEdit('+t.id+')">'+svgIcon('edit')+'</button>'+
        '<button class="icon danger" title="删除" onclick="delTask('+t.id+',this)">'+svgIcon('del')+'</button>'+
      '</div></td></tr>';
  }).join('');
  $('emptyBox').classList.toggle('hidden', TASKS.length>0);
  $('noMatchBox').classList.toggle('hidden', !(TASKS.length>0 && list.length===0));
}
var LAST=null, LASTDATA=null, dragBusy=false, loadBusy=false, loadQueued=false;
async function load(){
  if(dragBusy) return;  // 拖拽进行中跳过刷新，避免 render 打断拖拽
  if(loadBusy){ loadQueued=true; return; }  // 慢链路下防请求堆叠/乱序渲染
  loadBusy=true;
  try{ LAST=await api('/api/tasks'); render(LAST); }
  catch(e){ if(e.message!=='unauthorized') toast('加载失败: '+e.message); }
  finally{
    loadBusy=false;
    if(loadQueued){ loadQueued=false; load(); }
  }
}
function loadAuto(){
  if(document.hidden || dragBusy) return;
  if(document.querySelector('.overlay.show')) return;  // 弹窗打开时不打断编辑/重命名
  load();
}
document.addEventListener('visibilitychange',function(){ if(!document.hidden) loadAuto(); });
function svgIcon(n){
  var P={
    play:'<polygon points="6 4 20 12 6 20 6 4"/>',
    pause:'<line x1="9" y1="5" x2="9" y2="19"/><line x1="15" y1="5" x2="15" y2="19"/>',
    power:'<path d="M18.36 6.64a9 9 0 1 1-12.73 0"/><line x1="12" y1="2" x2="12" y2="12"/>',
    log:'<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="9" y1="13" x2="15" y2="13"/><line x1="9" y1="17" x2="13" y2="17"/>',
    edit:'<path d="M17 3a2.8 2.8 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5z"/>',
    del:'<polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/>'
  };
  return '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">'+P[n]+'</svg>';
}
async function saveReorder(ids){
  try{ await api('/api/tasks/reorder',{method:'POST',body:JSON.stringify({ids:ids})}); toast('排序已保存'); }
  catch(e){ toast('排序保存失败: '+e.message); }
  load();
}
(function(){  // 任务列表拖拽排序：事件委托挂在 tbody 上，render 重建行不影响监听
  var tb=document.getElementById('taskBody'); var dragId=null;
  function rowOf(e){ var el=e.target; return el && el.closest ? el.closest('tr') : null; }
  tb.addEventListener('dragstart',function(e){
    var tr=rowOf(e); if(!tr||!tr.getAttribute('data-id')) return;
    dragId=+tr.getAttribute('data-id'); dragBusy=true;
    tr.classList.add('dragging'); e.dataTransfer.effectAllowed='move';
    try{ e.dataTransfer.setData('text/plain',String(dragId)); }catch(_){}
  });
  tb.addEventListener('dragover',function(e){
    if(dragId==null) return;
    var tr=rowOf(e); if(!tr) return;
    var dst=+tr.getAttribute('data-id');
    if(!dst||dst===dragId) return;
    e.preventDefault(); e.dataTransfer.dropEffect='move';
    var r=tr.getBoundingClientRect();
    var before=e.clientY-r.top<r.height/2;
    tr.classList.toggle('drop-before',before);
    tr.classList.toggle('drop-after',!before);
  });
  tb.addEventListener('dragleave',function(e){
    var tr=rowOf(e); if(tr) tr.classList.remove('drop-before','drop-after');
  });
  tb.addEventListener('drop',function(e){
    if(dragId==null) return;
    e.preventDefault();
    var tr=rowOf(e); if(!tr) return;
    var dst=+tr.getAttribute('data-id');
    var r=tr.getBoundingClientRect();
    var before=e.clientY-r.top<r.height/2;
    if(dst&&dst!==dragId&&LAST){
      var ids=LAST.tasks.map(function(t){return t.id;}).filter(function(i){return i!==dragId;});
      var idx=ids.indexOf(dst);
      if(idx>=0){
        ids.splice(before?idx:idx+1,0,dragId);
        var byId={}; LAST.tasks.forEach(function(t){byId[t.id]=t;});
        LAST.tasks=ids.map(function(i){return byId[i];});
        render(LAST);      // 乐观更新：先按新顺序渲染，保存失败由 load() 回滚
        saveReorder(ids);
      }
    }
  });
  tb.addEventListener('dragend',function(){
    dragId=null; dragBusy=false;
    Array.prototype.forEach.call(tb.querySelectorAll('tr'),function(x){
      x.classList.remove('dragging','drop-before','drop-after');
    });
    load();
  });
})();
function taskById(id){ return TASKS.find(function(t){return t.id===id;}) || {}; }
var editSeq = 0;
function fillEditForm(t){
  $('fName').value=t.name||''; $('fGroup').value=t.group||''; refreshGroupCombo(); $('fUrl').value=t.url||''; $('fMethod').value=t.method||'GET';
  $('fTimeout').value=t.timeout_seconds==null?30:t.timeout_seconds;
  $('fRetries').value=t.retries==null?0:t.retries;
  $('fStype').value=t.schedule_type||'interval';
  $('fInterval').value=t.interval_minutes==null?5:t.interval_minutes;
  $('fJitter').value=t.jitter_minutes==null?0:t.jitter_minutes;
  $('fCron').value=t.cron_expr||''; $('fHeaders').value=t.headers||''; $('fBody').value=t.body||'';
  $('fStype').dispatchEvent(new Event('change'));
}
async function openEdit(id){
  var seq = ++editSeq;
  editingId=id; $('editErr').textContent=''; $('editTitle').textContent=id?'编辑任务':'新建任务';
  fillEditForm(id ? taskById(id) : {}); // 先用列表数据占位，详情回来再补 headers/body
  $('editOverlay').classList.add('show');
  editSnapshot = formSnapshot();
  if(!id) return;
  try{
    var r = await api('/api/tasks/'+id);
    if(seq !== editSeq || editingId !== id) return; // 快速切换编辑对象时旧响应不串表单
    fillEditForm(r.task || {});
    editSnapshot = formSnapshot();
  }catch(e){
    if(seq === editSeq) $('editErr').textContent='加载任务详情失败: '+e.message;
  }
}
// 编辑弹窗：有未保存改动时，点遮罩 / Esc / 取消 都先二次确认，避免误关丢输入。
var editSnapshot = null;
function formSnapshot(){
  var els = document.querySelectorAll('#editOverlay input, #editOverlay select, #editOverlay textarea');
  var out = [];
  for(var i=0;i<els.length;i++){
    var e = els[i];
    out.push([e.id||e.name||('x'+i), e.type === 'checkbox' ? (e.checked ? '1' : '0') : e.value]);
  }
  return JSON.stringify(out);
}
function editDirty(){
  var el = document.getElementById('editOverlay');
  if(!el || !el.classList.contains('show') || editSnapshot === null) return false;
  return formSnapshot() !== editSnapshot;
}
function tryCloseEdit(){
  if(editDirty() && !confirm('有未保存的修改，确定要关闭吗？')) return;
  closeEdit();
}
function closeEdit(){ $('editOverlay').classList.remove('show'); editingId=null; editSnapshot=null; }
async function save(){
  var btn=$('btnSave');
  if(btn.disabled) return;  // 防连点重复创建任务
  btn.disabled=true; btn.textContent='保存中…';
  var payload={ name:$('fName').value, group:$('fGroup').value, url:$('fUrl').value, method:$('fMethod').value,
    timeout_seconds:+$('fTimeout').value, retries:+$('fRetries').value,
    schedule_type:$('fStype').value, interval_minutes:+$('fInterval').value,
    jitter_minutes:+$('fJitter').value||0,
    cron_expr:$('fCron').value, headers:$('fHeaders').value, body:$('fBody').value };
  try{
    if(editingId) await api('/api/tasks/'+editingId,{method:'PUT',body:JSON.stringify(payload)});
    else await api('/api/tasks',{method:'POST',body:JSON.stringify(payload)});
    closeEdit(); toast('已保存'); load();
  }catch(e){ $('editErr').textContent=e.message; }
  finally{ btn.disabled=false; btn.textContent='保存'; }
}
async function runNow(id,btn){
  if(btn && btn.disabled) return;
  setBusy(btn,true);
  toast('正在执行…');
  try{
    var r=await api('/api/tasks/'+id+'/run',{method:'POST',timeoutMs:0});
    if(r.result.ok) toast('✓ 执行成功 · HTTP '+r.result.status_code+' · '+r.result.duration_ms+'ms');
    else toast('✗ 执行失败 · '+(r.result.error||('HTTP '+r.result.status_code)));
    await load();
  }catch(e){ toast('执行失败: '+e.message); }
  finally{ setBusy(btn,false); }
}
async function toggleTask(id,btn){
  if(btn && btn.disabled) return;
  setBusy(btn,true);
  try{ await api('/api/tasks/'+id+'/toggle',{method:'POST'}); await load(); }
  catch(e){ toast(e.message); }
  finally{ setBusy(btn,false); }
}
async function delTask(id,btn){
  var t=taskById(id);
  if(!confirm('确定删除任务「'+t.name+'」？其执行历史也将删除。')) return;
  setBusy(btn,true);
  try{ await api('/api/tasks/'+id,{method:'DELETE'}); toast('已删除'); await load(); }
  catch(e){ toast(e.message); }
  finally{ setBusy(btn,false); }
}
var currentLogId=null, currentLogName='';
async function showLog(id){
  var t=taskById(id);
  currentLogId=id; currentLogName=t.name||'';
  $('logTitle').textContent='📜 执行日志 — '+t.name;
  $('logBody').innerHTML='<div class="muted">加载中…</div>';
  $('logOverlay').classList.add('show');
  try{
    var r=await api('/api/tasks/'+id+'/history?limit=50');
    if(currentLogId!==id) return; // 快速切换任务时旧响应不覆盖新标题
    $('logBody').innerHTML = r.history.length===0 ? '<div class="empty">暂无执行记录</div>' :
      '<table><thead><tr><th>时间</th><th>结果</th><th>状态码</th><th>耗时</th><th>详情</th></tr></thead><tbody>'+
      r.history.map(function(h){
        return '<tr><td class="muted" style="white-space:nowrap">'+esc(h.run_at_str)+'</td>'+
          '<td>'+(h.ok?'<span class="histok">成功</span>':'<span class="histfail">失败</span>')+'</td>'+
          '<td>'+(h.status_code==null?'-':h.status_code)+'</td><td>'+h.duration_ms+'ms</td>'+
          '<td><div class="muted">'+esc(h.error||'')+'</div>'+(h.snippet?'<div class="snippet">'+esc(h.snippet)+'</div>':'')+'</td></tr>';
      }).join('')+'</tbody></table>';
  }catch(e){ $('logBody').innerHTML='<div class="err">'+esc(e.message)+'</div>'; }
}
async function clearLog(btn){
  if(currentLogId==null || (btn && btn.disabled)) return;
  if(!confirm('确定清空任务「'+currentLogName+'」的全部执行日志吗？此操作不可恢复。')) return;
  setBusy(btn,true);
  try{
    var r=await api('/api/tasks/'+currentLogId+'/history',{method:'DELETE'});
    $('logBody').innerHTML='<div class="empty">暂无执行记录</div>';
    toast('已清空 '+(r.cleared||0)+' 条日志');
    load();
  }catch(e){ toast('清空失败: '+e.message); }
  finally{ setBusy(btn,false); }
}
async function doExport(){
  try{
    var r=await fetch('/api/export',{headers:hdr()});
    if(!r.ok) throw new Error('HTTP '+r.status);
    var blob=await r.blob(), a=document.createElement('a');
    a.href=URL.createObjectURL(blob); a.download='web-cron_backup.json'; a.click();
    setTimeout(function(){URL.revokeObjectURL(a.href);},1000);
  }catch(e){ toast('导出失败: '+e.message); }
}
$('btnSave').onclick=save;
// 分组下拉面板：点击面板外自动收起
// 面板外点击自动收起。注意：点 改/删 后 refreshGroupCombo 会重建面板内容，原按钮节点已
// 分离，contains(e.target) 会误判为面板外点击把面板瞬间收起——改用 composedPath 判定。
document.addEventListener('click', function(e){
  var pop=$('groupComboPop');
  if(pop && !pop.classList.contains('hidden')){
    var path=e.composedPath ? e.composedPath() : [];
    if(path.indexOf($('groupCombo'))<0) pop.classList.add('hidden');
  }
});
$('btnNew').onclick=function(){openEdit(null);};
$('btnLogout').onclick=async function(){
  try{ await fetch('/api/logout',{method:'POST'}); }catch(_){}
  location.reload();
};
$('btnExport').onclick=doExport;
$('btnImport').onclick=function(){ $('importFile').click(); };
$('importFile').onchange=async function(ev){
  var f=ev.target.files[0]; if(!f) return;
  if(f.size>10*1024*1024){ toast('导入文件过大（最多 10MB）'); ev.target.value=''; return; }
  try{
    var text=await f.text();
    var r=await api('/api/import',{method:'POST',body:text});
    toast('导入完成：成功 '+r.imported+' 个，跳过 '+r.skipped+' 个'); load();
  }catch(e){ toast('导入失败: '+e.message); }
  ev.target.value='';
};
// ---- Gist 同步：先保存弹窗里的配置再执行上传/下载，改完 Token 直接点即可 ----
function closeGist(){ document.getElementById('gistOverlay').classList.remove('show'); }
function gistBtnsBusy(on){
  ['btnGistSave','btnGistPush','btnGistPull'].forEach(function(id){
    var b=$(id); if(b) b.disabled=on;
  });
}
function openGist(){
  $('gistErr').textContent='';
  $('gistOverlay').classList.add('show');
  gistBtnsBusy(true); // 回填完成前禁用，防把空配置覆盖回服务端
  api('/api/gist').then(function(g){
    $('gToken').value=''; $('gToken').placeholder=g.token_hint||'ghp_xxxxxxxx';
    $('gGistId').value=g.gist_id||'';
    $('gAuto').checked=!!g.auto; $('gInterval').value=g.interval_min==null?5:g.interval_min;
    $('gStatus').textContent=g.last_result?('上次同步：'+(g.synced_at?fmt(g.synced_at):'')+' · '+g.last_result):'';
  }).catch(function(e){ $('gistErr').textContent=e.message; })
  .then(function(){ gistBtnsBusy(false); });
}
async function gistSaveCfg(){
  await api('/api/gist',{method:'PUT',body:JSON.stringify({
    token:$('gToken').value,gist_id:$('gGistId').value,
    auto:$('gAuto').checked?1:0,interval_min:+$('gInterval').value||5})});
}
async function gistPush(){
  try{
    $('gistErr').textContent='';
    await gistSaveCfg();
    var r=await api('/api/gist/push',{method:'POST',timeoutMs:60000});
    $('gGistId').value=r.gist_id||$('gGistId').value;
    toast(r.created?'已创建私密 Gist 并上传':'已上传到 Gist');
  }catch(e){ $('gistErr').textContent=e.message; }
}
async function gistPull(){
  if(!confirm('从 Gist 下载将覆盖当前全部任务（执行历史保留），确定？')) return;
  try{
    $('gistErr').textContent='';
    await gistSaveCfg();
    var r=await api('/api/gist/pull',{method:'POST',timeoutMs:60000});
    closeGist();
    toast('已从 Gist 恢复：成功 '+r.imported+' 个，跳过 '+r.skipped+' 个');
    load();
  }catch(e){ $('gistErr').textContent=e.message; }
}
$('btnGist').onclick=openGist;
$('btnGistSave').onclick=async function(){ try{ await gistSaveCfg(); toast('Gist 配置已保存'); }catch(e){ $('gistErr').textContent=e.message; } };
$('btnGistPush').onclick=async function(){ if(this.disabled) return; gistBtnsBusy(true); try{ await gistPush(); }finally{ gistBtnsBusy(false); } };
$('btnGistPull').onclick=async function(){ if(this.disabled) return; gistBtnsBusy(true); try{ await gistPull(); }finally{ gistBtnsBusy(false); } };
load();
setInterval(loadAuto,15000);

// 弹窗：点击遮罩空白区关闭，避免长日志必须滚到底部才能点「关闭」。
// 仅带 data-dismiss="outside" 的遮罩生效；登录框不带 —— 关掉后没有入口重新登录。
// mousedown + click 双判据：防止「在弹窗内容里按下、拖到遮罩松开」被误判成点外部。
(function(){
  var downOnBackdrop = false;
  function loginVisible(){
    var el = document.getElementById('loginOverlay');
    return !!(el && el.classList.contains('show'));
  }
  function closeOverlay(el){
    if(el.id === 'editOverlay' && typeof tryCloseEdit === 'function'){ tryCloseEdit(); return; }
    el.classList.remove('show');
  }
  document.addEventListener('mousedown', function(e){
    downOnBackdrop = !!(e.target && e.target.classList && e.target.classList.contains('overlay'));
  });
  document.addEventListener('click', function(e){
    if(!downOnBackdrop) return;
    downOnBackdrop = false;
    var el = e.target;
    if(!el || !el.classList || !el.classList.contains('overlay')) return;
    if(el.getAttribute('data-dismiss') !== 'outside' || loginVisible()) return;
    closeOverlay(el);
  });
  document.addEventListener('keydown', function(e){
    if(e.key !== 'Escape' || loginVisible()) return;
    var list = document.querySelectorAll('.overlay.show[data-dismiss="outside"]');
    if(list.length) closeOverlay(list[list.length - 1]);
  });
})();
</script>
</body>
</html>`;
