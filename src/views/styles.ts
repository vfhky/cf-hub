/**
 * 全站样式表（spec §7.5：严格 CSP `style-src 'self'`，故样式必须是外部样式表，
 * 绝不允许内联 `<style>` 或 `style=` 属性）。
 *
 * 设计取向「科技大气简约」，参考 Apple / Cloudflare / GitHub 的成熟做法：
 * - **浅色为默认**，`prefers-color-scheme: dark` 时自动切深色（两套 token，结构同一份）。
 * - 大量留白 + 1px 细边框 + 极轻投影，靠间距和字重分层，不靠色块。
 * - Cloudflare 橙只出现在品牌标记、焦点环与主按钮上，其余一律中性灰阶。
 * - 等宽字体承担「标签层」（eyebrow / 字段名 / 表格里的 id），正文用系统无衬线保证中文质量。
 *
 * 无 JS、无外链字体、无图片：网格与辉光都是纯 CSS 渐变，离线可用、零额外请求。
 * 动效一律包在 `prefers-reduced-motion` 里可关。
 */

export const APP_CSS = `:root{
  color-scheme:light dark;

  --bg:#f6f7f9;
  --bg-grid:rgba(27,31,36,.05);
  --glow:rgba(246,130,31,.10);

  --card:#ffffff;
  --card-2:#fbfcfd;
  --field:#ffffff;
  --field-focus:#ffffff;

  --border:#e5e7eb;
  --border-strong:#d0d7de;

  --text:#1f2328;
  --text-2:#59636e;
  --text-3:#6e7781;

  --accent:#f6821f;
  --accent-2:#ff9a45;
  --accent-ink:#1a0f04;
  --accent-soft:rgba(246,130,31,.12);
  --accent-line:rgba(246,130,31,.45);

  --danger:#cf222e;
  --danger-soft:rgba(207,34,46,.07);
  --danger-line:rgba(207,34,46,.35);

  --ok:#1a7f37;
  --ok-soft:rgba(26,127,55,.08);

  --radius:14px;
  --radius-sm:9px;
  --shadow-card:0 1px 2px rgba(27,31,36,.04),0 12px 32px -16px rgba(27,31,36,.18);
  --shadow-btn:0 1px 2px rgba(27,31,36,.08),0 8px 18px -10px rgba(246,130,31,.55);

  --sans:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Hiragino Sans GB","Microsoft YaHei",Roboto,Helvetica,Arial,sans-serif;
  --mono:ui-monospace,SFMono-Regular,"SF Mono",Menlo,Consolas,"Liberation Mono",monospace;
}

@media (prefers-color-scheme:dark){
  :root{
    --bg:#0d1117;
    --bg-grid:rgba(255,255,255,.05);
    --glow:rgba(246,130,31,.13);

    --card:#161b22;
    --card-2:#12171e;
    --field:#0d1117;
    --field-focus:#0b0e14;

    --border:#30363d;
    --border-strong:#3d444d;

    --text:#e6edf3;
    --text-2:#9198a1;
    --text-3:#8b949e;

    --accent:#f6821f;
    --accent-2:#ff9a45;
    --accent-ink:#1a0f04;
    --accent-soft:rgba(246,130,31,.16);
    --accent-line:rgba(246,130,31,.5);

    --danger:#f85149;
    --danger-soft:rgba(248,81,73,.10);
    --danger-line:rgba(248,81,73,.4);

    --ok:#3fb950;
    --ok-soft:rgba(63,185,80,.12);

    --shadow-card:0 1px 0 rgba(255,255,255,.03) inset,0 24px 48px -24px rgba(0,0,0,.8);
    --shadow-btn:0 1px 0 rgba(255,255,255,.25) inset,0 10px 22px -12px rgba(246,130,31,.7);
  }
}

*,*::before,*::after{box-sizing:border-box}

html{-webkit-text-size-adjust:100%}

body{
  margin:0;
  min-height:100vh;
  min-height:100dvh;
  padding:40px 20px 56px;
  background:var(--bg);
  color:var(--text);
  font-family:var(--sans);
  font-size:14px;
  line-height:1.5;
  -webkit-font-smoothing:antialiased;
  text-rendering:optimizeLegibility;
}

/* 极淡网格：只在顶部可见，向下消隐，避免整屏噪点。 */
body::before{
  content:"";
  position:fixed;
  inset:0;
  z-index:0;
  pointer-events:none;
  background-image:
    linear-gradient(var(--bg-grid) 1px,transparent 1px),
    linear-gradient(90deg,var(--bg-grid) 1px,transparent 1px);
  background-size:56px 56px;
  -webkit-mask-image:radial-gradient(ellipse 90% 50% at 50% 0%,#000 12%,transparent 70%);
  mask-image:radial-gradient(ellipse 90% 50% at 50% 0%,#000 12%,transparent 70%);
}

/* 顶部单点辉光：整页唯一的暖色，面积很小，不抢内容。 */
body::after{
  content:"";
  position:fixed;
  top:-34vh;
  left:50%;
  transform:translateX(-50%);
  z-index:0;
  width:min(880px,130vw);
  height:60vh;
  pointer-events:none;
  background:radial-gradient(ellipse at center,var(--glow),transparent 66%);
  filter:blur(18px);
}

/* ---------- 布局 ---------- */

.shell{
  position:relative;
  z-index:1;
  width:min(1080px,100%);
  margin:0 auto;
}

.card{
  position:relative;
  z-index:1;
  width:min(440px,100%);
  margin:0 auto;
  padding:34px 32px 28px;
  background:var(--card);
  border:1px solid var(--border);
  border-radius:var(--radius);
  box-shadow:var(--shadow-card);
}

.topbar{
  display:flex;
  align-items:center;
  justify-content:space-between;
  gap:16px;
  margin-bottom:22px;
}

.brand{
  display:flex;
  align-items:center;
  gap:9px;
}

.mark{
  width:22px;
  height:22px;
  flex:none;
  border-radius:6px;
  background:linear-gradient(135deg,var(--accent-2),var(--accent));
  box-shadow:0 0 0 1px var(--accent-line),0 6px 16px -8px rgba(246,130,31,.7);
}

.brand-name{
  font:600 13px/1 var(--mono);
  letter-spacing:.02em;
  color:var(--text-2);
}

.eyebrow{
  margin:24px 0 10px;
  font:500 11px/1 var(--mono);
  letter-spacing:.16em;
  text-transform:uppercase;
  color:var(--text-3);
}

h1{
  margin:0;
  font-size:22px;
  font-weight:600;
  letter-spacing:-.01em;
  line-height:1.3;
}

.lede{
  margin:9px 0 0;
  font-size:13.5px;
  line-height:1.65;
  color:var(--text-2);
}

code{
  padding:1px 5px;
  background:var(--card-2);
  border:1px solid var(--border);
  border-radius:5px;
  font-family:var(--mono);
  font-size:.92em;
  color:var(--text-2);
}

/* 链接：跟随全站强调色，不用浏览器默认的蓝/紫，避免破坏配色。 */
a{
  color:var(--accent);
  text-decoration:none;
  text-underline-offset:2px;
  transition:color .15s ease;
}

a:hover{color:var(--accent-2);text-decoration:underline}

a:focus-visible{
  outline:2px solid var(--accent-line);
  outline-offset:2px;
  border-radius:3px;
}

/* ---------- 表单 ---------- */

.field{
  display:flex;
  flex-direction:column;
  gap:7px;
  margin-top:16px;
}

.field label{
  font:500 11px/1 var(--mono);
  letter-spacing:.12em;
  text-transform:uppercase;
  color:var(--text-3);
}

.field input,.field select{
  width:100%;
  height:44px;
  padding:0 13px;
  background:var(--field);
  border:1px solid var(--border);
  border-radius:var(--radius-sm);
  color:var(--text);
  font-family:var(--sans);
  font-size:14px;
  transition:border-color .15s ease,box-shadow .15s ease,background .15s ease;
}

.field select{
  padding-right:34px;
  appearance:none;
  -webkit-appearance:none;
  background-image:linear-gradient(45deg,transparent 50%,var(--text-3) 50%),linear-gradient(135deg,var(--text-3) 50%,transparent 50%);
  background-position:calc(100% - 18px) 19px,calc(100% - 13px) 19px;
  background-size:5px 5px,5px 5px;
  background-repeat:no-repeat;
}

.field input:hover,.field select:hover{border-color:var(--border-strong)}

.field input:focus,.field select:focus{
  outline:none;
  background:var(--field-focus);
  border-color:var(--accent-line);
  box-shadow:0 0 0 3px var(--accent-soft);
}

.field input::placeholder{color:var(--text-3)}

/* 一行多列（dashboard 的新建表单） */
.form-grid{
  display:grid;
  grid-template-columns:repeat(auto-fit,minmax(200px,1fr));
  gap:0 14px;
  align-items:end;
}

/* ---------- 按钮 ---------- */

.btn{
  display:inline-flex;
  align-items:center;
  justify-content:center;
  gap:8px;
  height:40px;
  padding:0 16px;
  background:var(--card-2);
  border:1px solid var(--border);
  border-radius:var(--radius-sm);
  color:var(--text);
  font-family:var(--sans);
  font-size:13.5px;
  font-weight:500;
  white-space:nowrap;
  cursor:pointer;
  box-shadow:0 1px 2px rgba(27,31,36,.05);
  transition:background .15s ease,border-color .15s ease,transform .12s ease,filter .15s ease;
}

.btn:hover{background:var(--card);border-color:var(--border-strong)}
.btn:active{transform:translateY(1px)}
.btn:focus-visible{outline:2px solid var(--accent-line);outline-offset:2px}

.btn-primary{
  width:100%;
  height:46px;
  margin-top:24px;
  background:linear-gradient(180deg,var(--accent-2),var(--accent));
  border-color:transparent;
  color:var(--accent-ink);
  font-size:14px;
  font-weight:600;
  box-shadow:var(--shadow-btn);
}

.btn-primary:hover{
  background:linear-gradient(180deg,var(--accent-2),var(--accent));
  border-color:transparent;
  filter:brightness(1.05);
}

.btn-danger{color:var(--danger)}
.btn-danger:hover{background:var(--danger-soft);border-color:var(--danger-line)}

/* 行内主按钮（表单里与输入框同排，不做全宽） */
.btn-accent{
  background:linear-gradient(180deg,var(--accent-2),var(--accent));
  border-color:transparent;
  color:var(--accent-ink);
  font-weight:600;
  box-shadow:var(--shadow-btn);
}

.btn-accent:hover{
  background:linear-gradient(180deg,var(--accent-2),var(--accent));
  border-color:transparent;
  filter:brightness(1.05);
}

.btn-sm{height:32px;padding:0 11px;font-size:12.5px}

/* ---------- 提示 ---------- */

.error,.notice{
  margin:18px 0 0;
  padding:11px 13px;
  border-radius:var(--radius-sm);
  font-size:13px;
  line-height:1.55;
}

.error{
  background:var(--danger-soft);
  border:1px solid var(--danger-line);
  border-left:2px solid var(--danger);
  color:var(--danger);
}

.notice{
  background:var(--ok-soft);
  border:1px solid var(--border);
  border-left:2px solid var(--ok);
  color:var(--ok);
}

.hint{
  margin:18px 0 0;
  font-size:12px;
  line-height:1.65;
  color:var(--text-3);
}

/* ---------- 面板与表格 ---------- */

.panel{
  margin-top:26px;
  background:var(--card);
  border:1px solid var(--border);
  border-radius:var(--radius);
  box-shadow:var(--shadow-card);
  overflow:hidden;
}

.panel-head{
  display:flex;
  align-items:baseline;
  justify-content:space-between;
  gap:14px;
  padding:16px 20px;
  border-bottom:1px solid var(--border);
}

.panel-head h2{
  margin:0;
  font-size:14.5px;
  font-weight:600;
  letter-spacing:-.005em;
}

.panel-head .meta{
  font:400 11.5px/1 var(--mono);
  color:var(--text-3);
}

.panel-body{padding:18px 20px 20px}

.table-wrap{overflow-x:auto}

table{
  width:100%;
  border-collapse:collapse;
  font-size:13px;
}

thead th{
  padding:10px 14px;
  text-align:left;
  font:500 10.5px/1 var(--mono);
  letter-spacing:.1em;
  text-transform:uppercase;
  color:var(--text-3);
  border-bottom:1px solid var(--border);
  white-space:nowrap;
}

tbody td{
  padding:12px 14px;
  border-bottom:1px solid var(--border);
  vertical-align:middle;
  color:var(--text);
}

tbody tr:last-child td{border-bottom:0}
tbody tr:hover{background:var(--card-2)}

/* 表格里的 id / 域名用等宽，便于扫读 */
tbody td:nth-child(2){
  font-family:var(--mono);
  font-size:12.5px;
}

.cell-actions{
  display:flex;
  gap:6px;
  flex-wrap:wrap;
}

.cell-actions form{margin:0}

.status{
  display:inline-flex;
  align-items:center;
  gap:6px;
  padding:2px 9px 2px 8px;
  border-radius:999px;
  background:var(--card-2);
  border:1px solid var(--border);
  font:500 11.5px/1.6 var(--mono);
  color:var(--text-2);
}

.status::before{
  content:"";
  width:6px;
  height:6px;
  border-radius:50%;
  background:var(--text-3);
}

.status-ok{color:var(--ok);background:var(--ok-soft);border-color:var(--border)}
.status-ok::before{background:var(--ok)}

.muted{color:var(--text-3)}

@media (max-width:720px){
  body{padding:24px 14px 40px}
  .card{padding:26px 20px 22px;border-radius:12px}
  h1{font-size:20px}
  .panel-head{flex-direction:column;align-items:flex-start;gap:6px}
}

@media (prefers-reduced-motion:reduce){
  *,*::before,*::after{transition:none !important;animation:none !important}
}
`