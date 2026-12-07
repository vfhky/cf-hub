/** 三层tokens及公共响应式组件；同源CSS满足严格CSP，明暗语义成对定义。 */
import { BRAND_COLORS } from './brand'

const DARK_TOKENS = `color-scheme:dark;
  --bg:var(--p-neutral-950);--card:var(--p-neutral-900);--card-2:var(--p-neutral-800);
  --field:var(--p-neutral-950);--field-focus:var(--p-neutral-950);
  --border:var(--p-neutral-700);--border-strong:var(--p-neutral-500);
  --text:var(--p-neutral-100);--text-2:var(--p-neutral-400);--text-3:var(--p-neutral-400);
  --accent:var(--p-orange-300);--accent-soft:var(--p-orange-950);--accent-line:var(--p-orange-300);
  --danger:var(--p-red-400);--danger-soft:var(--p-red-950);--danger-line:var(--p-red-400);
  --ok:var(--p-green-400);--ok-soft:var(--p-green-950);
  --warning:var(--p-amber-300);--warning-soft:var(--p-amber-950);`

export const APP_CSS = `
/* Primitive values */
:root{
  --p-white:#fff;--p-neutral-50:#f7f8fa;--p-neutral-100:#f0f2f5;--p-neutral-200:#e2e6ec;
  --p-neutral-400:#a4aebb;--p-neutral-500:#636f7f;--p-neutral-700:#354152;
  --p-neutral-800:#202937;--p-neutral-900:#151c26;--p-neutral-950:${BRAND_COLORS.ink};
  --p-orange-100:#fff1e5;--p-orange-300:#ffb36d;--p-orange-500:${BRAND_COLORS.orange};--p-orange-700:#a8490b;--p-orange-950:#352216;
  --p-red-100:#fdebe9;--p-red-400:#ffaaa2;--p-red-700:#a72d29;--p-red-950:#351c1c;
  --p-green-100:#e8f5ed;--p-green-400:#90d4a8;--p-green-700:#206d40;--p-green-950:#142d21;
  --p-amber-100:#fff3d6;--p-amber-300:#f2c867;--p-amber-700:#825a03;--p-amber-950:#332a16;
  --p-space-1:4px;--p-space-2:8px;--p-space-3:12px;--p-space-4:16px;--p-space-6:24px;--p-space-8:32px;
  --p-radius-sm:8px;--p-radius-lg:14px;--p-target:44px;
  --sans:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Hiragino Sans GB","Microsoft YaHei",sans-serif;
  --mono:ui-monospace,SFMono-Regular,Consolas,monospace;
}
/* Semantic aliases */
:root{
  color-scheme:light;
  --bg:var(--p-neutral-50);--card:var(--p-white);--card-2:var(--p-neutral-100);
  --field:var(--p-white);--field-focus:var(--p-white);
  --border:var(--p-neutral-200);--border-strong:var(--p-neutral-500);
  --text:var(--p-neutral-800);--text-2:var(--p-neutral-500);--text-3:var(--p-neutral-500);
  --accent:var(--p-orange-700);--accent-soft:var(--p-orange-100);--accent-line:var(--p-orange-700);
  --accent-2:var(--p-orange-500);--accent-ink:var(--p-neutral-950);
  --danger:var(--p-red-700);--danger-soft:var(--p-red-100);--danger-line:var(--p-red-700);
  --ok:var(--p-green-700);--ok-soft:var(--p-green-100);
  --warning:var(--p-amber-700);--warning-soft:var(--p-amber-100);
  --radius:var(--p-radius-lg);--radius-sm:var(--p-radius-sm);
  --content-gutter:var(--p-space-8);--section-gap:var(--p-space-6);
}
@media(prefers-color-scheme:dark){:root:not([data-theme="light"]){${DARK_TOKENS}}}
:root[data-theme="dark"]{${DARK_TOKENS}}
/* Component aliases */
:root{
  --sidebar-bg:var(--card);--sidebar-active-bg:var(--accent-soft);--sidebar-active-fg:var(--accent);
  --button-bg:var(--card);--button-fg:var(--text);--button-border:var(--border);
  --input-bg:var(--field);--input-border:var(--border-strong);--input-fg:var(--text);
  --panel-bg:var(--card);--panel-border:var(--border);--panel-radius:var(--radius);
}
*,*::before,*::after{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
body{margin:0;background:var(--bg);color:var(--text);font:14px/1.6 var(--sans);overflow-wrap:anywhere;-webkit-font-smoothing:antialiased}
body.public-page{padding:64px var(--p-space-4)}
body:not(.workspace-body):not(.public-page){padding:40px var(--p-space-4)}
a{color:var(--accent);text-decoration:none;text-underline-offset:3px}
a:hover{text-decoration:underline}
button,input,select,textarea{font:inherit}
button,[role="button"],a,input,select,textarea,summary{touch-action:manipulation}
:focus-visible{outline:3px solid var(--accent-line);outline-offset:3px}
h1,h2,h3,p{overflow-wrap:anywhere}h1{margin:0;font-size:28px;font-weight:650;line-height:1.3;letter-spacing:-.025em}
h2{margin:0;font-size:17px;font-weight:600}h3{margin:0;font-size:15px}
.lede{margin:10px 0 0;color:var(--text-2)}.muted,.hint,.meta{color:var(--text-3)}
.hint{font-size:13px;margin:var(--p-space-4) 0 0}.eyebrow{font:500 11px/1.4 var(--mono);letter-spacing:.1em;color:var(--text-3);margin:0 0 var(--p-space-2)}
.brand{display:flex;align-items:center;gap:var(--p-space-2);color:var(--text);text-decoration:none;font-weight:650;letter-spacing:-.025em;font-size:20px}
.brand:hover{text-decoration:none}.brand-name{color:var(--text)}
.mark{display:block;width:32px;height:32px;flex:none}
.icon{flex:none}.card{max-width:440px;margin:0 auto;padding:var(--p-space-8);background:var(--panel-bg);border:1px solid var(--panel-border);border-radius:var(--panel-radius)}
.card .brand{margin-bottom:var(--p-space-8)}.shell{max-width:1200px;margin:auto}.topbar{display:flex;align-items:center;justify-content:space-between;gap:var(--p-space-4);margin-bottom:var(--p-space-6)}
.workspace{min-height:100dvh;display:grid;grid-template-columns:232px minmax(0,1fr)}
.workspace-sidebar{background:var(--sidebar-bg);border-right:1px solid var(--border);padding:var(--p-space-6) var(--p-space-4)}
.workspace-sidebar>summary{display:none;cursor:pointer;min-height:var(--p-target);align-items:center;font-weight:600}
.sidebar-content{position:sticky;top:var(--p-space-6)}.sidebar-caption{margin:var(--p-space-8) var(--p-space-3) var(--p-space-2);font-size:12px;color:var(--text-3)}
.workspace-sidebar nav{display:grid;gap:var(--p-space-1)}.workspace-sidebar nav a{display:flex;align-items:center;gap:var(--p-space-3);min-height:var(--p-target);padding:10px var(--p-space-3);border-radius:var(--radius-sm);color:var(--text-2)}
.workspace-sidebar nav a:hover{background:var(--card-2);text-decoration:none;color:var(--text)}
.workspace-sidebar nav a[aria-current="page"]{background:var(--sidebar-active-bg);color:var(--sidebar-active-fg);font-weight:600}
.sidebar-foot{margin:var(--p-space-8) var(--p-space-3);font-size:12px;color:var(--text-3)}
.workspace-main{min-width:0}.workspace-topbar{min-height:76px;border-bottom:1px solid var(--border);background:var(--card);padding:var(--p-space-3) var(--content-gutter);display:flex;justify-content:space-between;gap:var(--p-space-4);align-items:center;flex-wrap:wrap}
#account-context,.topbar-actions{display:flex;align-items:center;gap:var(--p-space-2);flex-wrap:wrap}#account-context label{font-size:12px;color:var(--text-2)}
#context-account{max-width:240px;min-width:120px;min-height:var(--p-target);border:1px solid var(--input-border);border-radius:var(--radius-sm);background:var(--input-bg);color:var(--input-fg);padding:0 var(--p-space-3)}
#main-content{max-width:1500px;margin:auto;padding:var(--p-space-6) var(--content-gutter) var(--p-space-8)}
.breadcrumbs ol{display:flex;list-style:none;padding:0;margin:0 0 var(--p-space-6);gap:var(--p-space-2);color:var(--text-3);font-size:12px;flex-wrap:wrap}
.breadcrumbs li+li::before{content:"/";margin-right:var(--p-space-2);color:var(--text-3)}
.page-heading{display:flex;justify-content:space-between;gap:var(--p-space-4);align-items:center;margin-bottom:var(--p-space-6)}
.skip-link{position:fixed;top:var(--p-space-2);left:var(--p-space-2);z-index:10;transform:translateY(-200%);padding:var(--p-space-3);background:var(--card);border:1px solid var(--accent)}.skip-link:focus{transform:none}
.panel{margin-top:var(--section-gap);background:var(--panel-bg);border:1px solid var(--panel-border);border-radius:var(--panel-radius);overflow:hidden;min-width:0}
.panel-head{padding:var(--p-space-4) var(--p-space-6);border-bottom:1px solid var(--border);display:flex;justify-content:space-between;gap:var(--p-space-3);align-items:center;flex-wrap:wrap}
.panel-body{padding:var(--p-space-6)}.table-wrap{overflow-x:auto;max-width:100%}
table{border-collapse:collapse;width:100%;font-size:13px}thead th{padding:var(--p-space-3) var(--p-space-4);text-align:left;font-size:12px;font-weight:550;color:var(--text-2);background:var(--card-2);border-bottom:1px solid var(--border)}
tbody td{padding:var(--p-space-4);border-bottom:1px solid var(--border);vertical-align:middle;overflow-wrap:anywhere}tbody tr:last-child td{border-bottom:0}tbody tr:hover{background:var(--card-2)}
.cell-actions{display:flex;align-items:center;gap:var(--p-space-2);flex-wrap:wrap}.cell-actions form,.topbar-actions form{margin:0}
.field{display:grid;gap:var(--p-space-2);margin-top:var(--p-space-4);min-width:0}.field label{font-size:13px;font-weight:550}
.field input:not([type="checkbox"]),.field select,.field textarea{width:100%;min-width:0;min-height:var(--p-target);border:1px solid var(--input-border);border-radius:var(--radius-sm);padding:10px var(--p-space-3);background:var(--input-bg);color:var(--input-fg)}
.field input::placeholder,.field textarea::placeholder{color:var(--text-3)}.field textarea{min-height:120px;resize:vertical}
.form-grid{display:grid;align-items:start;grid-template-columns:repeat(auto-fit,minmax(min(100%,220px),1fr));gap:0 var(--p-space-4)}
.btn{display:inline-flex;align-items:center;justify-content:center;gap:var(--p-space-2);min-height:var(--p-target);padding:8px var(--p-space-4);border:1px solid var(--button-border);border-radius:var(--radius-sm);background:var(--button-bg);color:var(--button-fg);font-size:13px;font-weight:550;cursor:pointer}
.btn:hover{border-color:var(--border-strong);background:var(--card-2);text-decoration:none}.btn[disabled],.btn[aria-disabled="true"]{opacity:.6;cursor:wait}
.btn-primary,.btn-accent{background:var(--p-orange-500);border-color:var(--p-orange-500);color:var(--accent-ink)}.btn-primary{width:100%;margin-top:var(--p-space-6)}
.btn-primary:hover,.btn-accent:hover{background:var(--p-orange-300);border-color:var(--p-orange-300)}.btn-danger{color:var(--danger)}.btn-danger:hover{background:var(--danger-soft);border-color:var(--danger-line)}.btn-sm{font-size:12px;padding:8px var(--p-space-3)}
.error,.notice{margin:var(--p-space-4) 0;padding:var(--p-space-3) var(--p-space-4);border-radius:var(--radius-sm);border:1px solid var(--border);border-left:3px solid var(--warning);background:var(--warning-soft);color:var(--text)}
.error{border-left-color:var(--danger);background:var(--danger-soft);color:var(--danger)}
.status{display:inline-flex;align-items:center;gap:var(--p-space-1);padding:3px var(--p-space-2);border:1px solid var(--border);border-radius:999px;background:var(--card-2);color:var(--text-2);font-size:12px;white-space:normal}
.status-ok{background:var(--ok-soft);color:var(--ok)}.status-warning{background:var(--warning-soft);color:var(--warning)}.status-danger{background:var(--danger-soft);color:var(--danger)}
.stats{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:var(--p-space-4)}.stat{display:grid;align-content:start;gap:var(--p-space-2);padding:var(--p-space-6);background:var(--card);border:1px solid var(--border);border-radius:var(--radius)}.stat dt{color:var(--text-2);font-size:13px}.stat dd{margin:0;display:grid;gap:var(--p-space-2)}.stat-value{font-size:32px;line-height:1.2;font-weight:650;color:var(--text);font-variant-numeric:tabular-nums}.stat-meta{font-size:13px;line-height:1.6;color:var(--text-2)}
.empty-state{text-align:center;padding:var(--p-space-8) var(--p-space-6)}.empty-state .btn{margin-top:var(--p-space-4)}.pagination{display:flex;justify-content:flex-end;align-items:center;gap:var(--p-space-3);margin-top:var(--p-space-4);flex-wrap:wrap;font-size:13px;color:var(--text-2)}
code,pre{font-family:var(--mono);font-size:12px}pre{white-space:pre-wrap;overflow-wrap:anywhere}code{padding:2px var(--p-space-1);border-radius:4px;background:var(--card-2)}
@media(max-width:1000px){.workspace{grid-template-columns:200px minmax(0,1fr)}.stats{grid-template-columns:repeat(2,minmax(0,1fr))}}
@media(min-width:761px){.resource-table{min-width:700px}.resource-table .status,.resource-table th,.resource-table .cell-nowrap{white-space:nowrap}}
@media(max-width:760px){:root{--content-gutter:var(--p-space-4)}.workspace{display:block}.workspace-sidebar{padding:var(--p-space-2) var(--p-space-4);border-right:0;border-bottom:1px solid var(--border)}.workspace-sidebar>summary{display:flex}.sidebar-content{position:static;padding:var(--p-space-4) 0}.sidebar-caption{margin-top:var(--p-space-4)}.workspace-topbar{padding:var(--p-space-3) var(--p-space-4)}.page-heading{align-items:flex-start;flex-direction:column}h1{font-size:24px}#main-content{padding-top:var(--p-space-4)}.panel-head,.panel-body{padding:var(--p-space-4)}.stats{gap:var(--p-space-2)}.stat{padding:var(--p-space-4)}.stat-value{font-size:26px}
  .resource-table thead{display:none}.resource-table,.resource-table tbody,.resource-table tr,.resource-table td{display:block;width:100%}.resource-table tr{padding:var(--p-space-3) var(--p-space-4);border-bottom:1px solid var(--border)}.resource-table td{display:grid;grid-template-columns:100px minmax(0,1fr);padding:var(--p-space-2) 0;border:0}.resource-table td::before{content:attr(data-label);font-size:12px;color:var(--text-2)}
}
.filters{display:flex;align-items:flex-end;gap:var(--p-space-4);flex-wrap:wrap;margin:var(--p-space-4) 0}.filters .field{flex:1 1 160px;margin:0}.filters>.btn{flex:none}
.field label:has(input[type="checkbox"]){display:flex;align-items:center;gap:var(--p-space-2);min-height:var(--p-target);cursor:pointer}.field input[type="checkbox"]{width:18px;height:18px;flex:none;accent-color:var(--accent)}
.panel-body>p:first-child{margin-top:0}.panel-body>form>.btn:not(.btn-primary),.panel-body>form>.cell-actions,.panel-body>form+.btn,.panel+.cell-actions{margin-top:var(--p-space-4)}
.panel-body dl{display:grid;grid-template-columns:minmax(100px,140px) minmax(0,1fr);gap:var(--p-space-3) var(--p-space-4);margin:0 0 var(--p-space-6)}.panel-body dt{color:var(--text-2)}.panel-body dd{margin:0;min-width:0;white-space:pre-wrap;font-variant-numeric:tabular-nums}
[data-live-value]{display:block;white-space:pre-line;font-variant-numeric:tabular-nums}
.delete-confirm{min-width:0}.delete-confirm>summary{list-style:none;width:max-content}.delete-confirm>summary::-webkit-details-marker{display:none}.delete-confirm>summary::before{content:'+'}.delete-confirm[open]>summary::before{content:'−'}.confirm-body{margin-top:var(--p-space-3);padding:var(--p-space-3);border:1px solid var(--danger-line);border-radius:var(--radius-sm);background:var(--danger-soft);max-width:320px}.confirm-body p{margin:0 0 var(--p-space-3)}
@media(min-width:761px){[data-live-account] td[data-label="账号"]{min-width:120px}[data-live-account] td[data-label="DNS"]{max-width:340px}}
@media(max-width:760px){.field input:not([type="checkbox"]),.field select,.field textarea,#context-account{font-size:16px}.filters .field{flex-basis:100%}.panel-body dl{grid-template-columns:minmax(80px,100px) minmax(0,1fr)}#account-context{min-width:0}#context-account{max-width:100%}}
@media(prefers-reduced-motion:reduce){*,*::before,*::after{scroll-behavior:auto!important;transition:none!important;animation:none!important}}
@media(forced-colors:active){.status,.btn,.stat,.panel{border:1px solid CanvasText}.workspace-sidebar nav a[aria-current="page"]{outline:2px solid Highlight}}
`
