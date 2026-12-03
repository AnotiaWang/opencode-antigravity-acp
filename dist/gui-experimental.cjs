"use strict";Object.defineProperties(exports,{__esModule:{value:!0},[Symbol.toStringTag]:{value:"Module"}});const e=require("solid-js/web"),n=require("solid-js"),xe=require("@opencode/plugin/gui"),ea=require("@opencode/plugin/rpc"),ta=75,aa=90;function oe(a){if(!Number.isFinite(a)||a<=0)return"0";const l=Math.round(a);if(l<1e3)return String(l);if(l<1e6){if(l<1e5){const q=Math.round(l/1e3*10)/10;return Number.isInteger(q)?`${q}k`:`${q.toFixed(1)}k`}const h=Math.round(l/1e3);return h>=1e3?"1M":`${h}k`}const m=Math.round(l/1e6*10)/10;return Number.isInteger(m)?`${m}M`:`${m.toFixed(1)}M`}function Pe(a){if(!a||!Number.isFinite(a.used)||a.used<=0||typeof a.size!="number"||!Number.isFinite(a.size)||a.size<=0)return null;const l=a.used/a.size*100;return Math.min(999,Math.max(0,Math.round(l*10)/10))}function Ct(a){const l=Pe(a);return l===null?"ok":l>=aa?"critical":l>=ta?"low":"ok"}function ra(a){if(!a||!Number.isFinite(a.used)||a.used<=0)return null;const l=oe(a.used),m=Pe(a);if(m!==null&&a.size&&a.size>0){const h=Math.round(m);return`${l}/${oe(a.size)} (${h}%)`}return`${l} ctx`}function na(a){if(!a||!Number.isFinite(a.used)||a.used<=0)return null;const l=oe(a.used),m=Pe(a);if(m!==null&&a.size&&a.size>0){const h=Number.isInteger(m)?`${m}%`:`${m.toFixed(1)}%`;return`${l} / ${oe(a.size)} · ${h}`}return`${l} tokens`}function oa(a,l,m,h){n.createEffect(n.on(a,m));let q=!0;return n.onCleanup(()=>{q=!1}),async(W,O)=>{const R=a(),T=()=>q&&!l.aborted&&a()===R;try{await W(T)}catch(D){T()&&h(D)}finally{T()&&O()}}}function ia(a,{compact:l=!1}={}){const m=a.trim(),h=m.toLowerCase();return h==="5h"?"5h":h==="weekly"||h==="7d"||h==="1w"||l&&h==="week"?l?"wk":"Weekly":h==="daily"||h==="1d"||h==="24h"||l&&h==="day"?l?"day":"Daily":m||"Limit"}function sa(a){const l=Math.min(100,Math.max(0,Number.isFinite(a)?a:0)),m=Math.round(l*10)/10;return Number.isInteger(m)?`${m}%`:`${m.toFixed(1)}%`}function la(a,l=Date.now(),{prefix:m="",compact:h=!1}={}){if(!a)return null;const q=Date.parse(a);if(!Number.isFinite(q)||q<=0)return null;const W=q-l;if(W<=0)return`${m}soon`;const O=h?m:`${m}in `,R=Math.floor(W/6e4);if(R<1)return`${O}<1m`;const T=Math.floor(R/1440),D=Math.floor(R%1440/60),ge=R%60;return T>0?D>0?`${O}${T}d ${D}h`:`${O}${T}d`:D>0?ge>0?`${O}${D}h ${ge}m`:`${O}${D}h`:`${O}${ge}m`}const $t={type:"object",properties:{sessionID:{type:"string"}},required:["sessionID"],additionalProperties:!1},Mt=["turbo","auto","accept-edits","default","plan"],At=["off","manual","dedup","all"],da={type:"object",properties:{agyName:{type:"string"},matchBy:{type:"string",enum:["name","url","command"]},source:{type:"string",enum:["global","workspace","plugin"]}},required:["agyName","matchBy","source"],additionalProperties:!1},ca={type:"object",properties:{name:{type:"string"},type:{type:"string",enum:["local","remote"]},disabled:{type:"boolean"},enabled:{type:"boolean"},duplicateOf:da,skippedByDedup:{type:"boolean"},authRequired:{type:"boolean"}},required:["name","type","disabled","enabled"],additionalProperties:!1},ie={anyOf:[{type:"string"},{type:"null"}]},Je={anyOf:[{type:"number"},{type:"null"}]},ua={type:"object",properties:{id:{type:"string"},name:{type:"string"},window:{type:"string"},windowSeconds:Je,remainingFraction:{type:"number"},remainingPercent:{type:"number"},usedPercent:{type:"number"},resetAt:ie},required:["id","name","window","windowSeconds","remainingFraction","remainingPercent","usedPercent","resetAt"],additionalProperties:!1},pa={type:"object",properties:{name:{type:"string"},description:ie,buckets:{type:"array",items:ua}},required:["name","description","buckets"],additionalProperties:!1},ga={type:"object",properties:{fetchedAt:{type:"number"},planTier:ie,groups:{type:"array",items:pa}},required:["fetchedAt","planTier","groups"],additionalProperties:!1},ba={type:"object",properties:{ok:{type:"boolean"},snapshot:{anyOf:[ga,{type:"null"}]},error:ie,cached:{type:"boolean"}},required:["ok","snapshot","error","cached"],additionalProperties:!1},fa={type:"object",properties:{used:{type:"number"},size:Je,inputTokens:{type:"number"},cachedReadTokens:{type:"number"},outputTokens:{type:"number"},source:{type:"string",enum:["usage_update","gen_metadata"]},updatedAt:{type:"number"}},required:["used","size","source","updatedAt"],additionalProperties:!1},Z={type:"object",properties:{sessionID:{type:"string"},mode:{type:"string",enum:Mt},codeModeEnabled:{type:"boolean"},starting:{type:"boolean"},acpSessionId:ie,connected:{type:"boolean"},busy:{type:"boolean"},modelCount:{type:"number"},relayedToolCount:{type:"number"},lastError:ie,cooldownUntil:Je,sandboxEnabled:{type:"boolean"},extraDirs:{type:"array",items:{type:"string"}},mcpPassthroughMode:{type:"string",enum:At},agyMcpCount:{type:"number"},passthroughMcpServers:{type:"array",items:{type:"string"}},availableMcpServers:{type:"array",items:ca},planTier:ie,contextUsage:{anyOf:[fa,{type:"null"}]}},required:["sessionID","mode","codeModeEnabled","starting","acpSessionId","connected","busy","modelCount","relayedToolCount","lastError","cooldownUntil","sandboxEnabled","extraDirs","mcpPassthroughMode","agyMcpCount","passthroughMcpServers","availableMcpServers","planTier","contextUsage"],additionalProperties:!1},ma=ea.Rpc.define({id:"antigravity-acp",methods:{getState:{input:$t,output:Z},setMode:{input:{type:"object",properties:{sessionID:{type:"string"},mode:{type:"string",enum:Mt}},required:["sessionID","mode"],additionalProperties:!1},output:Z},setCodeMode:{input:{type:"object",properties:{sessionID:{type:"string"},codeModeEnabled:{type:"boolean"}},required:["sessionID","codeModeEnabled"],additionalProperties:!1},output:Z},setPassthroughMcp:{input:{type:"object",properties:{sessionID:{type:"string"},serverName:{type:"string"},enabled:{type:"boolean"}},required:["sessionID","serverName","enabled"],additionalProperties:!1},output:Z},setMcpPassthroughMode:{input:{type:"object",properties:{sessionID:{type:"string"},mode:{type:"string",enum:At}},required:["sessionID","mode"],additionalProperties:!1},output:Z},resetSession:{input:$t,output:Z},warmSession:{input:{type:"object",properties:{sessionID:{type:"string"}},additionalProperties:!1},output:Z},reloadModels:{input:{type:"object",properties:{},additionalProperties:!1},output:{type:"object",properties:{modelCount:{type:"number"}},required:["modelCount"],additionalProperties:!1}},getUsage:{input:{type:"object",properties:{force:{type:"boolean"}},additionalProperties:!1},output:ba}},events:{stateChanged:{schema:Z}}});var ya=e.template("<span class=agy-chip>Sandbox"),va=e.template("<div role=group class=agy-mcp-list>"),ha=e.template("<div class=agy-sec><div class=agy-sec-head><span class=agy-sec-title>Direct MCP passthrough</span><span class=agy-sec-badge></span></div><div role=group class=agy-mcp-mode-seg></div><p class=agy-hint>"),xa=e.template("<div class=agy-quota-loading><span>Checking Antigravity quota..."),wa=e.template('<div class=agy-pop><div class=agy-status><div class=agy-status-main><span class=agy-dot aria-hidden=true></span><span class=agy-status-text></span></div><div class=agy-meta-chips><span class=agy-chip></span></div></div><div class=agy-sec><div class=agy-sec-head><span class=agy-sec-title>Approval mode</span></div><div role=group class=agy-mode-grid></div><p class=agy-hint></p></div><div class=agy-sec><div class=agy-sec-head><span class=agy-sec-title>ACP mode</span><span class=agy-sec-badge></span></div><div role=group class=agy-bridge-seg><button type=button class=agy-bridge-btn><span>Pure ACP</span></button><button type=button class=agy-bridge-btn><span>+ Code Mode</span></button></div><p class=agy-hint></p></div><div class=agy-sec><div class=agy-sec-head><div class=agy-quota-head-left><span class=agy-sec-title>Quota</span></div><button type=button class=agy-quota-refresh aria-label="Refresh Antigravity quota"><span>Refresh</span></button></div><div role=region class=agy-quota-card></div></div><div class=agy-actions>'),Ca=e.template("<div role=alert class=agy-alert><span class=agy-alert-icon aria-hidden=true></span><span class=agy-alert-body>"),$a=e.template("<span class=agy-chip>Live"),Sa=e.template('<div role=progressbar aria-label="Antigravity context window usage"aria-valuemin=0 aria-valuemax=100 class=agy-quota-track><div class=agy-quota-fill>'),ka=e.template("<div class=agy-sec><div class=agy-sec-head><div class=agy-quota-head-left><span class=agy-sec-title>Context window</span></div><span class=agy-quota-pct></span></div><div role=region class=agy-quota-card><p class=agy-hint>"),Ma=e.template("<span class=agy-check-icon aria-hidden=true>"),Aa=e.template("<button type=button class=agy-seg-btn><span>"),_a=e.template("<button type=button class=agy-mcp-mode-btn><span>"),Pa=e.template("<span class=agy-mcp-badge data-tone=auth>auth required"),qa=e.template("<span class=agy-mcp-badge data-tone=agy>in agy"),Ta=e.template("<span class=agy-mcp-badge data-tone=skipped>skipped"),Ea=e.template("<button type=button class=agy-mcp-btn><span class=agy-mcp-name></span><span class=agy-mcp-tags><span class=agy-mcp-tag>"),za=e.template("<span class=agy-chip>"),Oa=e.template("<div role=alert class=agy-alert data-tone=danger><span class=agy-alert-icon aria-hidden=true></span><span class=agy-alert-body>"),Ra=e.template("<p class=agy-hint>No quota buckets returned."),Ua=e.template("<div class=agy-quota-group><div class=agy-quota-group-name>"),Da=e.template("<div class=agy-quota-row><div class=agy-quota-row-meta><span class=agy-quota-win></span><span class=agy-quota-vals><span class=agy-quota-pct></span></span></div><div role=progressbar aria-valuemin=0 aria-valuemax=100 class=agy-quota-track><div class=agy-quota-fill>"),Ia=e.template("<span class=agy-quota-reset>");const St="antigravity-acp",kt=1e4,Fa=2500,Na=3e3,La=20,ja=10,ne={turbo:"Turbo",auto:"Auto","accept-edits":"Accept edits",default:"Ask",plan:"Plan"},Qe=[{id:"turbo",label:"Turbo",detail:"Runs with --dangerously-skip-permissions and bypasses Auto's terminal sandbox."},{id:"auto",label:"Auto",detail:"Approves edits and shell commands automatically."},{id:"accept-edits",label:"Accept edits",detail:"Approves file edits; prompts before shell commands."},{id:"default",label:"Ask",detail:"Prompts before file edits and shell commands."},{id:"plan",label:"Plan",detail:"Creates a plan before executing changes."}],Ve=[{id:"off",label:"Off",detail:"Direct MCP passthrough is off (zero OpenCode MCP servers attached to agy acp)."},{id:"manual",label:"Manual",detail:"Selected servers attach directly to agy acp (~20k-token shared eager schema budget; keep to high-frequency servers)."},{id:"dedup",label:"Dedup",detail:"Auto-attaches enabled OpenCode MCPs except those already active in agy (also skips duplicate top-level tools in the oc relay)."},{id:"all",label:"All",detail:"Auto-attaches all enabled OpenCode MCP servers regardless of agy duplicates (~20k-token shared eager schema budget)."}];function _e(a){if(a instanceof Error)return a.message;if(typeof a=="string")return a;try{const l=JSON.stringify(a);return l===void 0?String(a):l}catch{return String(a)}}function Ha(a){return a<=ja?"critical":a<=La?"low":"ok"}const Ba=`
.agy-pop {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 2px 4px 4px;
  box-sizing: border-box;
  color: var(--v2-text-text-base, #fafafa);
  font-family: var(--v2-font-family-sans, ui-sans-serif, system-ui, -apple-system, sans-serif);
  font-size: 13px;
  line-height: 18px;
  letter-spacing: -0.04px;
  font-variant-numeric: tabular-nums;
}

.agy-status {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 7px 9px;
  border-radius: 7px;
  background: var(--v2-background-bg-base, #161616);
  border: 0.5px solid var(--v2-border-border-muted, rgba(255, 255, 255, 0.08));
}

.agy-status-main {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
}

.agy-dot {
  width: 7px;
  height: 7px;
  flex-shrink: 0;
  border-radius: 999px;
  background: var(--v2-text-text-faint, #777777);
}
.agy-dot[data-state="connected"] { background: var(--v2-state-fg-success, #4ade80); }
.agy-dot[data-state="busy"] {
  background: var(--v2-state-fg-info, #60a5fa);
  animation: agy-pulse 1.5s ease-in-out infinite;
}
.agy-dot[data-state="cooldown"] { background: var(--v2-state-fg-warning, #f59e0b); }
.agy-dot[data-state="error"] { background: var(--v2-state-fg-danger, #f87171); }

@keyframes agy-pulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.42; }
}
:root[data-motion="reduce"] .agy-dot[data-state="busy"] { animation: none; }
@media (prefers-reduced-motion: reduce) {
  .agy-dot[data-state="busy"] { animation: none; }
}

.agy-status-text {
  font-size: 12.5px;
  font-weight: 530;
  color: var(--v2-text-text-base, #fafafa);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.agy-meta-chips {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}

.agy-chip {
  display: inline-flex;
  align-items: center;
  padding: 1px 6px;
  border-radius: 5px;
  background: var(--v2-background-bg-layer-02, #2e2e2e);
  color: var(--v2-text-text-muted, #aeaeae);
  font-size: 11px;
  font-weight: 500;
  line-height: 16px;
  white-space: nowrap;
}

.agy-alert {
  display: flex;
  align-items: flex-start;
  gap: 7px;
  padding: 7px 9px;
  border-radius: 7px;
  font-size: 12px;
  line-height: 16px;
  word-break: break-word;
  border: 0.5px solid var(--v2-state-border-danger, rgba(248, 113, 113, 0.3));
  background: var(--v2-state-bg-danger, rgba(127, 29, 29, 0.35));
  color: var(--v2-state-fg-danger, #fca5a5);
}
.agy-alert[data-tone="warning"] {
  border-color: var(--v2-state-border-warning, rgba(245, 158, 11, 0.35));
  background: var(--v2-state-bg-warning, rgba(120, 53, 15, 0.35));
  color: var(--v2-state-fg-warning, #fcd34d);
}
.agy-alert-icon {
  flex-shrink: 0;
  margin-top: 1px;
}
.agy-alert-body {
  min-width: 0;
  display: -webkit-box;
  -webkit-line-clamp: 3;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

.agy-sec {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.agy-sec-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.agy-sec-title {
  font-size: 11px;
  font-weight: 530;
  line-height: 15px;
  color: var(--v2-text-text-faint, #888888);
  user-select: none;
}

.agy-sec-badge {
  font-size: 11px;
  font-weight: 500;
  line-height: 15px;
  color: var(--v2-text-text-muted, #aeaeae);
}

.agy-mode-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 5px;
}

.agy-seg-btn[data-mode="turbo"] {
  grid-column: 1 / -1;
}

.agy-seg-btn {
  display: inline-flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  min-block-size: 30px;
  padding: 5px 9px;
  border-radius: 6px;
  border: 0.5px solid var(--v2-border-border-muted, rgba(255, 255, 255, 0.08));
  background: var(--v2-background-bg-base, #161616);
  color: var(--v2-text-text-muted, #aeaeae);
  font-family: inherit;
  font-size: 12.5px;
  font-weight: 480;
  line-height: 16px;
  text-align: left;
  cursor: pointer;
  transition: background-color 100ms ease, border-color 100ms ease, color 100ms ease;
}
.agy-seg-btn:hover:not(:disabled, [aria-pressed="true"]) {
  background: var(--v2-overlay-simple-overlay-hover, rgba(255, 255, 255, 0.06));
  color: var(--v2-text-text-base, #fafafa);
}
.agy-seg-btn[aria-pressed="true"] {
  background: var(--v2-background-bg-layer-02, #2e2e2e);
  border-color: var(--v2-border-border-strong, rgba(255, 255, 255, 0.2));
  color: var(--v2-text-text-base, #fafafa);
  font-weight: 540;
}
.agy-seg-btn[aria-pressed="true"] .agy-check-icon {
  color: var(--v2-state-fg-success, #4ade80);
}
.agy-seg-btn:focus-visible {
  outline: 2px solid var(--v2-border-border-focus, #3b82f6);
  outline-offset: 1px;
}
.agy-seg-btn:disabled {
  opacity: 0.6;
  cursor: default;
}

.agy-bridge-seg {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 3px;
  padding: 3px;
  border-radius: 7px;
  background: var(--v2-background-bg-base, #161616);
  border: 0.5px solid var(--v2-border-border-muted, rgba(255, 255, 255, 0.08));
}

.agy-bridge-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  min-block-size: 28px;
  padding: 4px 8px;
  border: 0;
  border-radius: 5px;
  background: transparent;
  color: var(--v2-text-text-muted, #aeaeae);
  font-family: inherit;
  font-size: 12.5px;
  font-weight: 500;
  line-height: 16px;
  white-space: nowrap;
  cursor: pointer;
  transition: background-color 100ms ease, color 100ms ease;
}
.agy-bridge-btn:hover:not(:disabled, [aria-pressed="true"]) {
  background: var(--v2-overlay-simple-overlay-hover, rgba(255, 255, 255, 0.06));
  color: var(--v2-text-text-base, #fafafa);
}
.agy-bridge-btn[aria-pressed="true"] {
  background: var(--v2-background-bg-layer-02, #2e2e2e);
  color: var(--v2-text-text-base, #fafafa);
  box-shadow: var(--v2-elevation-elements, inset 0 0 0 0.5px rgba(255, 255, 255, 0.14));
  font-weight: 540;
}
.agy-bridge-btn:focus-visible {
  outline: 2px solid var(--v2-border-border-focus, #3b82f6);
  outline-offset: 1px;
}
.agy-bridge-btn:disabled {
  opacity: 0.6;
  cursor: default;
}

.agy-hint {
  margin: 0;
  font-size: 11.5px;
  line-height: 15px;
  color: var(--v2-text-text-muted, #9a9a9a);
}

.agy-mcp-mode-seg {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 3px;
  padding: 3px;
  border-radius: 7px;
  background: var(--v2-background-bg-base, #161616);
  border: 0.5px solid var(--v2-border-border-muted, rgba(255, 255, 255, 0.08));
}

.agy-mcp-mode-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  min-block-size: 26px;
  padding: 3px 6px;
  border: 0;
  border-radius: 5px;
  background: transparent;
  color: var(--v2-text-text-muted, #aeaeae);
  font-family: inherit;
  font-size: 11.5px;
  font-weight: 500;
  line-height: 15px;
  white-space: nowrap;
  cursor: pointer;
  transition: background-color 100ms ease, color 100ms ease;
}
.agy-mcp-mode-btn:hover:not(:disabled, [aria-pressed="true"]) {
  background: var(--v2-overlay-simple-overlay-hover, rgba(255, 255, 255, 0.06));
  color: var(--v2-text-text-base, #fafafa);
}
.agy-mcp-mode-btn[aria-pressed="true"] {
  background: var(--v2-background-bg-layer-02, #2e2e2e);
  color: var(--v2-text-text-base, #fafafa);
  box-shadow: var(--v2-elevation-elements, inset 0 0 0 0.5px rgba(255, 255, 255, 0.14));
  font-weight: 540;
}
.agy-mcp-mode-btn:focus-visible {
  outline: 2px solid var(--v2-border-border-focus, #3b82f6);
  outline-offset: 1px;
}
.agy-mcp-mode-btn:disabled {
  opacity: 0.6;
  cursor: default;
}

.agy-mcp-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
  max-height: 140px;
  overflow-y: auto;
}

.agy-mcp-btn {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  width: 100%;
  min-block-size: 28px;
  padding: 4px 8px;
  border: 0.5px solid var(--v2-border-border-muted, rgba(255, 255, 255, 0.08));
  border-radius: 6px;
  background: var(--v2-background-bg-base, #161616);
  color: var(--v2-text-text-muted, #aeaeae);
  font-family: inherit;
  font-size: 12px;
  line-height: 16px;
  text-align: left;
  cursor: pointer;
  transition: background-color 100ms ease, color 100ms ease, border-color 100ms ease;
}
.agy-mcp-btn:hover:not(:disabled) {
  background: var(--v2-overlay-simple-overlay-hover, rgba(255, 255, 255, 0.06));
  color: var(--v2-text-text-base, #fafafa);
}
.agy-mcp-btn[aria-pressed="true"] {
  background: var(--v2-background-bg-layer-02, #2e2e2e);
  color: var(--v2-text-text-base, #fafafa);
  border-color: rgba(255, 255, 255, 0.16);
}
.agy-mcp-btn:disabled {
  opacity: 0.65;
  cursor: default;
}
.agy-mcp-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.agy-mcp-tags {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}
.agy-mcp-badge {
  display: inline-flex;
  align-items: center;
  padding: 0 5px;
  border-radius: 4px;
  font-size: 10px;
  font-weight: 500;
  line-height: 15px;
  white-space: nowrap;
  background: var(--v2-background-bg-layer-02, #2e2e2e);
  color: var(--v2-text-text-muted, #aeaeae);
}
.agy-mcp-badge[data-tone="agy"] {
  background: var(--v2-state-bg-warning, rgba(120, 53, 15, 0.35));
  color: var(--v2-state-fg-warning, #fcd34d);
}
.agy-mcp-badge[data-tone="auth"] {
  background: var(--v2-state-bg-warning, rgba(120, 53, 15, 0.35));
  color: var(--v2-state-fg-warning, #fcd34d);
  border: 0.5px solid var(--v2-state-border-warning, rgba(245, 158, 11, 0.35));
}
.agy-mcp-badge[data-tone="skipped"] {
  background: rgba(255, 255, 255, 0.07);
  color: var(--v2-text-text-faint, #888888);
}
.agy-mcp-tag {
  flex-shrink: 0;
  font-size: 10.5px;
  color: var(--v2-text-text-faint, #888888);
}

.agy-quota-head-left {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.agy-quota-refresh {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 6px;
  border-radius: 5px;
  border: 0.5px solid var(--v2-border-border-muted, rgba(255, 255, 255, 0.08));
  background: transparent;
  color: var(--v2-text-text-muted, #aeaeae);
  font-family: inherit;
  font-size: 11px;
  font-weight: 500;
  line-height: 15px;
  cursor: pointer;
  transition: background-color 100ms ease, color 100ms ease, border-color 100ms ease;
}
.agy-quota-refresh:hover:not(:disabled) {
  background: var(--v2-overlay-simple-overlay-hover, rgba(255, 255, 255, 0.06));
  color: var(--v2-text-text-base, #fafafa);
}
.agy-quota-refresh:focus-visible {
  outline: 2px solid var(--v2-border-border-focus, #3b82f6);
  outline-offset: 1px;
}
.agy-quota-refresh:disabled {
  opacity: 0.6;
  cursor: default;
}

.agy-quota-card {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 8px 9px;
  border-radius: 7px;
  background: var(--v2-background-bg-base, #161616);
  border: 0.5px solid var(--v2-border-border-muted, rgba(255, 255, 255, 0.08));
}

.agy-quota-loading {
  display: flex;
  align-items: center;
  gap: 7px;
  font-size: 12px;
  line-height: 16px;
  color: var(--v2-text-text-muted, #aeaeae);
}

.agy-quota-group {
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.agy-quota-group + .agy-quota-group {
  padding-top: 7px;
  border-top: 0.5px solid var(--v2-border-border-muted, rgba(255, 255, 255, 0.06));
}

.agy-quota-group-name {
  font-size: 11.5px;
  font-weight: 540;
  line-height: 15px;
  color: var(--v2-text-text-base, #fafafa);
}

.agy-quota-row {
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.agy-quota-row-meta {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
  font-size: 11.5px;
  line-height: 15px;
}

.agy-quota-win {
  color: var(--v2-text-text-muted, #aeaeae);
}

.agy-quota-vals {
  display: flex;
  align-items: baseline;
  gap: 5px;
  min-width: 0;
  white-space: nowrap;
}

.agy-quota-pct {
  font-weight: 550;
  color: var(--v2-text-text-base, #fafafa);
}
.agy-quota-pct[data-tone="low"] {
  color: var(--v2-state-fg-warning, #f59e0b);
}
.agy-quota-pct[data-tone="critical"] {
  color: var(--v2-state-fg-danger, #f87171);
}

.agy-quota-reset {
  font-size: 10.5px;
  color: var(--v2-text-text-faint, #888888);
}

.agy-quota-track {
  position: relative;
  height: 4px;
  width: 100%;
  border-radius: 999px;
  overflow: hidden;
  background: var(--v2-background-bg-layer-02, rgba(255, 255, 255, 0.1));
}

.agy-quota-fill {
  height: 100%;
  border-radius: 999px;
  background: var(--v2-state-fg-success, #4ade80);
  transition: width 160ms ease;
}
.agy-quota-fill[data-tone="low"] {
  background: var(--v2-state-fg-warning, #f59e0b);
}
.agy-quota-fill[data-tone="critical"] {
  background: var(--v2-state-fg-danger, #f87171);
}

.agy-actions {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 6px;
  padding-top: 8px;
  border-top: 0.5px solid var(--v2-border-border-muted, rgba(255, 255, 255, 0.08));
}

.agy-action-btn {
  width: 100%;
  min-width: 0;
  justify-content: center;
}
`,Wa=xe.Plugin.define({setup(a){a.add(xe.Style,Ba);const l=()=>a.client.rpc(ma),m=new Map,h=new Set,q=new Set,W=new Map,O=new Set,R=new Map,T=new Map,D=new Map,[ge,_t]=n.createSignal(0),qe=new Map,be=new Map,fe=new Map,I=new Set,Te=new Map,Ee=new Map,[we,Ke]=n.createSignal(null),[ze,Oe]=n.createSignal(!1),[Xe,me]=n.createSignal(null);let se=null,ye=0;const J=t=>{const o=(qe.get(t)??0)+1;return qe.set(t,o),o},G=t=>{let o=m.get(t);return o||(o=n.createSignal(void 0),m.set(t,o)),o},H=t=>({...t?{location:{directory:t}}:{},signal:a.signal}),K=(t,o,i,u)=>{if(a.signal.aborted||i<(be.get(t)??0))return;be.set(t,i),Ee.set(t,Date.now());const[c,g]=G(t),C=n.untrack(c);if(h.add(t),W.delete(t),o.connected?(D.delete(t),R.delete(t)):C?.starting&&!o.starting&&R.set(t,Date.now()),g(o),o.starting)Ye(t,u);else{const A=T.get(t);A!==void 0&&clearTimeout(A),T.delete(t)}},Pt=t=>{if(a.signal.aborted||!t?.sessionID)return;const o=t.sessionID;if(Te.set(o,Date.now()),I.has(o)){const[c,g]=G(o),C=n.untrack(c);if(C){g({...C,starting:t.starting,connected:t.connected,busy:t.busy,lastError:t.lastError,cooldownUntil:t.cooldownUntil,contextUsage:t.contextUsage});return}}const i=n.untrack(le),u=i?.sessionID===o?i.directory:void 0;K(o,t,J(o),u)};let Ce;try{const t=l();typeof t?.events?.on=="function"&&(Ce=t.events.on("stateChanged",o=>{const i=o?.data;i&&typeof i.sessionID=="string"&&Pt(i)},{signal:a.signal}))}catch{Ce=void 0}const X=(t,o,i=!1)=>{if(!t||a.signal.aborted)return Promise.resolve();if(!i){if(h.has(t)||q.has(t))return Promise.resolve();const g=W.get(t);if(g!==void 0&&Date.now()-g<kt)return Promise.resolve()}const u=J(t);q.add(t);const c=(async()=>{try{const g=await l().getState({sessionID:t},H(o));K(t,g,u,o)}catch{!a.signal.aborted&&u>=(be.get(t)??0)&&W.set(t,Date.now())}finally{q.delete(t)}})();return fe.set(t,c),c.finally(()=>{fe.get(t)===c&&fe.delete(t)}),c},qt=async(t,o)=>{if(!t||a.signal.aborted||O.has(t))return;const i=n.untrack(G(t)[0]),u=Date.now();if(i?.connected||i?.starting||(i?.cooldownUntil??0)>u)return;const c=R.get(t);if(c!==void 0&&u-c<kt)return;O.add(t);const g=J(t),C=()=>!a.signal.aborted&&g>=(be.get(t)??0);try{const A=await l().warmSession({sessionID:t},H(o));if(!C())return;!A.starting&&!A.connected&&R.set(t,Date.now()),K(t,A,g,o)}catch{C()&&R.set(t,Date.now())}finally{O.delete(t)}},Ye=(t,o)=>{if(!t||a.signal.aborted||T.has(t))return;const i=D.get(t)??0;D.set(t,i+1);const u=Math.min(1500*Math.pow(2,i),12e3);T.set(t,setTimeout(()=>{if(T.delete(t),a.signal.aborted||!n.untrack(()=>G(t)[0]())?.starting)return;const g=()=>X(t,o,!0),C=fe.get(t);(C?C.then(g,g):g()).finally(()=>{if(a.signal.aborted)return;n.untrack(()=>G(t)[0]())?.starting&&n.untrack(()=>Ye(t,o))})},u))},Re=()=>{const t=a.sessions.current();if(t)return{sessionID:t.id,directory:t.directory??t.location?.directory}},le=n.createMemo(()=>a.screen.current()?.composer.model()?.providerID===St?Re():void 0,void 0,{equals:(t,o)=>t?.sessionID===o?.sessionID&&t?.directory===o?.directory});n.createEffect(n.on(le,t=>{if(!t)return;const{sessionID:o,directory:i}=t;X(o,i),qt(o,i)}));const Tt=n.createMemo(()=>{const t=le();if(!t)return!1;const o=G(t.sessionID)[0](),i=a.screen.current()?.composer?.delivery?.();return!!o?.busy||i==="steer"||i==="queue"});let $e;n.createEffect(n.on([le,Tt],([t,o])=>{if(!t||a.signal.aborted){$e=void 0;return}const{sessionID:i,directory:u}=t;if(!o){if($e===i){$e=void 0;const A=Ee.get(i)??0;Date.now()-A>=1500&&X(i,u,!0)}return}$e=i;let c=!1,g;const C=()=>{c||a.signal.aborted||(g=setTimeout(()=>{if(g=void 0,c||a.signal.aborted)return;const A=Te.get(i)??0;if(Date.now()-A<Na){C();return}X(i,u,!0).finally(()=>{!c&&!a.signal.aborted&&C()})},Fa))};C(),n.onCleanup(()=>{c=!0,g!==void 0&&clearTimeout(g)})}));const Et=n.createMemo(()=>{const t=le();return t?G(t.sessionID)[0]()?.cooldownUntil:void 0});n.createEffect(n.on([le,Et],([t,o])=>{const i=(o??0)-Date.now();if(!t||i<=0||a.signal.aborted)return;const u=setTimeout(()=>{a.signal.aborted||(_t(c=>c+1),X(t.sessionID,t.directory,!0))},i);n.onCleanup(()=>clearTimeout(u))}));const Ze=(t,o=!1)=>{if(a.signal.aborted)return Promise.resolve();if(se&&!o)return se;const i=++ye;Oe(!0),o&&me(null);const u=l().getUsage({force:o},H(t)).then(c=>{a.signal.aborted||i!==ye||(c.ok&&c.snapshot?(Ke(c.snapshot),me(null)):me(c.error??"Failed to load Antigravity quota."))}).catch(c=>{a.signal.aborted||i!==ye||me(_e(c))}).finally(()=>{se===u&&(se=null),!a.signal.aborted&&i===ye&&Oe(!1)});return se=u,u};function zt(t){const o=n.createUniqueId(),[i,u]=n.createSignal(null),[c,g]=n.createSignal(!1),[C,A]=n.createSignal(null),[F,Q]=n.createSignal(null),[et,Ue]=n.createSignal(!1),[Ot,ee]=n.createSignal(null),[tt,Se]=n.createSignal(Date.now()),te=()=>t.session.id,ae=()=>t.session.directory,_=()=>G(te())[0](),ve=oa(()=>t.session.visit,a.signal,()=>{u(null),g(!1),A(null),Q(null),Ue(!1),ee(null)},r=>ee(_e(r)));n.createEffect(()=>{const r=te(),s=ae();n.untrack(()=>{X(r,s,!0),Ze(s,!1)})}),n.createEffect(()=>{const r=_()?.cooldownUntil;if(!r||r<=Date.now())return;Se(Date.now());const s=setInterval(()=>{const b=Date.now();Se(b),b>=r&&clearInterval(s)},1e3);n.onCleanup(()=>clearInterval(s))}),n.createEffect(()=>{const r=we();if(!r||!r.groups.some(b=>b.buckets.some(E=>!!E.resetAt)))return;Se(Date.now());const s=setInterval(()=>{Se(Date.now())},6e4);n.onCleanup(()=>clearInterval(s))});const De=()=>_()?.mode??"auto",de=()=>_()?.codeModeEnabled??!0,Rt=()=>Qe.find(r=>r.id===De())??Qe[1],ce=()=>_()?.mcpPassthroughMode??"manual",Ut=()=>Ve.find(r=>r.id===ce())??Ve[1],Ie=()=>_()?.availableMcpServers??[],at=()=>_()?.passthroughMcpServers?.length??0,rt=()=>_()?.agyMcpCount??0,Fe=()=>{const r=_()?.cooldownUntil;if(!r)return 0;const s=r-tt();return s>0?Math.ceil(s/1e3):0},Dt=()=>{const r=_();return r?.busy||r?.starting?"busy":Fe()>0?"cooldown":r?.lastError?"error":r?.connected?"connected":"idle"},It=()=>{const r=_();if(r?.busy)return"Running";if(r?.starting)return"Starting...";const s=Fe();return s>0?`Cooldown · ${s}s`:r?.lastError?"Error":r?.connected?"Connected":"Standby"},Ft=()=>{const r=Ot();if(r)return{tone:"danger",text:r};const s=Fe(),b=_();if(s>0)return{tone:"warning",text:`Circuit breaker paused requests for ${s}s after upstream API error${b?.lastError?`: ${b.lastError}`:"."}`};if(b?.lastError)return{tone:"danger",text:b.lastError}},nt=()=>{const r=_();return r?r.codeModeEnabled?r.relayedToolCount>0?`Code Mode (${r.relayedToolCount})`:"Code Mode":r.relayedToolCount>0?`Pure ACP (+${r.relayedToolCount})`:"Pure ACP":"Code Mode"},Nt=async r=>{if(i()!==null||De()===r)return;const s=te(),b=ae();ee(null),u(r),I.add(s);const E=J(s);await ve(async()=>{const V=await l().setMode({sessionID:s,mode:r},H(b));K(s,V,E,b)},()=>{I.delete(s),u(null)})},ot=async r=>{if(c()||de()===r)return;const s=te(),b=ae();ee(null),g(!0),I.add(s);const E=J(s);await ve(async V=>{const ue=await l().setCodeMode({sessionID:s,codeModeEnabled:r},H(b));K(s,ue,E,b),V()&&a.toast.show({title:"ACP mode updated",description:r?"Code Mode MCP attached (single 'oc' server, switching reconnects with a plain-text handoff of conversation context)":"Pure ACP — 100% native agy acp, zero bridged MCPs (switching reconnects with a plain-text handoff of conversation context)",variant:"success"})},()=>{I.delete(s),g(!1)})},Lt=async r=>{if(C()!==null||ce()===r)return;const s=te(),b=ae();ee(null),A(r),I.add(s);const E=J(s);await ve(async()=>{const V=await l().setMcpPassthroughMode({sessionID:s,mode:r},H(b));K(s,V,E,b)},()=>{I.delete(s),A(null)})},jt=async(r,s)=>{if(F()!==null)return;const b=te(),E=ae();ee(null),Q(r),I.add(b);const V=J(b);await ve(async()=>{const ue=await l().setPassthroughMcp({sessionID:b,serverName:r,enabled:s},H(E));K(b,ue,V,E)},()=>{I.delete(b),Q(null)})},Ht=async()=>{if(et())return;const r=te(),s=ae();ee(null),Ue(!0),await ve(async b=>{const E=await l().reloadModels({},H(s));X(r,s,!0),b()&&a.toast.show({title:"Antigravity models refreshed",description:`${E.modelCount} models available`,variant:"success"})},()=>Ue(!1))},it=`${o}-context`,st=`${o}-mode`,lt=`${o}-mode-hint`,dt=`${o}-bridge`,Ne=`${o}-bridge-hint`,Le=`${o}-mcp`,je=`${o}-mcp-hint`,ct=`${o}-quota`,Bt=()=>we()?.planTier??_()?.planTier??null,Wt=()=>{const r=_()?.contextUsage;return r&&r.used>0?r:null},Gt=r=>{if(r.source==="gen_metadata"&&(r.cachedReadTokens!==void 0||r.inputTokens!==void 0)){const s=[];if(r.cachedReadTokens!==void 0&&s.push(`Cached ${oe(r.cachedReadTokens)}`),r.inputTokens!==void 0&&s.push(`Uncached ${oe(r.inputTokens)}`),r.outputTokens!==void 0&&r.outputTokens>0&&s.push(`Out ${oe(r.outputTokens)}`),s.length>0)return s.join(" · ")}return"Live occupancy reported by agy during this turn."};return(()=>{var r=wa(),s=r.firstChild,b=s.firstChild,E=b.firstChild,V=E.nextSibling,ue=b.nextSibling,ut=ue.firstChild,ke=s.nextSibling,pt=ke.firstChild,Qt=pt.firstChild,He=pt.nextSibling,gt=He.nextSibling,bt=ke.nextSibling,ft=bt.firstChild,mt=ft.firstChild,Vt=mt.nextSibling,Be=ft.nextSibling,re=Be.firstChild,Jt=re.firstChild,pe=re.nextSibling,Kt=pe.firstChild,yt=Be.nextSibling,We=bt.nextSibling,vt=We.firstChild,Ge=vt.firstChild,Xt=Ge.firstChild,Me=Ge.nextSibling,Yt=Me.firstChild,Ae=vt.nextSibling,Zt=We.nextSibling;return e.insert(V,It),e.insert(ue,e.createComponent(n.Show,{get when(){return _()?.sandboxEnabled},get children(){return ya()}}),ut),e.insert(ut,nt),e.insert(r,e.createComponent(n.Show,{get when(){return Ft()},children:d=>(()=>{var y=Ca(),S=y.firstChild,x=S.nextSibling;return e.insert(S,e.createComponent(a.ui.Icon,{get name(){return d().tone==="warning"?"warning":"circle-exclamation"},size:"small"})),e.insert(x,()=>d().text),e.effect(w=>{var f=d().tone,v=d().text;return f!==w.e&&e.setAttribute(y,"data-tone",w.e=f),v!==w.t&&e.setAttribute(y,"title",w.t=v),w},{e:void 0,t:void 0}),y})()}),ke),e.insert(r,e.createComponent(n.Show,{get when(){return Wt()},children:d=>{const y=()=>na(d()),S=()=>Pe(d()),x=()=>Ct(d()),w=()=>{const f=S();return f===null?"0%":`${Math.max(0,Math.min(100,f))}%`};return(()=>{var f=ka(),v=f.firstChild,p=v.firstChild,B=p.firstChild,P=p.nextSibling,N=v.nextSibling,U=N.firstChild;return e.setAttribute(B,"id",it),e.insert(p,e.createComponent(n.Show,{get when(){return _()?.busy},get children(){return $a()}}),null),e.insert(P,y),e.setAttribute(N,"aria-labelledby",it),e.insert(N,e.createComponent(n.Show,{get when(){return S()!==null},get children(){var k=Sa(),L=k.firstChild;return e.effect(z=>{var j=Math.round(S()??0),$=x(),M=w();return j!==z.e&&e.setAttribute(k,"aria-valuenow",z.e=j),$!==z.t&&e.setAttribute(L,"data-tone",z.t=$),M!==z.a&&e.setStyleProperty(L,"width",z.a=M),z},{e:void 0,t:void 0,a:void 0}),k}}),U),e.insert(U,()=>Gt(d())),e.effect(()=>e.setAttribute(P,"data-tone",x())),f})()}}),ke),e.setAttribute(Qt,"id",st),e.setAttribute(He,"aria-labelledby",st),e.insert(He,e.createComponent(n.For,{each:Qe,children:d=>{const y=()=>De()===d.id,S=()=>i()===d.id;return(()=>{var x=Aa(),w=x.firstChild;return x.$$click=()=>{Nt(d.id)},e.setAttribute(x,"aria-describedby",lt),e.insert(w,()=>d.label),e.insert(x,e.createComponent(n.Show,{get when(){return!S()},get fallback(){return e.createComponent(a.ui.Loader,{size:"small"})},get children(){return e.createComponent(n.Show,{get when(){return y()},get children(){var f=Ma();return e.insert(f,e.createComponent(a.ui.Icon,{name:"check-small",size:"small"})),f}})}}),null),e.effect(f=>{var v=d.id,p=y(),B=i()!==null;return v!==f.e&&e.setAttribute(x,"data-mode",f.e=v),p!==f.t&&e.setAttribute(x,"aria-pressed",f.t=p),B!==f.a&&(x.disabled=f.a=B),f},{e:void 0,t:void 0,a:void 0}),x})()}})),e.setAttribute(gt,"id",lt),e.insert(gt,()=>Rt().detail),e.setAttribute(mt,"id",dt),e.insert(Vt,nt),e.setAttribute(Be,"aria-labelledby",dt),re.$$click=()=>{ot(!1)},e.setAttribute(re,"aria-describedby",Ne),e.insert(re,e.createComponent(n.Show,{get when(){return e.memo(()=>!!c())()&&de()},get children(){return e.createComponent(a.ui.Loader,{size:"small"})}}),Jt),pe.$$click=()=>{ot(!0)},e.setAttribute(pe,"aria-describedby",Ne),e.insert(pe,e.createComponent(n.Show,{get when(){return e.memo(()=>!!c())()&&!de()},get children(){return e.createComponent(a.ui.Loader,{size:"small"})}}),Kt),e.setAttribute(yt,"id",Ne),e.insert(yt,()=>de()?"Code Mode default: attaches only the single 'oc' Code Mode MCP server (zero prompt injection; switching reconnects with a plain-text handoff of conversation context).":"Pure ACP opt-out: mcpServers [], zero bridged MCPs, 100% native agy acp (switching reconnects with a plain-text handoff of conversation context)."),e.insert(r,e.createComponent(n.Show,{get when(){return Ie().length>0||ce()!=="manual"},get children(){var d=ha(),y=d.firstChild,S=y.firstChild,x=S.nextSibling,w=y.nextSibling,f=w.nextSibling;return e.setAttribute(S,"id",Le),e.insert(x,(()=>{var v=e.memo(()=>ce()==="off");return()=>v()?"Off":e.memo(()=>at()>0)()?`${at()} active`:"None"})(),null),e.insert(x,(()=>{var v=e.memo(()=>rt()>0);return()=>v()?` · ${rt()} in agy`:""})(),null),e.setAttribute(w,"aria-labelledby",Le),e.insert(w,e.createComponent(n.For,{each:Ve,children:v=>{const p=()=>ce()===v.id,B=()=>C()===v.id;return(()=>{var P=_a(),N=P.firstChild;return P.$$click=()=>{Lt(v.id)},e.setAttribute(P,"aria-describedby",je),e.insert(P,e.createComponent(n.Show,{get when(){return B()},get children(){return e.createComponent(a.ui.Loader,{size:"small"})}}),N),e.insert(N,()=>v.label),e.effect(U=>{var k=p(),L=C()!==null||F()!==null;return k!==U.e&&e.setAttribute(P,"aria-pressed",U.e=k),L!==U.t&&(P.disabled=U.t=L),U},{e:void 0,t:void 0}),P})()}})),e.insert(d,e.createComponent(n.Show,{get when(){return Ie().length>0},get children(){var v=va();return e.setAttribute(v,"aria-labelledby",Le),e.insert(v,e.createComponent(n.For,{get each(){return Ie()},children:p=>{const B=()=>F()===p.name,P=()=>p.duplicateOf?`Already active in agy as "${p.duplicateOf.agyName}" (matched by ${p.duplicateOf.matchBy}, ${p.duplicateOf.source})`:void 0,N=()=>p.authRequired?"Upstream returned 401: OpenCode OAuth tokens cannot be forwarded directly to agy. Use Code Mode or sign in via agy.":void 0,U=()=>{const k=[N(),P()].filter(Boolean);return k.length>0?k.join(" · "):void 0};return(()=>{var k=Ea(),L=k.firstChild,z=L.nextSibling,j=z.firstChild;return k.$$click=()=>{jt(p.name,!p.enabled)},e.setAttribute(k,"aria-describedby",je),e.insert(L,()=>p.name),e.insert(z,e.createComponent(n.Show,{get when(){return p.authRequired},get children(){var $=Pa();return e.effect(()=>e.setAttribute($,"title",N())),$}}),j),e.insert(z,e.createComponent(n.Show,{get when(){return p.duplicateOf},get children(){var $=qa();return e.effect(()=>e.setAttribute($,"title",P())),$}}),j),e.insert(z,e.createComponent(n.Show,{get when(){return p.skippedByDedup},get children(){var $=Ta();return e.effect(()=>e.setAttribute($,"title",P())),$}}),j),e.insert(j,e.createComponent(n.Show,{get when(){return!B()},get fallback(){return e.createComponent(a.ui.Loader,{size:"small"})},get children(){return e.memo(()=>!!p.disabled)()?"disabled":e.memo(()=>!!p.skippedByDedup)()?p.type:e.memo(()=>!!p.enabled)()?`${p.type} · ON`:p.type}})),e.effect($=>{var M=p.enabled,Y=U(),he=p.disabled||ce()!=="manual"||F()!==null||C()!==null;return M!==$.e&&e.setAttribute(k,"aria-pressed",$.e=M),Y!==$.t&&e.setAttribute(k,"title",$.t=Y),he!==$.a&&(k.disabled=$.a=he),$},{e:void 0,t:void 0,a:void 0}),k})()}})),v}}),f),e.setAttribute(f,"id",je),e.insert(f,()=>Ut().detail),d}}),We),e.setAttribute(Xt,"id",ct),e.insert(Ge,e.createComponent(n.Show,{get when(){return Bt()},children:d=>(()=>{var y=za();return e.insert(y,d),y})()}),null),Me.$$click=()=>{Ze(ae(),!0)},e.insert(Me,e.createComponent(n.Show,{get when(){return ze()},get fallback(){return e.createComponent(a.ui.Icon,{name:"refresh",size:"small"})},get children(){return e.createComponent(a.ui.Loader,{size:"small"})}}),Yt),e.setAttribute(Ae,"aria-labelledby",ct),e.insert(Ae,e.createComponent(n.Show,{get when(){return e.memo(()=>!!(ze()&&!we()))()&&!Xe()},get children(){var d=xa(),y=d.firstChild;return e.insert(d,e.createComponent(a.ui.Loader,{size:"small"}),y),d}}),null),e.insert(Ae,e.createComponent(n.Show,{get when(){return Xe()},children:d=>(()=>{var y=Oa(),S=y.firstChild,x=S.nextSibling;return e.insert(S,e.createComponent(a.ui.Icon,{name:"circle-exclamation",size:"small"})),e.insert(x,d),e.effect(()=>e.setAttribute(y,"title",d())),y})()}),null),e.insert(Ae,e.createComponent(n.Show,{get when(){return we()},children:d=>e.createComponent(n.Show,{get when(){return d().groups.length>0},get fallback(){return Ra()},get children(){return e.createComponent(n.For,{get each(){return d().groups},children:y=>(()=>{var S=Ua(),x=S.firstChild;return e.insert(x,()=>y.name),e.insert(S,e.createComponent(n.For,{get each(){return y.buckets},children:w=>{const f=()=>ia(w.window),v=()=>sa(w.remainingPercent),p=()=>Ha(w.remainingPercent),B=()=>la(w.resetAt,tt(),{prefix:"resets "}),P=()=>`${Math.max(0,Math.min(100,w.remainingPercent))}%`;return(()=>{var N=Da(),U=N.firstChild,k=U.firstChild,L=k.nextSibling,z=L.firstChild,j=U.nextSibling,$=j.firstChild;return e.insert(k,f),e.insert(z,v),e.insert(L,e.createComponent(n.Show,{get when(){return B()},children:M=>(()=>{var Y=Ia();return e.insert(Y,()=>`· ${M()}`),Y})()}),null),e.effect(M=>{var Y=p(),he=`${y.name} ${f()} remaining`,ht=Math.round(w.remainingPercent),xt=p(),wt=P();return Y!==M.e&&e.setAttribute(z,"data-tone",M.e=Y),he!==M.t&&e.setAttribute(j,"aria-label",M.t=he),ht!==M.a&&e.setAttribute(j,"aria-valuenow",M.a=ht),xt!==M.o&&e.setAttribute($,"data-tone",M.o=xt),wt!==M.i&&e.setStyleProperty($,"width",M.i=wt),M},{e:void 0,t:void 0,a:void 0,o:void 0,i:void 0}),N})()}}),null),S})()})}})}),null),e.insert(Zt,e.createComponent(a.ui.Button,{size:"small",variant:"neutral",icon:"refresh",get busy(){return et()},class:"agy-action-btn",onClick:()=>{Ht()},get children(){return`Models (${_()?.modelCount??9})`}})),e.effect(d=>{var y=Dt(),S=!de(),x=c(),w=de(),f=c(),v=ze();return y!==d.e&&e.setAttribute(E,"data-state",d.e=y),S!==d.t&&e.setAttribute(re,"aria-pressed",d.t=S),x!==d.a&&(re.disabled=d.a=x),w!==d.o&&e.setAttribute(pe,"aria-pressed",d.o=w),f!==d.i&&(pe.disabled=d.i=f),v!==d.n&&(Me.disabled=d.n=v),d},{e:void 0,t:void 0,a:void 0,o:void 0,i:void 0,n:void 0}),r})()}return a.add(xe.ComposerPill,{id:"controls",order:-10,show(t){if(t.screen.composer.model()?.providerID!==St)return;const i=G(t.session.id)[0](),u=i?.mode??"auto";i?.cooldownUntil&&ge();const c=!!(i?.cooldownUntil&&i.cooldownUntil>Date.now()),g=ra(i?.contextUsage),C=Ct(i?.contextUsage),A=C==="critical"?"danger":C==="low"?"warning":"success";let F=`ACP · ${ne[u]}`,Q;return i?.busy?(F=g?`ACP · ${ne[u]} · Running · ${g}`:`ACP · ${ne[u]} · Running`,Q=A):i?.starting?F=`ACP · ${ne[u]} · Starting...`:c?(F="ACP · Cooldown",Q="warning"):i?.lastError?(F=`ACP · ${ne[u]} · Error`,Q="danger"):i?.connected&&(F=g?`ACP · ${ne[u]} · ${g}`:`ACP · ${ne[u]} · Connected`,Q=A),{icon:"brain",label:F,title:"Antigravity ACP",tone:Q}},menu:t=>zt(t)}),a.add(xe.Command,()=>({id:"reset",title:"Antigravity ACP: Reset Session",section:"session",slash:{name:"agy-reset"},run:async()=>{const t=Re();if(!t)return;const o=J(t.sessionID);I.add(t.sessionID);try{const i=await l().resetSession({sessionID:t.sessionID},H(t.directory));K(t.sessionID,i,o,t.directory),a.toast.show({title:"Antigravity ACP session reset",variant:"success"})}catch(i){a.toast.show({title:"Antigravity ACP session reset failed",description:_e(i),variant:"error"})}finally{I.delete(t.sessionID)}}})),a.add(xe.Command,()=>({id:"reload",title:"Antigravity ACP: Reload Models",section:"model",slash:{name:"agy-reload"},run:async()=>{const t=Re();try{const o=await l().reloadModels({},H(t?.directory));t&&X(t.sessionID,t.directory,!0),a.toast.show({title:"Antigravity models refreshed",description:`${o.modelCount} models available`,variant:"success"})}catch(o){a.toast.show({title:"Antigravity model reload failed",description:_e(o),variant:"error"})}}})),()=>{try{Ce?.()}catch{}Ce=void 0,m.clear(),h.clear(),q.clear(),W.clear(),O.clear(),R.clear(),qe.clear(),be.clear(),fe.clear(),I.clear(),Te.clear(),Ee.clear();for(const t of T.values())clearTimeout(t);T.clear(),D.clear(),se=null,ye+=1,Ke(null),me(null),Oe(!1)}}});e.delegateEvents(["click"]);exports.default=Wa;
