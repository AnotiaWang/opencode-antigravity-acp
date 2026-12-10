"use strict";Object.defineProperties(exports,{__esModule:{value:!0},[Symbol.toStringTag]:{value:"Module"}});const e=require("solid-js/web"),n=require("solid-js"),xe=require("@opencode/plugin/gui"),ea=require("@opencode/plugin/rpc"),ta=75,aa=90;function ie(a){if(!Number.isFinite(a)||a<=0)return"0";const l=Math.round(a);if(l<1e3)return String(l);if(l<1e6){if(l<1e5){const q=Math.round(l/1e3*10)/10;return Number.isInteger(q)?`${q}k`:`${q.toFixed(1)}k`}const x=Math.round(l/1e3);return x>=1e3?"1M":`${x}k`}const m=Math.round(l/1e6*10)/10;return Number.isInteger(m)?`${m}M`:`${m.toFixed(1)}M`}function _e(a){if(!a||!Number.isFinite(a.used)||a.used<=0||typeof a.size!="number"||!Number.isFinite(a.size)||a.size<=0)return null;const l=a.used/a.size*100;return Math.min(999,Math.max(0,Math.round(l*10)/10))}function Ct(a){const l=_e(a);return l===null?"ok":l>=aa?"critical":l>=ta?"low":"ok"}function ra(a){if(!a||!Number.isFinite(a.used)||a.used<=0)return null;const l=ie(a.used),m=_e(a);if(m!==null&&a.size&&a.size>0){const x=Math.round(m);return`${l}/${ie(a.size)} (${x}%)`}return`${l} ctx`}function na(a){if(!a||!Number.isFinite(a.used)||a.used<=0)return null;const l=ie(a.used),m=_e(a);if(m!==null&&a.size&&a.size>0){const x=Number.isInteger(m)?`${m}%`:`${m.toFixed(1)}%`;return`${l} / ${ie(a.size)} · ${x}`}return`${l} tokens`}function oa(a,l,m,x){n.createEffect(n.on(a,m));let q=!0;return n.onCleanup(()=>{q=!1}),async(G,O)=>{const R=a(),T=()=>q&&!l.aborted&&a()===R;try{await G(T)}catch(U){T()&&x(U)}finally{T()&&O()}}}function ia(a,{compact:l=!1}={}){const m=a.trim(),x=m.toLowerCase();return x==="5h"?"5h":x==="weekly"||x==="7d"||x==="1w"||l&&x==="week"?l?"wk":"Weekly":x==="daily"||x==="1d"||x==="24h"||l&&x==="day"?l?"day":"Daily":m||"Limit"}function sa(a){const l=Math.min(100,Math.max(0,Number.isFinite(a)?a:0)),m=Math.round(l*10)/10;return Number.isInteger(m)?`${m}%`:`${m.toFixed(1)}%`}function la(a,l=Date.now(),{prefix:m="",compact:x=!1}={}){if(!a)return null;const q=Date.parse(a);if(!Number.isFinite(q)||q<=0)return null;const G=q-l;if(G<=0)return`${m}soon`;const O=x?m:`${m}in `,R=Math.floor(G/6e4);if(R<1)return`${O}<1m`;const T=Math.floor(R/1440),U=Math.floor(R%1440/60),be=R%60;return T>0?U>0?`${O}${T}d ${U}h`:`${O}${T}d`:U>0?be>0?`${O}${U}h ${be}m`:`${O}${U}h`:`${O}${be}m`}const $t={type:"object",properties:{sessionID:{type:"string"}},required:["sessionID"],additionalProperties:!1},Mt=["turbo","auto","accept-edits","default","plan"],At=["off","manual","dedup","all"],da={type:"object",properties:{agyName:{type:"string"},matchBy:{type:"string",enum:["name","url","command"]},source:{type:"string",enum:["global","workspace","plugin"]},disabledInAgy:{type:"boolean"}},required:["agyName","matchBy","source"],additionalProperties:!1},ca={type:"object",properties:{name:{type:"string"},type:{type:"string",enum:["local","remote"]},disabled:{type:"boolean"},enabled:{type:"boolean"},duplicateOf:da,skippedByDedup:{type:"boolean"},authRequired:{type:"boolean"}},required:["name","type","disabled","enabled"],additionalProperties:!1},se={anyOf:[{type:"string"},{type:"null"}]},Je={anyOf:[{type:"number"},{type:"null"}]},ua={type:"object",properties:{id:{type:"string"},name:{type:"string"},window:{type:"string"},windowSeconds:Je,remainingFraction:{type:"number"},remainingPercent:{type:"number"},usedPercent:{type:"number"},resetAt:se},required:["id","name","window","windowSeconds","remainingFraction","remainingPercent","usedPercent","resetAt"],additionalProperties:!1},pa={type:"object",properties:{name:{type:"string"},description:se,buckets:{type:"array",items:ua}},required:["name","description","buckets"],additionalProperties:!1},ga={type:"object",properties:{fetchedAt:{type:"number"},planTier:se,groups:{type:"array",items:pa}},required:["fetchedAt","planTier","groups"],additionalProperties:!1},ba={type:"object",properties:{ok:{type:"boolean"},snapshot:{anyOf:[ga,{type:"null"}]},error:se,cached:{type:"boolean"}},required:["ok","snapshot","error","cached"],additionalProperties:!1},fa={type:"object",properties:{used:{type:"number"},size:Je,inputTokens:{type:"number"},cachedReadTokens:{type:"number"},outputTokens:{type:"number"},source:{type:"string",enum:["usage_update","gen_metadata"]},updatedAt:{type:"number"}},required:["used","size","source","updatedAt"],additionalProperties:!1},ee={type:"object",properties:{sessionID:{type:"string"},mode:{type:"string",enum:Mt},codeModeEnabled:{type:"boolean"},starting:{type:"boolean"},acpSessionId:se,connected:{type:"boolean"},busy:{type:"boolean"},modelCount:{type:"number"},relayedToolCount:{type:"number"},lastError:se,cooldownUntil:Je,sandboxEnabled:{type:"boolean"},extraDirs:{type:"array",items:{type:"string"}},mcpPassthroughMode:{type:"string",enum:At},agyMcpCount:{type:"number"},passthroughMcpServers:{type:"array",items:{type:"string"}},availableMcpServers:{type:"array",items:ca},planTier:se,contextUsage:{anyOf:[fa,{type:"null"}]}},required:["sessionID","mode","codeModeEnabled","starting","acpSessionId","connected","busy","modelCount","relayedToolCount","lastError","cooldownUntil","sandboxEnabled","extraDirs","mcpPassthroughMode","agyMcpCount","passthroughMcpServers","availableMcpServers","planTier","contextUsage"],additionalProperties:!1},ma=ea.Rpc.define({id:"antigravity-acp",methods:{getState:{input:$t,output:ee},setMode:{input:{type:"object",properties:{sessionID:{type:"string"},mode:{type:"string",enum:Mt}},required:["sessionID","mode"],additionalProperties:!1},output:ee},setCodeMode:{input:{type:"object",properties:{sessionID:{type:"string"},codeModeEnabled:{type:"boolean"}},required:["sessionID","codeModeEnabled"],additionalProperties:!1},output:ee},setPassthroughMcp:{input:{type:"object",properties:{sessionID:{type:"string"},serverName:{type:"string"},enabled:{type:"boolean"}},required:["sessionID","serverName","enabled"],additionalProperties:!1},output:ee},setMcpPassthroughMode:{input:{type:"object",properties:{sessionID:{type:"string"},mode:{type:"string",enum:At}},required:["sessionID","mode"],additionalProperties:!1},output:ee},resetSession:{input:$t,output:ee},warmSession:{input:{type:"object",properties:{sessionID:{type:"string"}},additionalProperties:!1},output:ee},reloadModels:{input:{type:"object",properties:{},additionalProperties:!1},output:{type:"object",properties:{modelCount:{type:"number"}},required:["modelCount"],additionalProperties:!1}},getUsage:{input:{type:"object",properties:{force:{type:"boolean"}},additionalProperties:!1},output:ba}},events:{stateChanged:{schema:ee}}});var ya=e.template("<span class=agy-chip>Sandbox"),va=e.template("<div role=group class=agy-mcp-list>"),ha=e.template("<div class=agy-sec><div class=agy-sec-head><span class=agy-sec-title>Direct MCP passthrough</span><span class=agy-sec-badge></span></div><div role=group class=agy-mcp-mode-seg></div><p class=agy-hint>"),xa=e.template("<div class=agy-quota-loading><span>Checking Antigravity quota..."),wa=e.template('<div class=agy-pop><div class=agy-status><div class=agy-status-main><span class=agy-dot aria-hidden=true></span><span class=agy-status-text></span></div><div class=agy-meta-chips><span class=agy-chip></span></div></div><div class=agy-sec><div class=agy-sec-head><span class=agy-sec-title>Approval mode</span></div><div role=group class=agy-mode-grid></div><p class=agy-hint></p></div><div class=agy-sec><div class=agy-sec-head><span class=agy-sec-title>ACP mode</span><span class=agy-sec-badge></span></div><div role=group class=agy-bridge-seg><button type=button class=agy-bridge-btn><span>Pure ACP</span></button><button type=button class=agy-bridge-btn><span>+ Code Mode</span></button></div><p class=agy-hint></p></div><div class=agy-sec><div class=agy-sec-head><div class=agy-quota-head-left><span class=agy-sec-title>Quota</span></div><button type=button class=agy-quota-refresh aria-label="Refresh Antigravity quota"><span>Refresh</span></button></div><div role=region class=agy-quota-card></div></div><div class=agy-actions>'),Ca=e.template("<div role=alert class=agy-alert><span class=agy-alert-icon aria-hidden=true></span><span class=agy-alert-body>"),$a=e.template("<span class=agy-chip>Live"),Sa=e.template('<div role=progressbar aria-label="Antigravity context window usage"aria-valuemin=0 aria-valuemax=100 class=agy-quota-track><div class=agy-quota-fill>'),ka=e.template("<div class=agy-sec><div class=agy-sec-head><div class=agy-quota-head-left><span class=agy-sec-title>Context window</span></div><span class=agy-quota-pct></span></div><div role=region class=agy-quota-card><p class=agy-hint>"),Ma=e.template("<span class=agy-check-icon aria-hidden=true>"),Aa=e.template("<button type=button class=agy-seg-btn><span>"),Pa=e.template("<button type=button class=agy-mcp-mode-btn><span>"),_a=e.template("<span class=agy-mcp-badge data-tone=auth>auth required"),qa=e.template("<span class=agy-mcp-badge>"),Ta=e.template("<span class=agy-mcp-badge data-tone=skipped>skipped"),Ea=e.template("<button type=button class=agy-mcp-btn><span class=agy-mcp-name></span><span class=agy-mcp-tags><span class=agy-mcp-tag>"),za=e.template("<span class=agy-chip>"),Oa=e.template("<div role=alert class=agy-alert data-tone=danger><span class=agy-alert-icon aria-hidden=true></span><span class=agy-alert-body>"),Ra=e.template("<p class=agy-hint>No quota buckets returned."),Ia=e.template("<div class=agy-quota-group><div class=agy-quota-group-name>"),Ua=e.template("<div class=agy-quota-row><div class=agy-quota-row-meta><span class=agy-quota-win></span><span class=agy-quota-vals><span class=agy-quota-pct></span></span></div><div role=progressbar aria-valuemin=0 aria-valuemax=100 class=agy-quota-track><div class=agy-quota-fill>"),Da=e.template("<span class=agy-quota-reset>");const St="antigravity-acp",kt=1e4,Na=2500,Fa=3e3,La=20,ja=10,oe={turbo:"Turbo",auto:"Auto","accept-edits":"Accept edits",default:"Ask",plan:"Plan"},Qe=[{id:"turbo",label:"Turbo",detail:"Runs with --dangerously-skip-permissions and bypasses Auto's terminal sandbox."},{id:"auto",label:"Auto",detail:"Approves edits and shell commands automatically."},{id:"accept-edits",label:"Accept edits",detail:"Approves file edits; prompts before shell commands."},{id:"default",label:"Ask",detail:"Prompts before file edits and shell commands."},{id:"plan",label:"Plan",detail:"Creates a plan before executing changes."}],Ve=[{id:"off",label:"Off",detail:"Direct MCP passthrough is off (zero OpenCode MCP servers attached to agy acp)."},{id:"manual",label:"Manual",detail:"Selected servers attach directly to agy acp (lazy-loaded by default on agy >= 1.5.26; shares ~20k-token eager budget on older agy or when opted into eagerMcpServers)."},{id:"dedup",label:"Dedup",detail:"Auto-attaches enabled OpenCode MCPs except those already active or explicitly disabled in agy (keeps Code Mode access for agy-disabled servers, skips active duplicates in the oc relay)."},{id:"all",label:"All",detail:"Auto-attaches all enabled OpenCode MCP servers regardless of agy duplicates (lazy-loaded by default on agy >= 1.5.26; shares ~20k-token eager budget on older agy)."}];function Pe(a){if(a instanceof Error)return a.message;if(typeof a=="string")return a;try{const l=JSON.stringify(a);return l===void 0?String(a):l}catch{return String(a)}}function Ha(a){return a<=ja?"critical":a<=La?"low":"ok"}const Ba=`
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
`,Wa=xe.Plugin.define({setup(a){a.add(xe.Style,Ba);const l=()=>a.client.rpc(ma),m=new Map,x=new Set,q=new Set,G=new Map,O=new Set,R=new Map,T=new Map,U=new Map,[be,Pt]=n.createSignal(0),qe=new Map,fe=new Map,me=new Map,D=new Set,Te=new Map,Ee=new Map,[we,Ke]=n.createSignal(null),[ze,Oe]=n.createSignal(!1),[Xe,ye]=n.createSignal(null);let le=null,ve=0;const K=t=>{const o=(qe.get(t)??0)+1;return qe.set(t,o),o},Q=t=>{let o=m.get(t);return o||(o=n.createSignal(void 0),m.set(t,o)),o},B=t=>({...t?{location:{directory:t}}:{},signal:a.signal}),X=(t,o,i,p)=>{if(a.signal.aborted||i<(fe.get(t)??0))return;fe.set(t,i),Ee.set(t,Date.now());const[u,g]=Q(t),S=n.untrack(u);if(x.add(t),G.delete(t),o.connected?(U.delete(t),R.delete(t)):S?.starting&&!o.starting&&R.set(t,Date.now()),g(o),o.starting)Ye(t,p);else{const A=T.get(t);A!==void 0&&clearTimeout(A),T.delete(t)}},_t=t=>{if(a.signal.aborted||!t?.sessionID)return;const o=t.sessionID;if(Te.set(o,Date.now()),D.has(o)){const[u,g]=Q(o),S=n.untrack(u);if(S){g({...S,starting:t.starting,connected:t.connected,busy:t.busy,lastError:t.lastError,cooldownUntil:t.cooldownUntil,contextUsage:t.contextUsage});return}}const i=n.untrack(de),p=i?.sessionID===o?i.directory:void 0;X(o,t,K(o),p)};let Ce;try{const t=l();typeof t?.events?.on=="function"&&(Ce=t.events.on("stateChanged",o=>{const i=o?.data;i&&typeof i.sessionID=="string"&&_t(i)},{signal:a.signal}))}catch{Ce=void 0}const Y=(t,o,i=!1)=>{if(!t||a.signal.aborted)return Promise.resolve();if(!i){if(x.has(t)||q.has(t))return Promise.resolve();const g=G.get(t);if(g!==void 0&&Date.now()-g<kt)return Promise.resolve()}const p=K(t);q.add(t);const u=(async()=>{try{const g=await l().getState({sessionID:t},B(o));X(t,g,p,o)}catch{!a.signal.aborted&&p>=(fe.get(t)??0)&&G.set(t,Date.now())}finally{q.delete(t)}})();return me.set(t,u),u.finally(()=>{me.get(t)===u&&me.delete(t)}),u},qt=async(t,o)=>{if(!t||a.signal.aborted||O.has(t))return;const i=n.untrack(Q(t)[0]),p=Date.now();if(i?.connected||i?.starting||(i?.cooldownUntil??0)>p)return;const u=R.get(t);if(u!==void 0&&p-u<kt)return;O.add(t);const g=K(t),S=()=>!a.signal.aborted&&g>=(fe.get(t)??0);try{const A=await l().warmSession({sessionID:t},B(o));if(!S())return;!A.starting&&!A.connected&&R.set(t,Date.now()),X(t,A,g,o)}catch{S()&&R.set(t,Date.now())}finally{O.delete(t)}},Ye=(t,o)=>{if(!t||a.signal.aborted||T.has(t))return;const i=U.get(t)??0;U.set(t,i+1);const p=Math.min(1500*Math.pow(2,i),12e3);T.set(t,setTimeout(()=>{if(T.delete(t),a.signal.aborted||!n.untrack(()=>Q(t)[0]())?.starting)return;const g=()=>Y(t,o,!0),S=me.get(t);(S?S.then(g,g):g()).finally(()=>{if(a.signal.aborted)return;n.untrack(()=>Q(t)[0]())?.starting&&n.untrack(()=>Ye(t,o))})},p))},Re=()=>{const t=a.sessions.current();if(t)return{sessionID:t.id,directory:t.directory??t.location?.directory}},de=n.createMemo(()=>a.screen.current()?.composer.model()?.providerID===St?Re():void 0,void 0,{equals:(t,o)=>t?.sessionID===o?.sessionID&&t?.directory===o?.directory});n.createEffect(n.on(de,t=>{if(!t)return;const{sessionID:o,directory:i}=t;Y(o,i),qt(o,i)}));const Tt=n.createMemo(()=>{const t=de();if(!t)return!1;const o=Q(t.sessionID)[0](),i=a.screen.current()?.composer?.delivery?.();return!!o?.busy||i==="steer"||i==="queue"});let $e;n.createEffect(n.on([de,Tt],([t,o])=>{if(!t||a.signal.aborted){$e=void 0;return}const{sessionID:i,directory:p}=t;if(!o){if($e===i){$e=void 0;const A=Ee.get(i)??0;Date.now()-A>=1500&&Y(i,p,!0)}return}$e=i;let u=!1,g;const S=()=>{u||a.signal.aborted||(g=setTimeout(()=>{if(g=void 0,u||a.signal.aborted)return;const A=Te.get(i)??0;if(Date.now()-A<Fa){S();return}Y(i,p,!0).finally(()=>{!u&&!a.signal.aborted&&S()})},Na))};S(),n.onCleanup(()=>{u=!0,g!==void 0&&clearTimeout(g)})}));const Et=n.createMemo(()=>{const t=de();return t?Q(t.sessionID)[0]()?.cooldownUntil:void 0});n.createEffect(n.on([de,Et],([t,o])=>{const i=(o??0)-Date.now();if(!t||i<=0||a.signal.aborted)return;const p=setTimeout(()=>{a.signal.aborted||(Pt(u=>u+1),Y(t.sessionID,t.directory,!0))},i);n.onCleanup(()=>clearTimeout(p))}));const Ze=(t,o=!1)=>{if(a.signal.aborted)return Promise.resolve();if(le&&!o)return le;const i=++ve;Oe(!0),o&&ye(null);const p=l().getUsage({force:o},B(t)).then(u=>{a.signal.aborted||i!==ve||(u.ok&&u.snapshot?(Ke(u.snapshot),ye(null)):ye(u.error??"Failed to load Antigravity quota."))}).catch(u=>{a.signal.aborted||i!==ve||ye(Pe(u))}).finally(()=>{le===p&&(le=null),!a.signal.aborted&&i===ve&&Oe(!1)});return le=p,p};function zt(t){const o=n.createUniqueId(),[i,p]=n.createSignal(null),[u,g]=n.createSignal(!1),[S,A]=n.createSignal(null),[N,V]=n.createSignal(null),[et,Ie]=n.createSignal(!1),[Ot,te]=n.createSignal(null),[tt,Se]=n.createSignal(Date.now()),ae=()=>t.session.id,re=()=>t.session.directory,P=()=>Q(ae())[0](),he=oa(()=>t.session.visit,a.signal,()=>{p(null),g(!1),A(null),V(null),Ie(!1),te(null)},r=>te(Pe(r)));n.createEffect(()=>{const r=ae(),s=re();n.untrack(()=>{Y(r,s,!0),Ze(s,!1)})}),n.createEffect(()=>{const r=P()?.cooldownUntil;if(!r||r<=Date.now())return;Se(Date.now());const s=setInterval(()=>{const b=Date.now();Se(b),b>=r&&clearInterval(s)},1e3);n.onCleanup(()=>clearInterval(s))}),n.createEffect(()=>{const r=we();if(!r||!r.groups.some(b=>b.buckets.some(E=>!!E.resetAt)))return;Se(Date.now());const s=setInterval(()=>{Se(Date.now())},6e4);n.onCleanup(()=>clearInterval(s))});const Ue=()=>P()?.mode??"auto",ce=()=>P()?.codeModeEnabled??!0,Rt=()=>Qe.find(r=>r.id===Ue())??Qe[1],ue=()=>P()?.mcpPassthroughMode??"manual",It=()=>Ve.find(r=>r.id===ue())??Ve[1],De=()=>P()?.availableMcpServers??[],at=()=>P()?.passthroughMcpServers?.length??0,rt=()=>P()?.agyMcpCount??0,Ne=()=>{const r=P()?.cooldownUntil;if(!r)return 0;const s=r-tt();return s>0?Math.ceil(s/1e3):0},Ut=()=>{const r=P();return r?.busy||r?.starting?"busy":Ne()>0?"cooldown":r?.lastError?"error":r?.connected?"connected":"idle"},Dt=()=>{const r=P();if(r?.busy)return"Running";if(r?.starting)return"Starting...";const s=Ne();return s>0?`Cooldown · ${s}s`:r?.lastError?"Error":r?.connected?"Connected":"Standby"},Nt=()=>{const r=Ot();if(r)return{tone:"danger",text:r};const s=Ne(),b=P();if(s>0)return{tone:"warning",text:`Circuit breaker paused requests for ${s}s after upstream API error${b?.lastError?`: ${b.lastError}`:"."}`};if(b?.lastError)return{tone:"danger",text:b.lastError}},nt=()=>{const r=P();return r?r.codeModeEnabled?r.relayedToolCount>0?`Code Mode (${r.relayedToolCount})`:"Code Mode":r.relayedToolCount>0?`Pure ACP (+${r.relayedToolCount})`:"Pure ACP":"Code Mode"},Ft=async r=>{if(i()!==null||Ue()===r)return;const s=ae(),b=re();te(null),p(r),D.add(s);const E=K(s);await he(async()=>{const J=await l().setMode({sessionID:s,mode:r},B(b));X(s,J,E,b)},()=>{D.delete(s),p(null)})},ot=async r=>{if(u()||ce()===r)return;const s=ae(),b=re();te(null),g(!0),D.add(s);const E=K(s);await he(async J=>{const pe=await l().setCodeMode({sessionID:s,codeModeEnabled:r},B(b));X(s,pe,E,b),J()&&a.toast.show({title:"ACP mode updated",description:r?"Code Mode MCP attached (single 'oc' server, switching reconnects with a plain-text handoff of conversation context)":"Pure ACP — 100% native agy acp, zero bridged MCPs (switching reconnects with a plain-text handoff of conversation context)",variant:"success"})},()=>{D.delete(s),g(!1)})},Lt=async r=>{if(S()!==null||ue()===r)return;const s=ae(),b=re();te(null),A(r),D.add(s);const E=K(s);await he(async()=>{const J=await l().setMcpPassthroughMode({sessionID:s,mode:r},B(b));X(s,J,E,b)},()=>{D.delete(s),A(null)})},jt=async(r,s)=>{if(N()!==null)return;const b=ae(),E=re();te(null),V(r),D.add(b);const J=K(b);await he(async()=>{const pe=await l().setPassthroughMcp({sessionID:b,serverName:r,enabled:s},B(E));X(b,pe,J,E)},()=>{D.delete(b),V(null)})},Ht=async()=>{if(et())return;const r=ae(),s=re();te(null),Ie(!0),await he(async b=>{const E=await l().reloadModels({},B(s));Y(r,s,!0),b()&&a.toast.show({title:"Antigravity models refreshed",description:`${E.modelCount} models available`,variant:"success"})},()=>Ie(!1))},it=`${o}-context`,st=`${o}-mode`,lt=`${o}-mode-hint`,dt=`${o}-bridge`,Fe=`${o}-bridge-hint`,Le=`${o}-mcp`,je=`${o}-mcp-hint`,ct=`${o}-quota`,Bt=()=>we()?.planTier??P()?.planTier??null,Wt=()=>{const r=P()?.contextUsage;return r&&r.used>0?r:null},Gt=r=>{if(r.source==="gen_metadata"&&(r.cachedReadTokens!==void 0||r.inputTokens!==void 0)){const s=[];if(r.cachedReadTokens!==void 0&&s.push(`Cached ${ie(r.cachedReadTokens)}`),r.inputTokens!==void 0&&s.push(`Uncached ${ie(r.inputTokens)}`),r.outputTokens!==void 0&&r.outputTokens>0&&s.push(`Out ${ie(r.outputTokens)}`),s.length>0)return s.join(" · ")}return"Live occupancy reported by agy during this turn."};return(()=>{var r=wa(),s=r.firstChild,b=s.firstChild,E=b.firstChild,J=E.nextSibling,pe=b.nextSibling,ut=pe.firstChild,ke=s.nextSibling,pt=ke.firstChild,Qt=pt.firstChild,He=pt.nextSibling,gt=He.nextSibling,bt=ke.nextSibling,ft=bt.firstChild,mt=ft.firstChild,Vt=mt.nextSibling,Be=ft.nextSibling,ne=Be.firstChild,Jt=ne.firstChild,ge=ne.nextSibling,Kt=ge.firstChild,yt=Be.nextSibling,We=bt.nextSibling,vt=We.firstChild,Ge=vt.firstChild,Xt=Ge.firstChild,Me=Ge.nextSibling,Yt=Me.firstChild,Ae=vt.nextSibling,Zt=We.nextSibling;return e.insert(J,Dt),e.insert(pe,e.createComponent(n.Show,{get when(){return P()?.sandboxEnabled},get children(){return ya()}}),ut),e.insert(ut,nt),e.insert(r,e.createComponent(n.Show,{get when(){return Nt()},children:d=>(()=>{var y=Ca(),k=y.firstChild,C=k.nextSibling;return e.insert(k,e.createComponent(a.ui.Icon,{get name(){return d().tone==="warning"?"warning":"circle-exclamation"},size:"small"})),e.insert(C,()=>d().text),e.effect($=>{var f=d().tone,v=d().text;return f!==$.e&&e.setAttribute(y,"data-tone",$.e=f),v!==$.t&&e.setAttribute(y,"title",$.t=v),$},{e:void 0,t:void 0}),y})()}),ke),e.insert(r,e.createComponent(n.Show,{get when(){return Wt()},children:d=>{const y=()=>na(d()),k=()=>_e(d()),C=()=>Ct(d()),$=()=>{const f=k();return f===null?"0%":`${Math.max(0,Math.min(100,f))}%`};return(()=>{var f=ka(),v=f.firstChild,c=v.firstChild,W=c.firstChild,_=c.nextSibling,F=v.nextSibling,I=F.firstChild;return e.setAttribute(W,"id",it),e.insert(c,e.createComponent(n.Show,{get when(){return P()?.busy},get children(){return $a()}}),null),e.insert(_,y),e.setAttribute(F,"aria-labelledby",it),e.insert(F,e.createComponent(n.Show,{get when(){return k()!==null},get children(){var M=Sa(),L=M.firstChild;return e.effect(z=>{var j=Math.round(k()??0),w=C(),h=$();return j!==z.e&&e.setAttribute(M,"aria-valuenow",z.e=j),w!==z.t&&e.setAttribute(L,"data-tone",z.t=w),h!==z.a&&e.setStyleProperty(L,"width",z.a=h),z},{e:void 0,t:void 0,a:void 0}),M}}),I),e.insert(I,()=>Gt(d())),e.effect(()=>e.setAttribute(_,"data-tone",C())),f})()}}),ke),e.setAttribute(Qt,"id",st),e.setAttribute(He,"aria-labelledby",st),e.insert(He,e.createComponent(n.For,{each:Qe,children:d=>{const y=()=>Ue()===d.id,k=()=>i()===d.id;return(()=>{var C=Aa(),$=C.firstChild;return C.$$click=()=>{Ft(d.id)},e.setAttribute(C,"aria-describedby",lt),e.insert($,()=>d.label),e.insert(C,e.createComponent(n.Show,{get when(){return!k()},get fallback(){return e.createComponent(a.ui.Loader,{size:"small"})},get children(){return e.createComponent(n.Show,{get when(){return y()},get children(){var f=Ma();return e.insert(f,e.createComponent(a.ui.Icon,{name:"check-small",size:"small"})),f}})}}),null),e.effect(f=>{var v=d.id,c=y(),W=i()!==null;return v!==f.e&&e.setAttribute(C,"data-mode",f.e=v),c!==f.t&&e.setAttribute(C,"aria-pressed",f.t=c),W!==f.a&&(C.disabled=f.a=W),f},{e:void 0,t:void 0,a:void 0}),C})()}})),e.setAttribute(gt,"id",lt),e.insert(gt,()=>Rt().detail),e.setAttribute(mt,"id",dt),e.insert(Vt,nt),e.setAttribute(Be,"aria-labelledby",dt),ne.$$click=()=>{ot(!1)},e.setAttribute(ne,"aria-describedby",Fe),e.insert(ne,e.createComponent(n.Show,{get when(){return e.memo(()=>!!u())()&&ce()},get children(){return e.createComponent(a.ui.Loader,{size:"small"})}}),Jt),ge.$$click=()=>{ot(!0)},e.setAttribute(ge,"aria-describedby",Fe),e.insert(ge,e.createComponent(n.Show,{get when(){return e.memo(()=>!!u())()&&!ce()},get children(){return e.createComponent(a.ui.Loader,{size:"small"})}}),Kt),e.setAttribute(yt,"id",Fe),e.insert(yt,()=>ce()?"Code Mode default: attaches only the single 'oc' Code Mode MCP server (zero prompt injection; switching reconnects with a plain-text handoff of conversation context).":"Pure ACP opt-out: mcpServers [], zero bridged MCPs, 100% native agy acp (switching reconnects with a plain-text handoff of conversation context)."),e.insert(r,e.createComponent(n.Show,{get when(){return De().length>0||ue()!=="manual"},get children(){var d=ha(),y=d.firstChild,k=y.firstChild,C=k.nextSibling,$=y.nextSibling,f=$.nextSibling;return e.setAttribute(k,"id",Le),e.insert(C,(()=>{var v=e.memo(()=>ue()==="off");return()=>v()?"Off":e.memo(()=>at()>0)()?`${at()} active`:"None"})(),null),e.insert(C,(()=>{var v=e.memo(()=>rt()>0);return()=>v()?` · ${rt()} in agy`:""})(),null),e.setAttribute($,"aria-labelledby",Le),e.insert($,e.createComponent(n.For,{each:Ve,children:v=>{const c=()=>ue()===v.id,W=()=>S()===v.id;return(()=>{var _=Pa(),F=_.firstChild;return _.$$click=()=>{Lt(v.id)},e.setAttribute(_,"aria-describedby",je),e.insert(_,e.createComponent(n.Show,{get when(){return W()},get children(){return e.createComponent(a.ui.Loader,{size:"small"})}}),F),e.insert(F,()=>v.label),e.effect(I=>{var M=c(),L=S()!==null||N()!==null;return M!==I.e&&e.setAttribute(_,"aria-pressed",I.e=M),L!==I.t&&(_.disabled=I.t=L),I},{e:void 0,t:void 0}),_})()}})),e.insert(d,e.createComponent(n.Show,{get when(){return De().length>0},get children(){var v=va();return e.setAttribute(v,"aria-labelledby",Le),e.insert(v,e.createComponent(n.For,{get each(){return De()},children:c=>{const W=()=>N()===c.name,_=()=>c.duplicateOf?c.duplicateOf.disabledInAgy?`Explicitly disabled in agy as "${c.duplicateOf.agyName}" (matched by ${c.duplicateOf.matchBy}, ${c.duplicateOf.source}); skipped in dedup mode`:`Already active in agy as "${c.duplicateOf.agyName}" (matched by ${c.duplicateOf.matchBy}, ${c.duplicateOf.source})`:void 0,F=()=>c.authRequired?"Upstream returned 401: OpenCode OAuth tokens cannot be forwarded directly to agy. Use Code Mode or sign in via agy.":void 0,I=()=>{const M=[F(),_()].filter(Boolean);return M.length>0?M.join(" · "):void 0};return(()=>{var M=Ea(),L=M.firstChild,z=L.nextSibling,j=z.firstChild;return M.$$click=()=>{jt(c.name,!c.enabled)},e.setAttribute(M,"aria-describedby",je),e.insert(L,()=>c.name),e.insert(z,e.createComponent(n.Show,{get when(){return c.authRequired},get children(){var w=_a();return e.effect(()=>e.setAttribute(w,"title",F())),w}}),j),e.insert(z,e.createComponent(n.Show,{get when(){return c.duplicateOf},get children(){var w=qa();return e.insert(w,()=>c.duplicateOf?.disabledInAgy?"disabled in agy":"in agy"),e.effect(h=>{var H=c.duplicateOf?.disabledInAgy?"skipped":"agy",Z=_();return H!==h.e&&e.setAttribute(w,"data-tone",h.e=H),Z!==h.t&&e.setAttribute(w,"title",h.t=Z),h},{e:void 0,t:void 0}),w}}),j),e.insert(z,e.createComponent(n.Show,{get when(){return c.skippedByDedup},get children(){var w=Ta();return e.effect(()=>e.setAttribute(w,"title",_())),w}}),j),e.insert(j,e.createComponent(n.Show,{get when(){return!W()},get fallback(){return e.createComponent(a.ui.Loader,{size:"small"})},get children(){return e.memo(()=>!!c.disabled)()?"disabled":e.memo(()=>!!c.skippedByDedup)()?c.type:e.memo(()=>!!c.enabled)()?`${c.type} · ON`:c.type}})),e.effect(w=>{var h=c.enabled,H=I(),Z=c.disabled||ue()!=="manual"||N()!==null||S()!==null;return h!==w.e&&e.setAttribute(M,"aria-pressed",w.e=h),H!==w.t&&e.setAttribute(M,"title",w.t=H),Z!==w.a&&(M.disabled=w.a=Z),w},{e:void 0,t:void 0,a:void 0}),M})()}})),v}}),f),e.setAttribute(f,"id",je),e.insert(f,()=>It().detail),d}}),We),e.setAttribute(Xt,"id",ct),e.insert(Ge,e.createComponent(n.Show,{get when(){return Bt()},children:d=>(()=>{var y=za();return e.insert(y,d),y})()}),null),Me.$$click=()=>{Ze(re(),!0)},e.insert(Me,e.createComponent(n.Show,{get when(){return ze()},get fallback(){return e.createComponent(a.ui.Icon,{name:"refresh",size:"small"})},get children(){return e.createComponent(a.ui.Loader,{size:"small"})}}),Yt),e.setAttribute(Ae,"aria-labelledby",ct),e.insert(Ae,e.createComponent(n.Show,{get when(){return e.memo(()=>!!(ze()&&!we()))()&&!Xe()},get children(){var d=xa(),y=d.firstChild;return e.insert(d,e.createComponent(a.ui.Loader,{size:"small"}),y),d}}),null),e.insert(Ae,e.createComponent(n.Show,{get when(){return Xe()},children:d=>(()=>{var y=Oa(),k=y.firstChild,C=k.nextSibling;return e.insert(k,e.createComponent(a.ui.Icon,{name:"circle-exclamation",size:"small"})),e.insert(C,d),e.effect(()=>e.setAttribute(y,"title",d())),y})()}),null),e.insert(Ae,e.createComponent(n.Show,{get when(){return we()},children:d=>e.createComponent(n.Show,{get when(){return d().groups.length>0},get fallback(){return Ra()},get children(){return e.createComponent(n.For,{get each(){return d().groups},children:y=>(()=>{var k=Ia(),C=k.firstChild;return e.insert(C,()=>y.name),e.insert(k,e.createComponent(n.For,{get each(){return y.buckets},children:$=>{const f=()=>ia($.window),v=()=>sa($.remainingPercent),c=()=>Ha($.remainingPercent),W=()=>la($.resetAt,tt(),{prefix:"resets "}),_=()=>`${Math.max(0,Math.min(100,$.remainingPercent))}%`;return(()=>{var F=Ua(),I=F.firstChild,M=I.firstChild,L=M.nextSibling,z=L.firstChild,j=I.nextSibling,w=j.firstChild;return e.insert(M,f),e.insert(z,v),e.insert(L,e.createComponent(n.Show,{get when(){return W()},children:h=>(()=>{var H=Da();return e.insert(H,()=>`· ${h()}`),H})()}),null),e.effect(h=>{var H=c(),Z=`${y.name} ${f()} remaining`,ht=Math.round($.remainingPercent),xt=c(),wt=_();return H!==h.e&&e.setAttribute(z,"data-tone",h.e=H),Z!==h.t&&e.setAttribute(j,"aria-label",h.t=Z),ht!==h.a&&e.setAttribute(j,"aria-valuenow",h.a=ht),xt!==h.o&&e.setAttribute(w,"data-tone",h.o=xt),wt!==h.i&&e.setStyleProperty(w,"width",h.i=wt),h},{e:void 0,t:void 0,a:void 0,o:void 0,i:void 0}),F})()}}),null),k})()})}})}),null),e.insert(Zt,e.createComponent(a.ui.Button,{size:"small",variant:"neutral",icon:"refresh",get busy(){return et()},class:"agy-action-btn",onClick:()=>{Ht()},get children(){return`Models (${P()?.modelCount??9})`}})),e.effect(d=>{var y=Ut(),k=!ce(),C=u(),$=ce(),f=u(),v=ze();return y!==d.e&&e.setAttribute(E,"data-state",d.e=y),k!==d.t&&e.setAttribute(ne,"aria-pressed",d.t=k),C!==d.a&&(ne.disabled=d.a=C),$!==d.o&&e.setAttribute(ge,"aria-pressed",d.o=$),f!==d.i&&(ge.disabled=d.i=f),v!==d.n&&(Me.disabled=d.n=v),d},{e:void 0,t:void 0,a:void 0,o:void 0,i:void 0,n:void 0}),r})()}return a.add(xe.ComposerPill,{id:"controls",order:-10,show(t){if(t.screen.composer.model()?.providerID!==St)return;const i=Q(t.session.id)[0](),p=i?.mode??"auto";i?.cooldownUntil&&be();const u=!!(i?.cooldownUntil&&i.cooldownUntil>Date.now()),g=ra(i?.contextUsage),S=Ct(i?.contextUsage),A=S==="critical"?"danger":S==="low"?"warning":"success";let N=`ACP · ${oe[p]}`,V;return i?.busy?(N=g?`ACP · ${oe[p]} · Running · ${g}`:`ACP · ${oe[p]} · Running`,V=A):i?.starting?N=`ACP · ${oe[p]} · Starting...`:u?(N="ACP · Cooldown",V="warning"):i?.lastError?(N=`ACP · ${oe[p]} · Error`,V="danger"):i?.connected&&(N=g?`ACP · ${oe[p]} · ${g}`:`ACP · ${oe[p]} · Connected`,V=A),{icon:"brain",label:N,title:"Antigravity ACP",tone:V}},menu:t=>zt(t)}),a.add(xe.Command,()=>({id:"reset",title:"Antigravity ACP: Reset Session",section:"session",slash:{name:"agy-reset"},run:async()=>{const t=Re();if(!t)return;const o=K(t.sessionID);D.add(t.sessionID);try{const i=await l().resetSession({sessionID:t.sessionID},B(t.directory));X(t.sessionID,i,o,t.directory),a.toast.show({title:"Antigravity ACP session reset",variant:"success"})}catch(i){a.toast.show({title:"Antigravity ACP session reset failed",description:Pe(i),variant:"error"})}finally{D.delete(t.sessionID)}}})),a.add(xe.Command,()=>({id:"reload",title:"Antigravity ACP: Reload Models",section:"model",slash:{name:"agy-reload"},run:async()=>{const t=Re();try{const o=await l().reloadModels({},B(t?.directory));t&&Y(t.sessionID,t.directory,!0),a.toast.show({title:"Antigravity models refreshed",description:`${o.modelCount} models available`,variant:"success"})}catch(o){a.toast.show({title:"Antigravity model reload failed",description:Pe(o),variant:"error"})}}})),()=>{try{Ce?.()}catch{}Ce=void 0,m.clear(),x.clear(),q.clear(),G.clear(),O.clear(),R.clear(),qe.clear(),fe.clear(),me.clear(),D.clear(),Te.clear(),Ee.clear();for(const t of T.values())clearTimeout(t);T.clear(),U.clear(),le=null,ve+=1,Ke(null),ye(null),Oe(!1)}}});e.delegateEvents(["click"]);exports.default=Wa;
