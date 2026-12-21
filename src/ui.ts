// ui.ts —— 管理面板 HTML（内嵌，无需静态资源）
// 来源：worker/src/ui.js，增加双模式表单、浏览器能力提示、日志详情字段。
// 外层 String.raw 模板，内部禁止出现反引号与 ${，前端 JS 一律字符串拼接。
export const HTML = String.raw`<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="icon" type="image/svg+xml" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64'%3E%3Crect width='64' height='64' rx='14' fill='%232563eb'/%3E%3Ccircle cx='32' cy='32' r='19' fill='none' stroke='%23fff' stroke-width='4'/%3E%3Cpath d='M32 20v13l9 6' fill='none' stroke='%23fff' stroke-width='4' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E">
<title>Web Cron</title>
<style>
:root{--bg:#f4f6fb;--card:#fff;--line:#e5e9f2;--txt:#1f2937;--muted:#6b7280;--blue:#2563eb;--purple:#7c3aed;--purple-bg:#f5f3ff;--green:#16a34a;--green-bg:#f0fdf4;--red:#dc2626;--red-bg:#fef2f2;--amber:#b45309;--amber-bg:#fffbeb;--gray-bg:#f3f4f6;--shadow:0 1px 3px rgba(16,24,40,.08)}
*{box-sizing:border-box;margin:0;padding:0}
body{font-family:"Segoe UI","Microsoft YaHei",system-ui,sans-serif;background:var(--bg);color:var(--txt);font-size:14px}
header{background:var(--card);border-bottom:1px solid var(--line);padding:14px 24px;display:flex;align-items:center;justify-content:space-between;position:sticky;top:0;z-index:20;gap:12px;flex-wrap:wrap}
.brand{font-size:18px;font-weight:700;display:flex;align-items:center;gap:8px}
.brand small{color:var(--muted);font-weight:400;font-size:12px}
.hd-actions{display:flex;gap:8px;flex-wrap:wrap;align-items:center}
.bstatus{font-size:12px;padding:5px 10px;border-radius:999px;font-weight:600;white-space:nowrap}
.bstatus.yes{background:var(--green-bg);color:var(--green)}
.bstatus.no{background:var(--amber-bg);color:var(--amber)}
button{cursor:pointer;border:1px solid var(--line);background:var(--card);color:var(--txt);border-radius:8px;padding:7px 14px;font-size:13px;transition:.15s}
button:hover{border-color:var(--blue);color:var(--blue)}
button.primary{background:var(--blue);border-color:var(--blue);color:#fff}
button.primary:hover{background:#1d4ed8;color:#fff}
button.danger:hover{border-color:var(--red);color:var(--red)}
button.icon{width:30px;height:30px;padding:0;display:inline-flex;align-items:center;justify-content:center;font-size:14px;line-height:1;border-radius:8px;color:var(--muted)}
button.icon:hover{color:var(--blue);border-color:var(--blue);background:#eff6ff}
button.icon.danger{color:var(--red)}
button.icon.danger:hover{background:var(--red-bg);border-color:var(--red);color:var(--red)}
button.mini{padding:3px 8px;font-size:11px}
main{max-width:1280px;margin:0 auto;padding:20px 24px}
.banner{background:var(--amber-bg);border:1px solid #fde68a;color:var(--amber);border-radius:10px;padding:10px 14px;margin-bottom:16px;font-size:13px}
.stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:14px;margin-bottom:20px}
.stat{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:16px 18px;box-shadow:var(--shadow)}
.stat .v{font-size:24px;font-weight:700;margin-top:4px}
.stat .l{color:var(--muted);font-size:12px}
.panel{background:var(--card);border:1px solid var(--line);border-radius:12px;box-shadow:var(--shadow);overflow:hidden}
table{width:100%;border-collapse:collapse}
th{font-size:12px;color:var(--muted);text-align:left;padding:12px 14px;border-bottom:1px solid var(--line);background:#fafbfd;font-weight:600;white-space:nowrap}
td{padding:12px 14px;border-bottom:1px solid var(--line);vertical-align:middle}
tr:last-child td{border-bottom:none}
tr:hover td{background:#fafbfd}
.tname{font-weight:600}
.turl{color:var(--muted);font-size:12px;max-width:300px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;display:block}
.badge{display:inline-block;padding:2px 10px;border-radius:999px;font-size:12px;font-weight:600;white-space:nowrap}
.badge.on{background:var(--green-bg);color:var(--green)}
.badge.off{background:var(--gray-bg);color:var(--muted)}
.badge.ok{background:var(--green-bg);color:var(--green)}
/* 失败徽章可能是长错误串（含不可断行 URL），限宽防撑爆表格把右侧列挤出面板；全文在 title 悬浮可见 */
.badge.fail{background:var(--red-bg);color:var(--red);max-width:180px;overflow:hidden;text-overflow:ellipsis}
.badge.idle{background:var(--gray-bg);color:var(--muted)}
.badge.http{background:#eff6ff;color:#1d4ed8}
.badge.browser{background:var(--purple-bg);color:var(--purple)}
.badge.ssh{background:#ecfdf5;color:#047857}
.badge.challenge{background:var(--red-bg);color:var(--red)}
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
.modal{background:var(--card);border-radius:14px;width:100%;max-width:620px;max-height:90vh;overflow:auto;padding:22px 24px;box-shadow:0 20px 50px rgba(0,0,0,.25)}
.modal h3{margin-bottom:16px;font-size:16px}
.frow{margin-bottom:12px}
.frow label{display:block;font-size:12px;color:var(--muted);margin-bottom:5px;font-weight:600}
.frow input,.frow select,.frow textarea{width:100%;border:1px solid var(--line);border-radius:8px;padding:8px 10px;font-size:13px;font-family:inherit;background:#fff;color:var(--txt)}
.frow textarea{resize:vertical;min-height:60px}
.frow input:disabled,.frow select:disabled,.frow textarea:read-only{background:var(--gray-bg);color:var(--muted);cursor:not-allowed}
.frow input[type=checkbox]{width:auto;margin-right:6px}
.checkline{display:flex;align-items:center;font-size:13px;gap:2px}
/* .frow label 的 display:block 优先级(0,1,1)更高会压掉 .checkline 的 flex，这里提级保勾选框垂直居中 */
.frow .checkline{display:flex;align-items:center}
.grid2{display:grid;grid-template-columns:1fr 1fr;gap:12px}
.grid3{display:grid;grid-template-columns:1fr 1fr 1fr;gap:12px}
.fieldset{border:1px dashed var(--line);border-radius:10px;padding:12px 14px;margin-bottom:12px;background:#fcfcff}
.fieldset legend{font-size:12px;font-weight:700;color:var(--purple);padding:0 6px}
.mfoot{display:flex;justify-content:flex-end;gap:8px;margin-top:18px}
#editOverlay .mfoot,#logOverlay .mfoot,#gistOverlay .mfoot{position:sticky;bottom:0;background:var(--card);margin:18px -24px -22px;padding:14px 24px 22px;z-index:1}
.err{color:var(--red);font-size:12px;min-height:16px;margin-top:6px}
.histok{color:var(--green);font-weight:700}
.histfail{color:var(--red);font-weight:700}
.snippet{background:#f8fafc;border:1px solid var(--line);border-radius:8px;padding:8px;font-size:12px;color:var(--muted);white-space:pre-wrap;word-break:break-all;margin-top:4px;max-height:100px;overflow:auto}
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
#logBody td:nth-child(1),#logBody td:nth-child(2),#logBody td:nth-child(4){white-space:nowrap}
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
.badge.fail,.badge.challenge{border-color:#fecaca}
.badge.http{border-color:#bfdbfe}
.badge.browser{border-color:#ddd6fe}
.filterbar{padding:12px 16px;background:var(--head-bg)}
.filterbar select,.filterbar .ftext,.combo-box,.combo-pop,.combo-add,.frow input,.frow select,.frow textarea{
  background:var(--field);border-radius:10px}
.combo-pop{border-radius:12px}
.combo-item:hover{background:var(--hover)}
.fieldset{background:var(--hover);border-radius:12px}
.overlay{background:rgba(15,23,42,.5);backdrop-filter:blur(6px);-webkit-backdrop-filter:blur(6px)}
.overlay.show .modal{animation:modalIn .22s cubic-bezier(.21,1.02,.55,1.1)}
@keyframes modalIn{from{opacity:0;transform:translateY(14px) scale(.98)}to{opacity:1;transform:none}}
.modal{border-radius:18px;padding:24px 26px;box-shadow:0 24px 60px -12px rgba(15,23,42,.35)}
.modal h3{font-size:17px;letter-spacing:-.01em}
/* 弹窗：外层圆角裁剪不滚动，内层滚动；滑块细条内缩 */
.modal{overflow:hidden;padding:0}
.modal-body{max-height:90vh;overflow:auto;padding:24px 26px;overscroll-behavior:contain;scrollbar-width:thin;scrollbar-color:rgba(100,116,139,.4) transparent}
.modal-body::-webkit-scrollbar{width:10px}
.modal-body::-webkit-scrollbar-track{background:transparent}
.modal-body::-webkit-scrollbar-thumb{background:rgba(100,116,139,.4);border:3px solid transparent;background-clip:padding-box;border-radius:8px}
.modal-body::-webkit-scrollbar-thumb:hover{background:rgba(100,116,139,.65);border:3px solid transparent;background-clip:padding-box}
@media (max-width:720px){.modal-body{padding:18px 14px}}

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
  .badge.http{background:#172554;color:#93c5fd;border-color:#1e3a8a}
  .badge.ssh{background:#022c22;color:#6ee7b7}
  .badge.running{background:#172554;color:#93c5fd}
  .banner{border-color:#92400e}
  ::-webkit-scrollbar-thumb{background:#334155;border:2px solid transparent;background-clip:content-box}
}
.hidden{display:none!important}
</style>
</head>
<body>
<header>
  <div class="brand"><span class="brand-logo"><svg viewBox="0 0 64 64" fill="none" stroke="#fff" stroke-width="5" stroke-linecap="round" stroke-linejoin="round"><circle cx="32" cy="32" r="21"/><path d="M32 19v14l10 6"/></svg></span>web-cron <small>多功能定时任务管理</small></div>
  <div class="hd-actions">
    <span id="bStatus" class="bstatus no">浏览器仿真：探测中…</span>
    <button id="btnExport">导出备份</button>
    <button id="btnImport">导入备份</button>
    <button id="btnGist">Gist 同步</button>
    <button id="btnLogout" class="hidden">退出登录</button>
    <button id="btnNew" class="primary">＋ 新建任务</button>
  </div>
</header>
<main>
  <div class="banner hidden" id="degradeBox"></div>
  <section class="stats">
    <div class="stat"><div class="l">任务总数</div><div class="v" id="stTasks">-</div></div>
    <div class="stat"><div class="l">运行中</div><div class="v" id="stEnabled">-</div></div>
    <div class="stat"><div class="l">24h 成功率</div><div class="v" id="stRate">-</div></div>
    <div class="stat"><div class="l">24h 执行次数</div><div class="v" id="stRuns">-</div></div>
  </section>
  <section class="panel">
    <div class="filterbar hidden" id="filterBar">
      <input id="filterText" class="ftext" placeholder="搜索名称/URL/命令" oninput="scheduleRender()">
      <select id="filterMode" onchange="render(LASTDATA)">
        <option value="">全部方式</option><option value="ssh">SSH</option><option value="http">HTTP</option><option value="browser">浏览器</option>
      </select>
      <select id="filterEnabled" onchange="render(LASTDATA)">
        <option value="">全部状态</option><option value="1">运行中</option><option value="0">已暂停</option>
      </select>
      <select id="filterGroup" onchange="render(LASTDATA)"></select>
      <button class="mini" onclick="resetFilter()">清空</button>
      <span class="muted" id="filterCount"></span>
    </div>
    <div class="table-wrap"><table>
      <thead><tr>
        <th style="width:76px">状态</th><th>任务</th><th style="width:88px">方式</th>
        <th style="width:150px">调度规则</th><th style="width:180px">上次执行</th>
        <th style="width:150px">下次执行</th><th style="width:200px;text-align:right">操作</th>
      </tr></thead>
      <tbody id="taskBody"><tr class="skel"><td colspan="7"><div class="skel-bar"></div></td></tr><tr class="skel"><td colspan="7"><div class="skel-bar" style="width:72%"></div></td></tr><tr class="skel"><td colspan="7"><div class="skel-bar" style="width:55%"></div></td></tr></tbody>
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
    <div class="frow"><label>访问方式 *</label>
      <select id="fMode" onchange="onModeChange()">
        <option value="http">🌐 HTTP 请求（普通站点，轻量快速）</option>
        <option value="browser">🧭 浏览器仿真（反爬站点，真实模拟）</option>
        <option value="ssh">🖥️ SSH 命令（远程保活/触发）</option>
      </select>
    </div>
    <div class="frow" id="urlRow"><label>访问地址 URL *</label><input id="fUrl" placeholder="https://example.com/ping"></div>
    <div class="grid3">
      <div class="frow"><label>请求方法</label><select id="fMethod"><option>GET</option><option>POST</option><option>PUT</option><option>DELETE</option><option>HEAD</option><option>PATCH</option></select></div>
      <div class="frow"><label>超时（秒，1-120）</label><input id="fTimeout" type="number" value="30" min="1" max="120" oninput="refreshSshPreview()"></div>
      <div class="frow"><label>失败重试（0-5）</label><input id="fRetries" type="number" value="0" min="0" max="5"></div>
    </div>
    <div class="frow hidden" id="browserOnlyHint"><div class="muted">浏览器仿真固定以 GET 导航、不携带请求体。</div></div>
    <div class="frow" id="fallbackBox"><label class="checkline"><input type="checkbox" id="fFallback"> HTTP 遇 403/429/503 或挑战页时，自动升级为浏览器仿真重试一次</label></div>
    <div class="fieldset hidden" id="browserBox">
      <legend>🧭 浏览器仿真选项</legend>
      <div class="grid2">
        <div class="frow"><label>导航等待策略</label><select id="fWaitUntil"><option value="domcontentloaded">domcontentloaded（DOM 就绪）</option><option value="load">load（资源加载完）</option><option value="commit">commit（响应头返回）</option><option value="networkidle">networkidle（网络空闲）</option></select></div>
        <div class="frow"><label>额外停留（毫秒，0-30000，随机化模拟阅读）</label><input id="fDwell" type="number" value="0" min="0" max="30000"></div>
      </div>
      <div class="frow"><label>等待元素出现（可选，CSS 选择器）</label><input id="fWaitSelector" placeholder="#app / .content"></div>
      <div class="frow"><label>成功断言（可选；CSS 选择器 / text:包含文本 / js:表达式）</label><input id="fAssert" placeholder="text:欢迎 或 #dashboard 或 js:document.title.includes('OK')"></div>
      <div class="grid2">
        <div class="frow"><label>任务级代理（可选）</label><input id="fProxy" placeholder="socks5://127.0.0.1:1080"></div>
        <div class="frow"><label>固定 User-Agent（留空则按任务自动分配）</label><input id="fUa" placeholder="留空即可"></div>
      </div>
      <div class="frow"><label class="checkline"><input type="checkbox" id="fScreenshot"> 失败或遇到挑战页时保存截图</label></div>
      <div class="muted">每个任务独立保存 Cookie / localStorage（storageState），跨次访问表现为回头客；共享一个常驻 Chromium，并发上限由服务端控制。</div>
    </div>
    <div class="fieldset hidden" id="sshBox">
      <legend>🖥️ SSH 连接参数</legend>
      <div class="grid2">
        <div class="frow"><label>主机 *</label><input id="fSshHost" placeholder="ssh.example.com" oninput="refreshSshPreview()"></div>
        <div class="frow"><label>端口</label><input id="fSshPort" type="number" value="22" min="1" max="65535" oninput="refreshSshPreview()"></div>
      </div>
      <div class="grid2">
        <div class="frow"><label>用户名 *</label><input id="fSshUser" placeholder="root" oninput="refreshSshPreview()"></div>
        <div class="frow"><label>认证方式 *</label>
          <select id="fSshAuth" onchange="onSshAuthChange()">
            <option value="password">密码</option>
            <option value="key">私钥</option>
          </select>
        </div>
      </div>
      <div class="frow" id="sshPwdRow"><label>密码（随配置进 Gist）</label><input id="fSshPassword" type="password" placeholder="SSH 登录密码"></div>
      <div class="frow hidden" id="sshKeyRow"><label>密钥 *</label>
        <div style="display:flex;gap:8px">
          <select id="fSshKey"><option value="">（尚无密钥）</option></select>
          <button type="button" class="mini" onclick="openKeys()" style="white-space:nowrap">管理密钥…</button>
        </div>
      </div>
      <div class="frow"><label>远程命令 *</label><input id="fSshCommand" placeholder="true" oninput="refreshSshPreview()"></div>
      <div class="frow"><label class="checkline"><input type="checkbox" id="fSshRandom"> 每次执行前随机附加无害命令（true / :，只改命令串，不影响退出码与输出）</label></div>
      <div class="frow"><label>预期命令（实时反显，可粘贴 ssh 命令自动回填）</label>
        <textarea id="fSshPreview" style="font-family:monospace;min-height:48px" oninput="onSshPreviewInput()" placeholder="ssh -p 2222 user@host true"></textarea>
      </div>
      <div class="muted">固定附加 BatchMode / StrictHostKeyChecking=no，超时为连接+命令总超时；私钥经 Gist 同步，导出备份不含。</div>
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
    <div class="frow" id="headersRow"><label>请求头（每行 Key: Value，或 JSON 对象，可覆盖默认浏览器头）</label><textarea id="fHeaders" placeholder="Authorization: Bearer xxx"></textarea></div>
    <div class="frow" id="bodyRow"><label>请求体 Body（非 GET 时生效，可选）</label><textarea id="fBody" placeholder="{&quot;keepalive&quot;: true}"></textarea></div>
    <div class="err" id="editErr"></div>
    <div class="mfoot"><button onclick="tryCloseEdit()">取消</button><button class="primary" id="btnSave">保存</button></div>
  </div>
</div>

<div class="overlay" id="logOverlay" data-dismiss="outside">
  <div class="modal" style="max-width:860px">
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

<div class="overlay" id="keysOverlay" data-dismiss="outside">
  <div class="modal">
    <h3>🔑 SSH 密钥管理</h3>
    <div class="muted" style="margin-bottom:12px">私钥随 Gist 同步（明文，需 Token 才能读取；导出备份不含），任务按名称引用。</div>
    <div id="keysList" style="margin-bottom:14px"></div>
    <div class="fieldset" style="margin-bottom:14px">
      <legend>已记录主机指纹（TOFU）</legend>
      <div class="muted" style="margin-bottom:8px">首次连接自动记录，指纹变更将拒绝连接。服务器合法更换后在此重置，下次连接重新记录。</div>
      <div id="hostkeysList"></div>
    </div>
    <div class="fieldset">
      <legend>添加密钥</legend>
      <div class="frow"><label>名称 *</label><input id="kName" placeholder="例：my-server"></div>
      <div class="frow"><label>私钥 *（粘贴 PEM 内容）</label><textarea id="kPriv" style="font-family:monospace;min-height:110px" placeholder="-----BEGIN OPENSSH PRIVATE KEY-----&#10;...&#10;-----END OPENSSH PRIVATE KEY-----"></textarea></div>
      <div class="frow"><label>口令（无则留空）</label><input id="kPass" type="password"></div>
      <div class="err" id="keysErr"></div>
      <div style="text-align:right"><button class="primary mini" onclick="addKey()">保存密钥</button></div>
    </div>
    <div class="mfoot"><button onclick="document.getElementById('keysOverlay').classList.remove('show')">关闭</button></div>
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
// 弹窗结构：外层只负责圆角裁剪，内层 .modal-body 滚动——
// 滚动条活在内层，物理上碰不到圆角（主流做法，替代给滑块打补丁）
document.querySelectorAll('.modal').forEach(function(m){
  var body=document.createElement('div'); body.className='modal-body';
  while(m.firstChild) body.appendChild(m.firstChild);
  m.appendChild(body);
});
let TASKS = [], TZ = 'Asia/Shanghai', editingId = null, LASTDATA = null;
function distinctGroups(tasks){
  var gs=[];
  for(var i=0;i<tasks.length;i++){ var g=tasks[i].group; if(g && gs.indexOf(g)<0) gs.push(g); }
  return gs.sort();
}
// 筛选匹配文本：名称 + URL；SSH 任务附加 用户@主机:端口 与 远程命令
function taskMatchText(t){
  var s=(t.name||'')+' '+(t.url||'');
  if(t.mode==='ssh') s+=' '+(t.ssh_user||'')+'@'+(t.ssh_host||'')+':'+(t.ssh_port||'')+' '+(t.ssh_command||'');
  return s.toLowerCase();
}
function resetFilter(){
  $('filterText').value=''; $('filterMode').value=''; $('filterEnabled').value=''; $('filterGroup').value='';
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
// 认证走 HttpOnly 会话 cookie，密码不落 localStorage（旧版残留清掉）
try{ localStorage.removeItem('cw_pwd'); }catch(e){}
function hdr(){ return {'Content-Type':'application/json'}; }
function toast(msg){ var t=$('toast'); t.textContent=msg; t.classList.add('show'); clearTimeout(t._h); t._h=setTimeout(function(){t.classList.remove('show');},2600); }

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
  // 无 body 的请求不要声明 application/json：Fastify 会对「声明 JSON 却空 body」
  // 抛 FST_ERR_CTP_EMPTY_JSON_BODY，导致立即执行 / 启停 / 删除按钮 400。
  var h = hdr();
  if(!opts.body) delete h['Content-Type'];
  opts.headers = Object.assign({}, h, opts.headers || {});
  // 请求超时：服务端挂住时面板不假死（手动执行传 timeoutMs:0 不限）
  var timeoutMs = opts.timeoutMs == null ? 30000 : opts.timeoutMs;
  delete opts.timeoutMs;
  var ctrl = null, timer = null;
  if(timeoutMs > 0 && window.AbortController){
    ctrl = new AbortController();
    opts.signal = ctrl.signal;
    timer = setTimeout(function(){ ctrl.abort(); }, timeoutMs);
  }
  var r, d;
  try{
    r = await fetch(path, opts);
    // 超时必须覆盖 body 读取：旧实现 fetch 返回响应头就在 finally 清 timer，
    // 服务端发头后挂住 body 时 loadBusy 永不释放、自动刷新永久失效。
    d = await r.json().catch(function(){return {};});
  }catch(e){
    if(e && e.name === 'AbortError') throw new Error('请求超时，请检查网络或服务状态');
    throw e;
  } finally { if(timer) clearTimeout(timer); }
  if(r.status===401){ $('loginOverlay').classList.add('show'); throw new Error('unauthorized'); }
  if(!r.ok) throw new Error(d.error || ('HTTP '+r.status));  return d;
}
var loginBusy=false;
async function doLogin(){
  if(loginBusy) return;
  loginBusy=true;
  var btn=document.querySelector('#loginOverlay .primary');
  if(btn) btn.disabled=true;
  try{
    var r = await fetch('/api/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({password:$('loginPwd').value})});
    if(r.status===429){ $('loginErr').textContent='登录失败次数过多，请 5 分钟后再试'; return; }
    if(!r.ok){ $('loginErr').textContent='密码错误'; return; }
    try{ localStorage.removeItem('cw_pwd'); }catch(e){}
    $('loginPwd').value='';
    $('loginOverlay').classList.remove('show'); $('loginErr').textContent=''; load();
  }catch(e){ $('loginErr').textContent='网络错误，请检查连接后重试'; }
  finally{ loginBusy=false; if(btn) btn.disabled=false; }
}
function onModeChange(){
  var m=$('fMode').value, b=m==='browser', s=m==='ssh';
  $('browserBox').classList.toggle('hidden',!b);
  $('sshBox').classList.toggle('hidden',!s);
  $('fallbackBox').classList.toggle('hidden',b||s);
  // SSH 任务没有 URL / 请求头 / 请求体，隐藏对应行
  $('urlRow').classList.toggle('hidden',s);
  $('headersRow').classList.toggle('hidden',s);
  $('bodyRow').classList.toggle('hidden',s);
  // 浏览器模式 page.goto 固定 GET 且不能携带 body；SSH 模式下 method 无意义 -> 置为只读。
  // <select> 没有 readonly 属性，只能用 disabled；disabled 元素的 .value 仍可读，save() 不受影响。
  $('fMethod').disabled=b||s;
  $('fBody').readOnly=b;
  $('browserOnlyHint').classList.toggle('hidden',!b);
  if(s){ onSshAuthChange(); refreshSshPreview(); }
}
function onSshAuthChange(){
  var key=$('fSshAuth').value==='key';
  $('sshPwdRow').classList.toggle('hidden',key);
  $('sshKeyRow').classList.toggle('hidden',!key);
}
// ---- SSH 双向命令区：参数 -> 预览实时反显；粘贴命令 -> 解析回填参数 ----
var sshSyncing=false;
function buildSshCmd(){
  var host=$('fSshHost').value.trim()||'<host>';
  var port=$('fSshPort').value.trim()||'22';
  var user=$('fSshUser').value.trim()||'<user>';
  var cmd=$('fSshCommand').value;
  var t=$('fTimeout').value||'30';
  return 'ssh -p '+port+' -o BatchMode=yes -o StrictHostKeyChecking=no -o ConnectTimeout='+t+' '+user+'@'+host+(cmd?' '+cmd:'');
}
function refreshSshPreview(){
  if(sshSyncing) return;
  sshSyncing=true;
  $('fSshPreview').value=buildSshCmd();
  sshSyncing=false;
}
// 解析粘贴的 ssh 命令：-p 端口 / -l 用户 / user@host / 其余原文作命令（保留引号空格）；
// ConnectTimeout 映射到超时秒；BatchMode/StrictHostKeyChecking 及未知选项（含 -i）静默忽略。
// 先做 shell 归一化：续行符（行尾 \ + 换行）还原为空格、连续空白折叠，兼容多行粘贴。
function parseSshCmd(text){
  var s=String(text||'').replace(/\\\s*\n\s*/g,' ').replace(/\s+/g,' ').trim();
  // 只有以 "ssh " 开头的才按 ssh 命令行解析；裸脚本/ssh:// 链接等一律不解析，
  // 否则首词（如脚本的 "for"）会被误当主机名改写表单（曾导致 ENOTFOUND for）。
  if(!/^ssh(\s|$)/.test(s)) return null;
  s=s.replace(/^ssh\s+/,'');
  if(!s) return null;
  var port=null, user='', host=null, ct=null, m, rest=s;
  while(true){
    if((m=rest.match(/^-p\s*(\d+)\s*/))){ port=m[1]; rest=rest.slice(m[0].length); continue; }
    if((m=rest.match(/^-l\s+(\S+)\s*/))){ user=m[1]; rest=rest.slice(m[0].length); continue; }
    if((m=rest.match(/^-i\s+(\S+)\s*/))){ rest=rest.slice(m[0].length); continue; }
    if((m=rest.match(/^-o\s+ConnectTimeout=(\d+)\s*/i))){ ct=m[1]; rest=rest.slice(m[0].length); continue; }
    if((m=rest.match(/^-o\s+(\S+)\s*/))){ rest=rest.slice(m[0].length); continue; }
    if((m=rest.match(/^-\S+\s*/))){ rest=rest.slice(m[0].length); continue; }
    break;
  }
  var tm=rest.match(/^(\S*)@(\S+?)\s+([\s\S]+)$/);
  if(tm){ user=tm[1]||user; host=tm[2]; rest=tm[3]; }
  else{
    var hm=rest.match(/^(\S+?)\s+([\s\S]+)$/);
    if(hm){ host=hm[1]; rest=hm[2]; }
    else{ host=rest; rest=''; }
  }
  if(!host||/^-/.test(host)) return null;
  return { host:host, port:port, user:user, cmd:rest, timeout:ct };
}
function onSshPreviewInput(){
  if(sshSyncing) return;
  var p=parseSshCmd($('fSshPreview').value);
  if(!p) return; // 解析不出主机就不动参数，避免清空用户输入
  sshSyncing=true;
  if(p.host){ $('fSshHost').value=p.host; }
  if(p.port){ $('fSshPort').value=p.port; }
  if(p.user){ $('fSshUser').value=p.user; }
  $('fSshCommand').value=p.cmd;
  if(p.timeout){ $('fTimeout').value=p.timeout; }
  sshSyncing=false;
  refreshSshPreview();
}
var sshKeysCache=null;
function fillSshKeySelect(selected){
  var sel=$('fSshKey');
  if(sshKeysCache){
    var opts=sshKeysCache.length?'<option value="">（请选择密钥）</option>':'<option value="">（尚无密钥）</option>';
    sshKeysCache.forEach(function(k){ opts+='<option value="'+esc(k.name)+'">'+esc(k.name)+'</option>'; });
    sel.innerHTML=opts;
    sel.value=selected||'';
    return;
  }
  api('/api/sshkeys').then(function(d){
    sshKeysCache=d.keys||[];
    var keys=d.keys||[];
    var opts=keys.length?'<option value="">（请选择密钥）</option>':'<option value="">（尚无密钥）</option>';
    keys.forEach(function(k){ opts+='<option value="'+esc(k.name)+'">'+esc(k.name)+'</option>'; });
    sel.innerHTML=opts;
    sel.value=selected||'';
  }).catch(function(){ sel.innerHTML='<option value="">（密钥列表加载失败）</option>'; });
}
function schedText(t){ return t.schedule_type==='cron' ? 'cron: '+t.cron_expr : '每 '+t.interval_minutes+' 分钟'; }
function modeBadge(t){
  if(t.mode==='browser') return '<span class="badge browser" title="真实 Chromium 仿真">🧭 浏览器</span>';
  if(t.mode==='ssh') return '<span class="badge ssh" title="SSH 命令执行">🖥️ SSH</span>';
  return '<span class="badge http" title="纯 HTTP 请求">🌐 HTTP</span>'+(t.http_fallback_browser?'<div class="muted">可自动升级</div>':'');
}
function lastBadge(t){
  if(t.last_run_at == null) return '<span class="badge idle">未运行</span>';
  if(t.last_ok===1) return '<span class="badge ok">✓ '+(t.last_status_code==null?'-':t.last_status_code)+' · '+t.last_duration_ms+'ms</span>';
  return '<span class="badge fail" title="'+esc(t.last_error||'')+'">✗ '+(t.last_status_code==null?'-':t.last_status_code)+' · '+esc(t.last_error||'失败')+'</span>';
}
function render(d){
  if(!d) return;
  TASKS = d.tasks; TZ = d.timezone || 'Asia/Shanghai'; LASTDATA = d;
  var sig=renderSig(d);
  if(sig===render._sig) return;
  render._sig=sig;
  if(d.auth_required) $('btnLogout').classList.remove('hidden');
  var bs=$('bStatus');
  if(d.browser_available){
    bs.className='bstatus yes'; bs.textContent='🧭 浏览器仿真：可用'+(d.browser_running?'（运行中）':'（空闲）');
    $('degradeBox').classList.add('hidden');
  }else{
    bs.className='bstatus no'; bs.textContent='🌐 浏览器仿真：不可用（已降级）';
    var box=$('degradeBox');
    box.innerHTML='⚠️ 当前环境不具备浏览器仿真能力，浏览器模式的任务会自动降级为 HTTP 请求。<br>原因：'+esc(d.browser_reason||'未探测')+'。部署带 Chromium 的 Docker 镜像即可启用完整功能。';
    box.classList.remove('hidden');
  }
  var s=d.stats;
  $('stTasks').textContent=s.tasks; $('stEnabled').textContent=s.enabled;
  $('stRate').textContent=(s.rate24==null?'—':s.rate24+'%'); $('stRuns').textContent=s.runs24;
  // 分组：编辑表单 combobox 选项刷新 + 筛选栏重建（还原当前选择）
  var gs=distinctGroups(TASKS);
  refreshGroupCombo();
  var sel=$('filterGroup'), cur=sel.value;
  var oh='<option value="">全部分组</option><option value="__none__">（无分组）</option>';
  for(var i=0;i<gs.length;i++) oh+='<option value="'+esc(gs[i])+'">'+esc(gs[i])+'</option>';
  sel.innerHTML=oh; sel.value=cur;
  var fg=sel.value;
  var ft=($('filterText').value||'').trim().toLowerCase();
  var fm=$('filterMode').value;
  var fe=$('filterEnabled').value;
  var list=TASKS.filter(function(t){
    if(ft && taskMatchText(t).indexOf(ft)<0) return false;
    if(fm && t.mode!==fm) return false;
    if(fe && String(t.enabled)!==fe) return false;
    if(fg==='__none__') return !t.group;
    if(fg && t.group!==fg) return false;
    return true;
  });
  $('filterBar').classList.toggle('hidden', TASKS.length===0);
  $('filterCount').textContent = (ft||fm||fe||fg) ? ('匹配 '+list.length+'/'+TASKS.length) : ('共 '+TASKS.length+' 个');
  $('taskBody').innerHTML = list.map(function(t){
    var grp=t.group?'<span class="badge idle" style="margin-left:6px">'+esc(t.group)+'</span>':'';
    return '<tr draggable="true" data-id="'+t.id+'">'+
      '<td>'+(t.running?'<span class="badge running">◌ 执行中</span>':t.enabled?'<span class="badge on">● 运行中</span>':'<span class="badge off">⏸ 已暂停</span>')+'</td>'+
      '<td><span class="tname">'+esc(t.name)+'</span>'+grp+'<span class="turl" title="'+esc(t.mode==='ssh'?('SSH '+t.ssh_user+'@'+t.ssh_host+':'+t.ssh_port+' → '+t.ssh_command):t.url)+'">'+(t.mode==='ssh'?esc('SSH '+t.ssh_user+'@'+t.ssh_host+':'+t.ssh_port+' → '+t.ssh_command):esc(t.method+' '+t.url))+'</span></td>'+
      '<td>'+modeBadge(t)+'</td>'+
      '<td>'+esc(schedText(t))+(t.retries>0?'<div class="muted">失败重试 '+t.retries+' 次</div>':'')+(t.jitter_minutes>0?'<div class="muted">+ 随机 0~'+t.jitter_minutes+' 分钟</div>':'')+'</td>'+
      '<td>'+lastBadge(t)+'<div class="muted">'+esc(fmt(t.last_run_at))+'</div>'+(t.last_challenge?'<span class="badge challenge">挑战页</span>':'')+'</td>'+
      '<td class="muted">'+(t.enabled?esc(fmt(t.next_run_at)||'等待调度'):'—')+'</td>'+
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
var LAST=null, dragBusy=false, loadBusy=false, loadQueued=false;
async function load(){
  if(dragBusy) return;  // 拖拽进行中跳过刷新，避免 render 打断拖拽
  if(loadBusy){ loadQueued=true; return; }  // 慢链路下防请求堆叠/乱序渲染，合并为一次补刷
  loadBusy=true;
  try{ LAST=await api('/api/tasks'); render(LAST); }
  catch(e){ if(e.message!=='unauthorized') toast('加载失败: '+e.message); }
  finally{
    loadBusy=false;
    if(loadQueued){ loadQueued=false; load(); }
  }
}
function loadAuto(){
  // 页面不可见或有弹窗打开时不自动刷新：省流量，也不会打断编辑、
  // 分组重命名和日志阅读（旧实现每 15 秒重建分组下拉，输入焦点会被抢走）。
  if(document.hidden || dragBusy) return;
  if(document.querySelector('.overlay.show')) return;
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
var editSeq=0;
function fillEditForm(t){
$('fName').value=t.name||''; $('fGroup').value=t.group||''; refreshGroupCombo(); $('fUrl').value=t.url||''; $('fMethod').value=t.method||'GET';
$('fTimeout').value=t.timeout_seconds==null?30:t.timeout_seconds;
$('fRetries').value=t.retries==null?0:t.retries;
$('fStype').value=t.schedule_type||'interval';
$('fInterval').value=t.interval_minutes==null?5:t.interval_minutes;
$('fJitter').value=t.jitter_minutes==null?0:t.jitter_minutes;
$('fCron').value=t.cron_expr||''; $('fHeaders').value=t.headers||''; $('fBody').value=t.body||'';
$('fMode').value=t.mode||'http';
$('fSshHost').value=t.ssh_host||'';
$('fSshPort').value=t.ssh_port==null?22:t.ssh_port;
$('fSshUser').value=t.ssh_user||'';
$('fSshCommand').value=t.ssh_command||'';
$('fSshRandom').checked=!!t.ssh_random_noop;
$('fSshAuth').value=t.ssh_auth||'password';
$('fSshPassword').value=t.ssh_password||'';
fillSshKeySelect(t.ssh_key_name||'');
$('fWaitUntil').value=t.browser_wait_until||'domcontentloaded';
$('fWaitSelector').value=t.browser_wait_selector||'';
$('fAssert').value=t.browser_assert||'';
$('fDwell').value=t.browser_dwell_ms==null?0:t.browser_dwell_ms;
$('fProxy').value=t.browser_proxy||''; $('fUa').value=t.browser_ua||'';
$('fScreenshot').checked=!!t.browser_screenshot;
$('fFallback').checked=!!t.http_fallback_browser;
$('fStype').dispatchEvent(new Event('change'));
onModeChange();
}
async function openEdit(id){
  var seq=++editSeq;
  editingId=id; $('editErr').textContent=''; $('editTitle').textContent=id?'编辑任务':'新建任务';
  // 先用列表数据占位立即打开弹窗，详情（含凭据字段）回来再补——
  // 旧实现等详情请求完成才显示，网络/服务稍慢点击就像没反应
  fillEditForm(id ? taskById(id) : {});
  $('editOverlay').classList.add('show');
  editSnapshot = formSnapshot();
  if(!id) return;
  try{
    var t=(await api('/api/tasks/'+id)).task || {};
    if(seq!==editSeq || editingId!==id) return; // 快速切换编辑对象时旧响应不串表单
    fillEditForm(t);
    editSnapshot = formSnapshot();
  }catch(e){ if(seq===editSeq) toast('读取任务详情失败: '+e.message); }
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
function save(){
  var btn=$('btnSave');
  if(btn.disabled) return;  // 防连点重复创建任务
  btn.disabled=true; btn.textContent='保存中…';
  var payload={ name:$('fName').value, group:$('fGroup').value, url:$('fUrl').value, method:$('fMethod').value,
    timeout_seconds:+$('fTimeout').value, retries:+$('fRetries').value,
    schedule_type:$('fStype').value, interval_minutes:+$('fInterval').value,
    jitter_minutes:+$('fJitter').value||0,
    cron_expr:$('fCron').value, headers:$('fHeaders').value, body:$('fBody').value,
    mode:$('fMode').value,
    ssh_host:$('fSshHost').value, ssh_port:+$('fSshPort').value||22,
    ssh_user:$('fSshUser').value, ssh_command:$('fSshCommand').value,
    ssh_random_noop:$('fSshRandom').checked?1:0,
    ssh_auth:$('fSshAuth').value, ssh_password:$('fSshPassword').value,
    ssh_key_name:$('fSshKey').value,
    browser_wait_until:$('fWaitUntil').value,
    browser_wait_selector:$('fWaitSelector').value, browser_assert:$('fAssert').value,
    browser_dwell_ms:+$('fDwell').value, browser_proxy:$('fProxy').value,
    browser_ua:$('fUa').value, browser_screenshot:$('fScreenshot').checked?1:0,
    http_fallback_browser:$('fFallback').checked?1:0 };
  api(editingId?'/api/tasks/'+editingId:'/api/tasks',{method:editingId?'PUT':'POST',body:JSON.stringify(payload)})
    .then(function(){ closeEdit(); toast('已保存'); load(); })
    .catch(function(e){ $('editErr').textContent=e.message; })
    .then(function(){ btn.disabled=false; btn.textContent='保存'; });
}
async function runNow(id,btn){
  if(btn && btn.disabled) return;
  setBusy(btn,true);
  toast('正在执行…');
  try{
    // 异步执行：立即拿到 job_id 后每秒轮询状态，最长等 15 分钟；
    // 不再挂一条最长约 12 分钟的长连接（代理超时会误报失败）。
    var r=await api('/api/tasks/'+id+'/run',{method:'POST'});
    var job=null;
    if(r.job_id){
      var deadline=Date.now()+15*60000;
      while(Date.now()<deadline){
        await new Promise(function(res){ setTimeout(res,1000); });
        job=await api('/api/jobs/'+r.job_id);
        if(job.status==='done'||job.status==='error') break;
      }
      if(!job||(job.status!=='done'&&job.status!=='error')){
        toast('执行仍在进行，稍后刷新查看日志'); await load(); return;
      }
      if(job.status==='error') throw new Error(job.error||'执行失败');
      r={result:job.result};
    }
    if(r.result.ok) toast('✓ 成功 · '+r.result.mode+' · '+(r.result.mode==='ssh'?'exit ':'HTTP ')+r.result.status_code+' · '+r.result.duration_ms+'ms');
    else toast('✗ 失败 · '+(r.result.error||(r.result.mode==='ssh'?('exit '+r.result.status_code):('HTTP '+r.result.status_code))));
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
function shotBtn(name){ return '<button class="mini" data-shot="'+esc(name)+'">查看截图</button>'; }
document.addEventListener('click',function(e){
  var b=e.target && e.target.closest ? e.target.closest('[data-shot]') : null;
  if(b) viewShot(b.getAttribute('data-shot'));
});
async function viewShot(name){
  try{
    var r=await fetch('/api/screenshot?name='+encodeURIComponent(name),{headers:hdr()});
    if(!r.ok) throw new Error('HTTP '+r.status);
    var url=URL.createObjectURL(await r.blob()); window.open(url,'_blank');
    setTimeout(function(){URL.revokeObjectURL(url);},60000);
  }catch(e){ toast('截图读取失败: '+e.message); }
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
      '<table><thead><tr><th>时间</th><th>结果</th><th>方式</th><th>状态/耗时</th><th>详情</th></tr></thead><tbody>'+
      r.history.map(function(h){
        var detail='<div class="muted">'+esc(h.note||'')+'</div>';
        if(h.final_url) detail+='<div class="muted">最终 URL: '+esc(h.final_url)+'</div>';
        if(h.page_title) detail+='<div class="muted">标题: '+esc(h.page_title)+'</div>';
        if(h.error) detail+='<div class="muted" style="color:var(--red)">'+esc(h.error)+'</div>';
        if(h.challenge) detail+='<span class="badge challenge">挑战页</span> ';
        if(h.degraded) detail+='<span class="badge off">已降级</span> ';
        if(h.screenshot) detail+=shotBtn(h.screenshot);
        if(h.snippet) detail+='<div class="snippet">'+esc(h.snippet)+'</div>';
        return '<tr><td class="muted" style="white-space:nowrap">'+esc(fmt(h.run_at))+'</td>'+
          '<td>'+(h.ok?'<span class="histok">成功</span>':'<span class="histfail">失败</span>')+'</td>'+
          '<td>'+(h.mode==='browser'?'<span class="badge browser">🧭 浏览器</span>':h.mode==='ssh'?'<span class="badge ssh">🖥️ SSH</span>':'<span class="badge http">🌐 HTTP</span>')+'</td>'+
          '<td class="muted">'+(h.status_code==null?'-':h.status_code)+'<br>'+h.duration_ms+'ms</td>'+
          '<td>'+detail+'</td></tr>';
      }).join('')+'</tbody></table>';
  }catch(e){ if(currentLogId===id) $('logBody').innerHTML='<div class="err">'+esc(e.message)+'</div>'; }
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
  try{ await fetch('/api/logout',{method:'POST'}); }catch(e){}
  try{ localStorage.removeItem('cw_pwd'); }catch(e){}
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
// ---- SSH 密钥管理：只回名称与元信息，私钥内容永不出服务端 ----
async function openKeys(){
  $('keysErr').textContent='';
  $('keysOverlay').classList.add('show');
  loadKeys();
}
async function loadKeys(){
  try{
    var d=await api('/api/sshkeys');
    var keys=d.keys||[];
    var el=$('keysList');
    if(!keys.length){ el.innerHTML='<div class="muted">还没有密钥，在下方添加。</div>'; }
    else el.innerHTML=keys.map(function(k){
      return '<div style="display:flex;justify-content:space-between;align-items:center;border:1px solid var(--line);border-radius:8px;padding:8px 10px;margin-bottom:6px">'+
        '<div><b>'+esc(k.name)+'</b><span class="muted">'+(k.has_passphrase?' · 有口令':'')+'</span></div>'+
        '<button class="icon danger" title="删除" onclick="delKey('+k.id+')">'+svgIcon('del')+'</button></div>';
    }).join('');
  }catch(e){ $('keysErr').textContent=e.message; }
  loadHostkeys();
}
async function loadHostkeys(){
  try{
    var d=await api('/api/ssh-hostkeys');
    var list=d.hostkeys||[];
    var el=$('hostkeysList');
    if(!list.length){ el.innerHTML='<div class="muted">暂无记录，SSH 任务首次连接后自动记录。</div>'; return; }
    el.innerHTML=list.map(function(k){
      return '<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;border:1px solid var(--line);border-radius:8px;padding:8px 10px;margin-bottom:6px">'+
        '<div style="min-width:0"><b>'+esc(k.hostport)+'</b><div class="muted" style="word-break:break-all">SHA256:'+esc(k.fingerprint)+'</div></div>'+
        '<button class="mini" onclick="resetHostkey(\''+esc(k.hostport)+'\')">重置</button></div>';
    }).join('');
  }catch(e){ $('keysErr').textContent=e.message; }
}
async function resetHostkey(hostport){
  if(!confirm('确定重置 '+hostport+' 的主机指纹吗？下次连接将重新记录新指纹。')) return;
  try{
    await api('/api/ssh-hostkeys/'+encodeURIComponent(hostport),{method:'DELETE'});
    toast('指纹已重置'); loadHostkeys();
  }catch(e){ $('keysErr').textContent=e.message; }
}
async function addKey(){
  $('keysErr').textContent='';
  try{
    await api('/api/sshkeys',{method:'POST',body:JSON.stringify({
      name:$('kName').value, private_key:$('kPriv').value, passphrase:$('kPass').value })});
    $('kName').value=''; $('kPriv').value=''; $('kPass').value='';
    sshKeysCache=null; toast('密钥已保存');
    loadKeys(); fillSshKeySelect($('fSshKey').value);
  }catch(e){ $('keysErr').textContent=e.message; }
}
async function delKey(id){
  if(!confirm('确定删除这把密钥吗？引用它的任务将失败。')) return;
  try{
    await api('/api/sshkeys/'+id,{method:'DELETE'});
    sshKeysCache=null; toast('已删除');
    loadKeys(); fillSshKeySelect($('fSshKey').value);
  }catch(e){ $('keysErr').textContent=e.message; }
}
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
    closeGist(); sshKeysCache=null;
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
