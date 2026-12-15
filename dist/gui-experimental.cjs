"use strict";Object.defineProperties(exports,{__esModule:{value:!0},[Symbol.toStringTag]:{value:"Module"}});const e=require("solid-js/web"),r=require("solid-js"),we=require("@opencode/plugin/gui"),Xt=require("@opencode/plugin/rpc"),Yt=75,Zt=90;function ie(a){if(!Number.isFinite(a)||a<=0)return"0";const l=Math.round(a);if(l<1e3)return String(l);if(l<1e6){if(l<1e5){const q=Math.round(l/1e3*10)/10;return Number.isInteger(q)?`${q}k`:`${q.toFixed(1)}k`}const x=Math.round(l/1e3);return x>=1e3?"1M":`${x}k`}const v=Math.round(l/1e6*10)/10;return Number.isInteger(v)?`${v}M`:`${v.toFixed(1)}M`}function qe(a){if(!a||!Number.isFinite(a.used)||a.used<=0||typeof a.size!="number"||!Number.isFinite(a.size)||a.size<=0)return null;const l=a.used/a.size*100;return Math.min(999,Math.max(0,Math.round(l*10)/10))}function ht(a){const l=qe(a);return l===null?"ok":l>=Zt?"critical":l>=Yt?"low":"ok"}function ea(a){if(!a||!Number.isFinite(a.used)||a.used<=0)return null;const l=ie(a.used),v=qe(a);if(v!==null&&a.size&&a.size>0){const x=Math.round(v);return`${l}/${ie(a.size)} (${x}%)`}return`${l} ctx`}function ta(a){if(!a||!Number.isFinite(a.used)||a.used<=0)return null;const l=ie(a.used),v=qe(a);if(v!==null&&a.size&&a.size>0){const x=Number.isInteger(v)?`${v}%`:`${v.toFixed(1)}%`;return`${l} / ${ie(a.size)} · ${x}`}return`${l} tokens`}function aa(a,l,v,x){r.createEffect(r.on(a,v));let q=!0;return r.onCleanup(()=>{q=!1}),async(W,O)=>{const R=a(),T=()=>q&&!l.aborted&&a()===R;try{await W(T)}catch(D){T()&&x(D)}finally{T()&&O()}}}function na(a,{compact:l=!1}={}){const v=a.trim(),x=v.toLowerCase();return x==="5h"?"5h":x==="weekly"||x==="7d"||x==="1w"||l&&x==="week"?l?"wk":"Weekly":x==="daily"||x==="1d"||x==="24h"||l&&x==="day"?l?"day":"Daily":v||"Limit"}function ra(a){const l=Math.min(100,Math.max(0,Number.isFinite(a)?a:0)),v=Math.round(l*10)/10;return Number.isInteger(v)?`${v}%`:`${v.toFixed(1)}%`}function oa(a){return a.disabled?"Disabled":a.remainingPercent!==null?ra(a.remainingPercent):a.remainingAmount!==void 0?`${a.remainingAmount} remaining`:"Unavailable"}function ia(a,l=Date.now(),{prefix:v="",compact:x=!1}={}){if(!a)return null;const q=Date.parse(a);if(!Number.isFinite(q)||q<=0)return null;const W=q-l;if(W<=0)return`${v}soon`;const O=x?v:`${v}in `,R=Math.floor(W/6e4);if(R<1)return`${O}<1m`;const T=Math.floor(R/1440),D=Math.floor(R%1440/60),fe=R%60;return T>0?D>0?`${O}${T}d ${D}h`:`${O}${T}d`:D>0?fe>0?`${O}${D}h ${fe}m`:`${O}${D}h`:`${O}${fe}m`}const xt={type:"object",properties:{sessionID:{type:"string"}},required:["sessionID"],additionalProperties:!1},$t=["turbo","auto","accept-edits","default","plan"],St=["off","manual","dedup","all"],sa={type:"object",properties:{agyName:{type:"string"},matchBy:{type:"string",enum:["name","url","command"]},source:{type:"string",enum:["global","workspace","plugin"]},disabledInAgy:{type:"boolean"}},required:["agyName","matchBy","source"],additionalProperties:!1},la={type:"object",properties:{name:{type:"string"},type:{type:"string",enum:["local","remote"]},disabled:{type:"boolean"},enabled:{type:"boolean"},duplicateOf:sa,skippedByDedup:{type:"boolean"},authRequired:{type:"boolean"}},required:["name","type","disabled","enabled"],additionalProperties:!1},se={anyOf:[{type:"string"},{type:"null"}]},be={anyOf:[{type:"number"},{type:"null"}]},da={type:"object",properties:{id:{type:"string"},name:{type:"string"},window:{type:"string"},windowSeconds:be,remainingFraction:be,remainingPercent:be,usedPercent:be,remainingAmount:{type:"number"},disabled:{type:"boolean"},resetAt:se},required:["id","name","window","windowSeconds","remainingFraction","remainingPercent","usedPercent","resetAt"],additionalProperties:!1},ca={type:"object",properties:{name:{type:"string"},description:se,buckets:{type:"array",items:da}},required:["name","description","buckets"],additionalProperties:!1},ua={type:"object",properties:{fetchedAt:{type:"number"},planTier:se,groups:{type:"array",items:ca}},required:["fetchedAt","planTier","groups"],additionalProperties:!1},pa={type:"object",properties:{ok:{type:"boolean"},snapshot:{anyOf:[ua,{type:"null"}]},error:se,cached:{type:"boolean"}},required:["ok","snapshot","error","cached"],additionalProperties:!1},ga={type:"object",properties:{used:{type:"number"},size:be,generationIndex:{type:"number"},inputTokens:{type:"number"},cachedReadTokens:{type:"number"},outputTokens:{type:"number"},source:{type:"string",enum:["usage_update","gen_metadata"]},updatedAt:{type:"number"}},required:["used","size","source","updatedAt"],additionalProperties:!1},ee={type:"object",properties:{sessionID:{type:"string"},mode:{type:"string",enum:$t},codeModeEnabled:{type:"boolean"},starting:{type:"boolean"},acpSessionId:se,connected:{type:"boolean"},busy:{type:"boolean"},modelCount:{type:"number"},relayedToolCount:{type:"number"},lastError:se,cooldownUntil:be,sandboxEnabled:{type:"boolean"},extraDirs:{type:"array",items:{type:"string"}},mcpPassthroughMode:{type:"string",enum:St},agyMcpCount:{type:"number"},passthroughMcpServers:{type:"array",items:{type:"string"}},availableMcpServers:{type:"array",items:la},planTier:se,contextUsage:{anyOf:[ga,{type:"null"}]}},required:["sessionID","mode","codeModeEnabled","starting","acpSessionId","connected","busy","modelCount","relayedToolCount","lastError","cooldownUntil","sandboxEnabled","extraDirs","mcpPassthroughMode","agyMcpCount","passthroughMcpServers","availableMcpServers","planTier","contextUsage"],additionalProperties:!1},ba=Xt.Rpc.define({id:"antigravity-acp",methods:{getState:{input:xt,output:ee},setMode:{input:{type:"object",properties:{sessionID:{type:"string"},mode:{type:"string",enum:$t}},required:["sessionID","mode"],additionalProperties:!1},output:ee},setCodeMode:{input:{type:"object",properties:{sessionID:{type:"string"},codeModeEnabled:{type:"boolean"}},required:["sessionID","codeModeEnabled"],additionalProperties:!1},output:ee},setPassthroughMcp:{input:{type:"object",properties:{sessionID:{type:"string"},serverName:{type:"string"},enabled:{type:"boolean"}},required:["sessionID","serverName","enabled"],additionalProperties:!1},output:ee},setMcpPassthroughMode:{input:{type:"object",properties:{sessionID:{type:"string"},mode:{type:"string",enum:St}},required:["sessionID","mode"],additionalProperties:!1},output:ee},resetSession:{input:xt,output:ee},warmSession:{input:{type:"object",properties:{sessionID:{type:"string"}},additionalProperties:!1},output:ee},reloadModels:{input:{type:"object",properties:{},additionalProperties:!1},output:{type:"object",properties:{modelCount:{type:"number"}},required:["modelCount"],additionalProperties:!1}},getUsage:{input:{type:"object",properties:{force:{type:"boolean"}},additionalProperties:!1},output:pa}},events:{stateChanged:{schema:ee}}});var fa=e.template("<span class=agy-chip>Sandbox"),ma=e.template("<div role=group class=agy-mcp-list>"),ya=e.template("<div class=agy-sec><div class=agy-sec-head><span class=agy-sec-title>Direct MCP passthrough</span><span class=agy-sec-badge></span></div><div role=group class=agy-mcp-mode-seg></div><p class=agy-hint>"),va=e.template("<div class=agy-quota-loading><span>Checking Antigravity quota..."),ha=e.template('<div class=agy-pop><div class=agy-status><div class=agy-status-main><span class=agy-dot aria-hidden=true></span><span class=agy-status-text></span></div><div class=agy-meta-chips><span class=agy-chip></span></div></div><div class=agy-sec><div class=agy-sec-head><span class=agy-sec-title>Approval mode</span></div><div role=group class=agy-mode-grid></div><p class=agy-hint></p></div><div class=agy-sec><div class=agy-sec-head><span class=agy-sec-title>ACP mode</span><span class=agy-sec-badge></span></div><div role=group class=agy-bridge-seg><button type=button class=agy-bridge-btn><span>Pure ACP</span></button><button type=button class=agy-bridge-btn><span>+ Code Mode</span></button></div><p class=agy-hint></p></div><div class=agy-sec><div class=agy-sec-head><div class=agy-quota-head-left><span class=agy-sec-title>Quota</span></div><button type=button class=agy-quota-refresh aria-label="Refresh Antigravity quota"><span>Refresh</span></button></div><div role=region class=agy-quota-card></div></div><div class=agy-actions>'),xa=e.template("<div role=alert class=agy-alert><span class=agy-alert-icon aria-hidden=true></span><span class=agy-alert-body>"),wa=e.template("<span class=agy-chip>Live"),Ca=e.template('<div role=progressbar aria-label="Antigravity context window usage"aria-valuemin=0 aria-valuemax=100 class=agy-quota-track><div class=agy-quota-fill>'),$a=e.template("<div class=agy-sec><div class=agy-sec-head><div class=agy-quota-head-left><span class=agy-sec-title>Context window</span></div><span class=agy-quota-pct></span></div><div role=region class=agy-quota-card><p class=agy-hint>"),Sa=e.template("<span class=agy-check-icon aria-hidden=true>"),ka=e.template("<button type=button class=agy-seg-btn><span>"),Aa=e.template("<button type=button class=agy-mcp-mode-btn><span>"),Ma=e.template("<span class=agy-mcp-badge data-tone=auth>auth required"),_a=e.template("<span class=agy-mcp-badge>"),Pa=e.template("<span class=agy-mcp-badge data-tone=skipped>skipped"),qa=e.template("<button type=button class=agy-mcp-btn><span class=agy-mcp-name></span><span class=agy-mcp-tags><span class=agy-mcp-tag>"),Ta=e.template("<span class=agy-chip>"),Ea=e.template("<div role=alert class=agy-alert data-tone=danger><span class=agy-alert-icon aria-hidden=true></span><span class=agy-alert-body>"),za=e.template("<p class=agy-hint>No quota buckets returned."),Oa=e.template("<p class=agy-hint>"),Ra=e.template("<div class=agy-quota-group><div class=agy-quota-group-name>"),Ia=e.template("<div class=agy-quota-row><div class=agy-quota-row-meta><span class=agy-quota-win></span><span class=agy-quota-vals><span class=agy-quota-pct>"),Ua=e.template("<span class=agy-quota-reset>"),Da=e.template("<div role=progressbar aria-valuemin=0 aria-valuemax=100 class=agy-quota-track><div class=agy-quota-fill>");const wt="antigravity-acp",Ct=1e4,Na=2500,Fa=3e3,La=20,ja=10,oe={turbo:"Turbo",auto:"Auto","accept-edits":"Accept edits",default:"Ask",plan:"Plan"},Ve=[{id:"turbo",label:"Turbo",detail:"Runs with --dangerously-skip-permissions and bypasses Auto's terminal sandbox."},{id:"auto",label:"Auto",detail:"Approves edits and shell commands automatically."},{id:"accept-edits",label:"Accept edits",detail:"Approves file edits; prompts before shell commands."},{id:"default",label:"Ask",detail:"Prompts before file edits and shell commands."},{id:"plan",label:"Plan",detail:"Creates a plan before executing changes."}],Je=[{id:"off",label:"Off",detail:"Direct MCP passthrough is off (zero OpenCode MCP servers attached to agy acp)."},{id:"manual",label:"Manual",detail:"Selected servers attach directly to agy acp (lazy-loaded by default on agy >= 1.5.26; shares ~20k-token eager budget on older agy or when opted into eagerMcpServers)."},{id:"dedup",label:"Dedup",detail:"Auto-attaches enabled OpenCode MCPs except those already active or explicitly disabled in agy (keeps Code Mode access for agy-disabled servers, skips active duplicates in the oc relay)."},{id:"all",label:"All",detail:"Auto-attaches all enabled OpenCode MCP servers regardless of agy duplicates (lazy-loaded by default on agy >= 1.5.26; shares ~20k-token eager budget on older agy)."}];function Pe(a){if(a instanceof Error)return a.message;if(typeof a=="string")return a;try{const l=JSON.stringify(a);return l===void 0?String(a):l}catch{return String(a)}}function Ba(a){return a<=ja?"critical":a<=La?"low":"ok"}const Ha=`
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
`,Wa=we.Plugin.define({setup(a){a.add(we.Style,Ha);const l=()=>a.client.rpc(ba),v=new Map,x=new Set,q=new Set,W=new Map,O=new Set,R=new Map,T=new Map,D=new Map,[fe,kt]=r.createSignal(0),Te=new Map,me=new Map,ye=new Map,N=new Set,Ee=new Map,ze=new Map,[Ce,Ke]=r.createSignal(null),[Oe,Re]=r.createSignal(!1),[Xe,J]=r.createSignal(null);let le=null,ve=0;const K=t=>{const o=(Te.get(t)??0)+1;return Te.set(t,o),o},G=t=>{let o=v.get(t);return o||(o=r.createSignal(void 0),v.set(t,o)),o},B=t=>({...t?{location:{directory:t}}:{},signal:a.signal}),X=(t,o,i,g)=>{if(a.signal.aborted||i<(me.get(t)??0))return;me.set(t,i),ze.set(t,Date.now());const[u,f]=G(t),$=r.untrack(u);if(x.add(t),W.delete(t),o.connected?(D.delete(t),R.delete(t)):$?.starting&&!o.starting&&R.set(t,Date.now()),f(o),o.starting)Ye(t,g);else{const M=T.get(t);M!==void 0&&clearTimeout(M),T.delete(t)}},At=t=>{if(a.signal.aborted||!t?.sessionID)return;const o=t.sessionID;if(Ee.set(o,Date.now()),N.has(o)){const[u,f]=G(o),$=r.untrack(u);if($){f({...$,starting:t.starting,connected:t.connected,busy:t.busy,lastError:t.lastError,cooldownUntil:t.cooldownUntil,contextUsage:t.contextUsage});return}}const i=r.untrack(de),g=i?.sessionID===o?i.directory:void 0;X(o,t,K(o),g)};let $e;try{const t=l();typeof t?.events?.on=="function"&&($e=t.events.on("stateChanged",o=>{const i=o?.data;i&&typeof i.sessionID=="string"&&At(i)},{signal:a.signal}))}catch{$e=void 0}const Y=(t,o,i=!1)=>{if(!t||a.signal.aborted)return Promise.resolve();if(!i){if(x.has(t)||q.has(t))return Promise.resolve();const f=W.get(t);if(f!==void 0&&Date.now()-f<Ct)return Promise.resolve()}const g=K(t);q.add(t);const u=(async()=>{try{const f=await l().getState({sessionID:t},B(o));X(t,f,g,o)}catch{!a.signal.aborted&&g>=(me.get(t)??0)&&W.set(t,Date.now())}finally{q.delete(t)}})();return ye.set(t,u),u.finally(()=>{ye.get(t)===u&&ye.delete(t)}),u},Mt=async(t,o)=>{if(!t||a.signal.aborted||O.has(t))return;const i=r.untrack(G(t)[0]),g=Date.now();if(i?.connected||i?.starting||(i?.cooldownUntil??0)>g)return;const u=R.get(t);if(u!==void 0&&g-u<Ct)return;O.add(t);const f=K(t),$=()=>!a.signal.aborted&&f>=(me.get(t)??0);try{const M=await l().warmSession({sessionID:t},B(o));if(!$())return;!M.starting&&!M.connected&&R.set(t,Date.now()),X(t,M,f,o)}catch{$()&&R.set(t,Date.now())}finally{O.delete(t)}},Ye=(t,o)=>{if(!t||a.signal.aborted||T.has(t))return;const i=D.get(t)??0;D.set(t,i+1);const g=Math.min(1500*Math.pow(2,i),12e3);T.set(t,setTimeout(()=>{if(T.delete(t),a.signal.aborted||!r.untrack(()=>G(t)[0]())?.starting)return;const f=()=>Y(t,o,!0),$=ye.get(t);($?$.then(f,f):f()).finally(()=>{if(a.signal.aborted)return;r.untrack(()=>G(t)[0]())?.starting&&r.untrack(()=>Ye(t,o))})},g))},Ie=()=>{const t=a.sessions.current();if(t)return{sessionID:t.id,directory:t.directory??t.location?.directory}},de=r.createMemo(()=>a.screen.current()?.composer.model()?.providerID===wt?Ie():void 0,void 0,{equals:(t,o)=>t?.sessionID===o?.sessionID&&t?.directory===o?.directory});r.createEffect(r.on(de,t=>{if(!t)return;const{sessionID:o,directory:i}=t;Y(o,i),Mt(o,i)}));const _t=r.createMemo(()=>{const t=de();if(!t)return!1;const o=G(t.sessionID)[0](),i=a.screen.current()?.composer?.delivery?.();return!!o?.busy||i==="steer"||i==="queue"});let Se;r.createEffect(r.on([de,_t],([t,o])=>{if(!t||a.signal.aborted){Se=void 0;return}const{sessionID:i,directory:g}=t;if(!o){if(Se===i){Se=void 0;const M=ze.get(i)??0;Date.now()-M>=1500&&Y(i,g,!0)}return}Se=i;let u=!1,f;const $=()=>{u||a.signal.aborted||(f=setTimeout(()=>{if(f=void 0,u||a.signal.aborted)return;const M=Ee.get(i)??0;if(Date.now()-M<Fa){$();return}Y(i,g,!0).finally(()=>{!u&&!a.signal.aborted&&$()})},Na))};$(),r.onCleanup(()=>{u=!0,f!==void 0&&clearTimeout(f)})}));const Pt=r.createMemo(()=>{const t=de();return t?G(t.sessionID)[0]()?.cooldownUntil:void 0});r.createEffect(r.on([de,Pt],([t,o])=>{const i=(o??0)-Date.now();if(!t||i<=0||a.signal.aborted)return;const g=setTimeout(()=>{a.signal.aborted||(kt(u=>u+1),Y(t.sessionID,t.directory,!0))},i);r.onCleanup(()=>clearTimeout(g))}));const Ze=(t,o=!1)=>{if(a.signal.aborted)return Promise.resolve();if(le&&!o)return le;const i=++ve;Re(!0),o&&J(null);const g=l().getUsage({force:o},B(t)).then(u=>{a.signal.aborted||i!==ve||(u.ok&&u.snapshot?(Ke(u.snapshot),J(null)):J(u.error??"Failed to load Antigravity quota."))}).catch(u=>{a.signal.aborted||i!==ve||J(Pe(u))}).finally(()=>{le===g&&(le=null),!a.signal.aborted&&i===ve&&Re(!1)});return le=g,g};function qt(t){const o=r.createUniqueId(),[i,g]=r.createSignal(null),[u,f]=r.createSignal(!1),[$,M]=r.createSignal(null),[F,Q]=r.createSignal(null),[et,Ue]=r.createSignal(!1),[Tt,te]=r.createSignal(null),[tt,ke]=r.createSignal(Date.now()),ae=()=>t.session.id,ne=()=>t.session.directory,P=()=>G(ae())[0](),he=aa(()=>t.session.visit,a.signal,()=>{g(null),f(!1),M(null),Q(null),Ue(!1),te(null)},n=>te(Pe(n)));r.createEffect(()=>{const n=ae(),s=ne();r.untrack(()=>{Y(n,s,!0),Ze(s,!1)})}),r.createEffect(()=>{const n=P()?.cooldownUntil;if(!n||n<=Date.now())return;ke(Date.now());const s=setInterval(()=>{const m=Date.now();ke(m),m>=n&&clearInterval(s)},1e3);r.onCleanup(()=>clearInterval(s))}),r.createEffect(()=>{const n=Ce();if(!n||!n.groups.some(m=>m.buckets.some(E=>!!E.resetAt)))return;ke(Date.now());const s=setInterval(()=>{ke(Date.now())},6e4);r.onCleanup(()=>clearInterval(s))});const De=()=>P()?.mode??"auto",ce=()=>P()?.codeModeEnabled??!0,Et=()=>Ve.find(n=>n.id===De())??Ve[1],ue=()=>P()?.mcpPassthroughMode??"manual",zt=()=>Je.find(n=>n.id===ue())??Je[1],Ne=()=>P()?.availableMcpServers??[],at=()=>P()?.passthroughMcpServers?.length??0,nt=()=>P()?.agyMcpCount??0,Fe=()=>{const n=P()?.cooldownUntil;if(!n)return 0;const s=n-tt();return s>0?Math.ceil(s/1e3):0},Ot=()=>{const n=P();return n?.busy||n?.starting?"busy":Fe()>0?"cooldown":n?.lastError?"error":n?.connected?"connected":"idle"},Rt=()=>{const n=P();if(n?.busy)return"Running";if(n?.starting)return"Starting...";const s=Fe();return s>0?`Cooldown · ${s}s`:n?.lastError?"Error":n?.connected?"Connected":"Standby"},It=()=>{const n=Tt();if(n)return{tone:"danger",text:n};const s=Fe(),m=P();if(s>0)return{tone:"warning",text:`Circuit breaker paused requests for ${s}s after upstream API error${m?.lastError?`: ${m.lastError}`:"."}`};if(m?.lastError)return{tone:"danger",text:m.lastError}},rt=()=>{const n=P();return n?n.codeModeEnabled?n.relayedToolCount>0?`Code Mode (${n.relayedToolCount})`:"Code Mode":n.relayedToolCount>0?`Pure ACP (+${n.relayedToolCount})`:"Pure ACP":"Code Mode"},Ut=async n=>{if(i()!==null||De()===n)return;const s=ae(),m=ne();te(null),g(n),N.add(s);const E=K(s);await he(async()=>{const V=await l().setMode({sessionID:s,mode:n},B(m));X(s,V,E,m)},()=>{N.delete(s),g(null)})},ot=async n=>{if(u()||ce()===n)return;const s=ae(),m=ne();te(null),f(!0),N.add(s);const E=K(s);await he(async V=>{const pe=await l().setCodeMode({sessionID:s,codeModeEnabled:n},B(m));X(s,pe,E,m),V()&&a.toast.show({title:"ACP mode updated",description:n?"Code Mode MCP attached (single 'oc' server, switching reconnects with a plain-text handoff of conversation context)":"Pure ACP — 100% native agy acp, zero bridged MCPs (switching reconnects with a plain-text handoff of conversation context)",variant:"success"})},()=>{N.delete(s),f(!1)})},Dt=async n=>{if($()!==null||ue()===n)return;const s=ae(),m=ne();te(null),M(n),N.add(s);const E=K(s);await he(async()=>{const V=await l().setMcpPassthroughMode({sessionID:s,mode:n},B(m));X(s,V,E,m)},()=>{N.delete(s),M(null)})},Nt=async(n,s)=>{if(F()!==null)return;const m=ae(),E=ne();te(null),Q(n),N.add(m);const V=K(m);await he(async()=>{const pe=await l().setPassthroughMcp({sessionID:m,serverName:n,enabled:s},B(E));X(m,pe,V,E)},()=>{N.delete(m),Q(null)})},Ft=async()=>{if(et())return;const n=ae(),s=ne();te(null),J(null),Ue(!0),await he(async m=>{const E=await l().reloadModels({},B(s));Y(n,s,!0),m()&&a.toast.show({title:"Antigravity models refreshed",description:`${E.modelCount} models available`,variant:"success"})},()=>Ue(!1))},it=`${o}-context`,st=`${o}-mode`,lt=`${o}-mode-hint`,dt=`${o}-bridge`,Le=`${o}-bridge-hint`,je=`${o}-mcp`,Be=`${o}-mcp-hint`,ct=`${o}-quota`,Lt=()=>Ce()?.planTier??P()?.planTier??null,jt=()=>{const n=P()?.contextUsage;return n&&n.used>0?n:null},Bt=n=>{if(n.source==="gen_metadata"&&(n.cachedReadTokens!==void 0||n.inputTokens!==void 0)){const s=[];if(n.cachedReadTokens!==void 0&&s.push(`Cached ${ie(n.cachedReadTokens)}`),n.inputTokens!==void 0&&s.push(`Uncached ${ie(n.inputTokens)}`),n.outputTokens!==void 0&&n.outputTokens>0&&s.push(`Out ${ie(n.outputTokens)}`),s.length>0)return s.join(" · ")}return"Live occupancy reported by agy during this turn."};return(()=>{var n=ha(),s=n.firstChild,m=s.firstChild,E=m.firstChild,V=E.nextSibling,pe=m.nextSibling,ut=pe.firstChild,Ae=s.nextSibling,pt=Ae.firstChild,Ht=pt.firstChild,He=pt.nextSibling,gt=He.nextSibling,bt=Ae.nextSibling,ft=bt.firstChild,mt=ft.firstChild,Wt=mt.nextSibling,We=ft.nextSibling,re=We.firstChild,Gt=re.firstChild,ge=re.nextSibling,Qt=ge.firstChild,yt=We.nextSibling,Ge=bt.nextSibling,vt=Ge.firstChild,Qe=vt.firstChild,Vt=Qe.firstChild,Me=Qe.nextSibling,Jt=Me.firstChild,_e=vt.nextSibling,Kt=Ge.nextSibling;return e.insert(V,Rt),e.insert(pe,e.createComponent(r.Show,{get when(){return P()?.sandboxEnabled},get children(){return fa()}}),ut),e.insert(ut,rt),e.insert(n,e.createComponent(r.Show,{get when(){return It()},children:d=>(()=>{var p=xa(),S=p.firstChild,C=S.nextSibling;return e.insert(S,e.createComponent(a.ui.Icon,{get name(){return d().tone==="warning"?"warning":"circle-exclamation"},size:"small"})),e.insert(C,()=>d().text),e.effect(w=>{var y=d().tone,b=d().text;return y!==w.e&&e.setAttribute(p,"data-tone",w.e=y),b!==w.t&&e.setAttribute(p,"title",w.t=b),w},{e:void 0,t:void 0}),p})()}),Ae),e.insert(n,e.createComponent(r.Show,{get when(){return jt()},children:d=>{const p=()=>ta(d()),S=()=>qe(d()),C=()=>ht(d()),w=()=>{const y=S();return y===null?"0%":`${Math.max(0,Math.min(100,y))}%`};return(()=>{var y=$a(),b=y.firstChild,c=b.firstChild,H=c.firstChild,_=c.nextSibling,L=b.nextSibling,I=L.firstChild;return e.setAttribute(H,"id",it),e.insert(c,e.createComponent(r.Show,{get when(){return P()?.busy},get children(){return wa()}}),null),e.insert(_,p),e.setAttribute(L,"aria-labelledby",it),e.insert(L,e.createComponent(r.Show,{get when(){return S()!==null},get children(){var k=Ca(),j=k.firstChild;return e.effect(A=>{var U=Math.round(S()??0),h=C(),z=w();return U!==A.e&&e.setAttribute(k,"aria-valuenow",A.e=U),h!==A.t&&e.setAttribute(j,"data-tone",A.t=h),z!==A.a&&e.setStyleProperty(j,"width",A.a=z),A},{e:void 0,t:void 0,a:void 0}),k}}),I),e.insert(I,()=>Bt(d())),e.effect(()=>e.setAttribute(_,"data-tone",C())),y})()}}),Ae),e.setAttribute(Ht,"id",st),e.setAttribute(He,"aria-labelledby",st),e.insert(He,e.createComponent(r.For,{each:Ve,children:d=>{const p=()=>De()===d.id,S=()=>i()===d.id;return(()=>{var C=ka(),w=C.firstChild;return C.$$click=()=>{Ut(d.id)},e.setAttribute(C,"aria-describedby",lt),e.insert(w,()=>d.label),e.insert(C,e.createComponent(r.Show,{get when(){return!S()},get fallback(){return e.createComponent(a.ui.Loader,{size:"small"})},get children(){return e.createComponent(r.Show,{get when(){return p()},get children(){var y=Sa();return e.insert(y,e.createComponent(a.ui.Icon,{name:"check-small",size:"small"})),y}})}}),null),e.effect(y=>{var b=d.id,c=p(),H=i()!==null;return b!==y.e&&e.setAttribute(C,"data-mode",y.e=b),c!==y.t&&e.setAttribute(C,"aria-pressed",y.t=c),H!==y.a&&(C.disabled=y.a=H),y},{e:void 0,t:void 0,a:void 0}),C})()}})),e.setAttribute(gt,"id",lt),e.insert(gt,()=>Et().detail),e.setAttribute(mt,"id",dt),e.insert(Wt,rt),e.setAttribute(We,"aria-labelledby",dt),re.$$click=()=>{ot(!1)},e.setAttribute(re,"aria-describedby",Le),e.insert(re,e.createComponent(r.Show,{get when(){return e.memo(()=>!!u())()&&ce()},get children(){return e.createComponent(a.ui.Loader,{size:"small"})}}),Gt),ge.$$click=()=>{ot(!0)},e.setAttribute(ge,"aria-describedby",Le),e.insert(ge,e.createComponent(r.Show,{get when(){return e.memo(()=>!!u())()&&!ce()},get children(){return e.createComponent(a.ui.Loader,{size:"small"})}}),Qt),e.setAttribute(yt,"id",Le),e.insert(yt,()=>ce()?"Code Mode default: attaches only the single 'oc' Code Mode MCP server (zero prompt injection; switching reconnects with a plain-text handoff of conversation context).":"Pure ACP opt-out: mcpServers [], zero bridged MCPs, 100% native agy acp (switching reconnects with a plain-text handoff of conversation context)."),e.insert(n,e.createComponent(r.Show,{get when(){return Ne().length>0||ue()!=="manual"},get children(){var d=ya(),p=d.firstChild,S=p.firstChild,C=S.nextSibling,w=p.nextSibling,y=w.nextSibling;return e.setAttribute(S,"id",je),e.insert(C,(()=>{var b=e.memo(()=>ue()==="off");return()=>b()?"Off":e.memo(()=>at()>0)()?`${at()} active`:"None"})(),null),e.insert(C,(()=>{var b=e.memo(()=>nt()>0);return()=>b()?` · ${nt()} in agy`:""})(),null),e.setAttribute(w,"aria-labelledby",je),e.insert(w,e.createComponent(r.For,{each:Je,children:b=>{const c=()=>ue()===b.id,H=()=>$()===b.id;return(()=>{var _=Aa(),L=_.firstChild;return _.$$click=()=>{Dt(b.id)},e.setAttribute(_,"aria-describedby",Be),e.insert(_,e.createComponent(r.Show,{get when(){return H()},get children(){return e.createComponent(a.ui.Loader,{size:"small"})}}),L),e.insert(L,()=>b.label),e.effect(I=>{var k=c(),j=$()!==null||F()!==null;return k!==I.e&&e.setAttribute(_,"aria-pressed",I.e=k),j!==I.t&&(_.disabled=I.t=j),I},{e:void 0,t:void 0}),_})()}})),e.insert(d,e.createComponent(r.Show,{get when(){return Ne().length>0},get children(){var b=ma();return e.setAttribute(b,"aria-labelledby",je),e.insert(b,e.createComponent(r.For,{get each(){return Ne()},children:c=>{const H=()=>F()===c.name,_=()=>c.duplicateOf?c.duplicateOf.disabledInAgy?`Explicitly disabled in agy as "${c.duplicateOf.agyName}" (matched by ${c.duplicateOf.matchBy}, ${c.duplicateOf.source}); skipped in dedup mode`:`Already active in agy as "${c.duplicateOf.agyName}" (matched by ${c.duplicateOf.matchBy}, ${c.duplicateOf.source})`:void 0,L=()=>c.authRequired?"Upstream returned 401: OpenCode OAuth tokens cannot be forwarded directly to agy. Use Code Mode or sign in via agy.":void 0,I=()=>{const k=[L(),_()].filter(Boolean);return k.length>0?k.join(" · "):void 0};return(()=>{var k=qa(),j=k.firstChild,A=j.nextSibling,U=A.firstChild;return k.$$click=()=>{Nt(c.name,!c.enabled)},e.setAttribute(k,"aria-describedby",Be),e.insert(j,()=>c.name),e.insert(A,e.createComponent(r.Show,{get when(){return c.authRequired},get children(){var h=Ma();return e.effect(()=>e.setAttribute(h,"title",L())),h}}),U),e.insert(A,e.createComponent(r.Show,{get when(){return c.duplicateOf},get children(){var h=_a();return e.insert(h,()=>c.duplicateOf?.disabledInAgy?"disabled in agy":"in agy"),e.effect(z=>{var Z=c.duplicateOf?.disabledInAgy?"skipped":"agy",xe=_();return Z!==z.e&&e.setAttribute(h,"data-tone",z.e=Z),xe!==z.t&&e.setAttribute(h,"title",z.t=xe),z},{e:void 0,t:void 0}),h}}),U),e.insert(A,e.createComponent(r.Show,{get when(){return c.skippedByDedup},get children(){var h=Pa();return e.effect(()=>e.setAttribute(h,"title",_())),h}}),U),e.insert(U,e.createComponent(r.Show,{get when(){return!H()},get fallback(){return e.createComponent(a.ui.Loader,{size:"small"})},get children(){return e.memo(()=>!!c.disabled)()?"disabled":e.memo(()=>!!c.skippedByDedup)()?c.type:e.memo(()=>!!c.enabled)()?`${c.type} · ON`:c.type}})),e.effect(h=>{var z=c.enabled,Z=I(),xe=c.disabled||ue()!=="manual"||F()!==null||$()!==null;return z!==h.e&&e.setAttribute(k,"aria-pressed",h.e=z),Z!==h.t&&e.setAttribute(k,"title",h.t=Z),xe!==h.a&&(k.disabled=h.a=xe),h},{e:void 0,t:void 0,a:void 0}),k})()}})),b}}),y),e.setAttribute(y,"id",Be),e.insert(y,()=>zt().detail),d}}),Ge),e.setAttribute(Vt,"id",ct),e.insert(Qe,e.createComponent(r.Show,{get when(){return Lt()},children:d=>(()=>{var p=Ta();return e.insert(p,d),p})()}),null),Me.$$click=()=>{Ze(ne(),!0)},e.insert(Me,e.createComponent(r.Show,{get when(){return Oe()},get fallback(){return e.createComponent(a.ui.Icon,{name:"refresh",size:"small"})},get children(){return e.createComponent(a.ui.Loader,{size:"small"})}}),Jt),e.setAttribute(_e,"aria-labelledby",ct),e.insert(_e,e.createComponent(r.Show,{get when(){return e.memo(()=>!!(Oe()&&!Ce()))()&&!Xe()},get children(){var d=va(),p=d.firstChild;return e.insert(d,e.createComponent(a.ui.Loader,{size:"small"}),p),d}}),null),e.insert(_e,e.createComponent(r.Show,{get when(){return Xe()},children:d=>(()=>{var p=Ea(),S=p.firstChild,C=S.nextSibling;return e.insert(S,e.createComponent(a.ui.Icon,{name:"circle-exclamation",size:"small"})),e.insert(C,d),e.effect(()=>e.setAttribute(p,"title",d())),p})()}),null),e.insert(_e,e.createComponent(r.Show,{get when(){return Ce()},children:d=>e.createComponent(r.Show,{get when(){return d().groups.length>0},get fallback(){return za()},get children(){return e.createComponent(r.For,{get each(){return d().groups},children:p=>(()=>{var S=Ra(),C=S.firstChild;return e.insert(C,()=>p.name),e.insert(S,e.createComponent(r.Show,{get when(){return e.memo(()=>!!(!p.buckets.length&&p.description))()&&p.description!==p.name},get children(){var w=Oa();return e.insert(w,()=>p.description),w}}),null),e.insert(S,e.createComponent(r.For,{get each(){return p.buckets},children:w=>{const y=()=>na(w.window),b=w.remainingPercent,c=b===null?void 0:Ba(b),H=()=>ia(w.resetAt,tt(),{prefix:"resets "});return(()=>{var _=Ia(),L=_.firstChild,I=L.firstChild,k=I.nextSibling,j=k.firstChild;return e.insert(I,y),e.setAttribute(j,"data-tone",c),e.insert(j,()=>oa(w)),e.insert(k,e.createComponent(r.Show,{get when(){return H()},children:A=>(()=>{var U=Ua();return e.insert(U,()=>`· ${A()}`),U})()}),null),e.insert(_,b!==null&&(()=>{var A=Da(),U=A.firstChild;return e.setAttribute(U,"data-tone",c),e.setStyleProperty(U,"width",`${b}%`),e.effect(h=>{var z=`${p.name} ${y()} remaining`,Z=Math.round(b);return z!==h.e&&e.setAttribute(A,"aria-label",h.e=z),Z!==h.t&&e.setAttribute(A,"aria-valuenow",h.t=Z),h},{e:void 0,t:void 0}),A})(),null),_})()}}),null),S})()})}})}),null),e.insert(Kt,e.createComponent(a.ui.Button,{size:"small",variant:"neutral",icon:"refresh",get busy(){return et()},class:"agy-action-btn",onClick:()=>{Ft()},get children(){return`Models (${P()?.modelCount??9})`}})),e.effect(d=>{var p=Ot(),S=!ce(),C=u(),w=ce(),y=u(),b=Oe();return p!==d.e&&e.setAttribute(E,"data-state",d.e=p),S!==d.t&&e.setAttribute(re,"aria-pressed",d.t=S),C!==d.a&&(re.disabled=d.a=C),w!==d.o&&e.setAttribute(ge,"aria-pressed",d.o=w),y!==d.i&&(ge.disabled=d.i=y),b!==d.n&&(Me.disabled=d.n=b),d},{e:void 0,t:void 0,a:void 0,o:void 0,i:void 0,n:void 0}),n})()}return a.add(we.ComposerPill,{id:"controls",order:-10,show(t){if(t.screen.composer.model()?.providerID!==wt)return;const i=G(t.session.id)[0](),g=i?.mode??"auto";i?.cooldownUntil&&fe();const u=!!(i?.cooldownUntil&&i.cooldownUntil>Date.now()),f=ea(i?.contextUsage),$=ht(i?.contextUsage),M=$==="critical"?"danger":$==="low"?"warning":"success";let F=`ACP · ${oe[g]}`,Q;return i?.busy?(F=f?`ACP · ${oe[g]} · Running · ${f}`:`ACP · ${oe[g]} · Running`,Q=M):i?.starting?F=`ACP · ${oe[g]} · Starting...`:u?(F="ACP · Cooldown",Q="warning"):i?.lastError?(F=`ACP · ${oe[g]} · Error`,Q="danger"):i?.connected&&(F=f?`ACP · ${oe[g]} · ${f}`:`ACP · ${oe[g]} · Connected`,Q=M),{icon:"brain",label:F,title:"Antigravity ACP",tone:Q}},menu:t=>qt(t)}),a.add(we.Command,()=>({id:"reset",title:"Antigravity ACP: Reset Session",section:"session",slash:{name:"agy-reset"},run:async()=>{const t=Ie();if(!t)return;const o=K(t.sessionID);N.add(t.sessionID);try{const i=await l().resetSession({sessionID:t.sessionID},B(t.directory));J(null),X(t.sessionID,i,o,t.directory),a.toast.show({title:"Antigravity ACP session reset",variant:"success"})}catch(i){a.toast.show({title:"Antigravity ACP session reset failed",description:Pe(i),variant:"error"})}finally{N.delete(t.sessionID)}}})),a.add(we.Command,()=>({id:"reload",title:"Antigravity ACP: Reload Models",section:"model",slash:{name:"agy-reload"},run:async()=>{const t=Ie();try{const o=await l().reloadModels({},B(t?.directory));J(null),t&&Y(t.sessionID,t.directory,!0),a.toast.show({title:"Antigravity models refreshed",description:`${o.modelCount} models available`,variant:"success"})}catch(o){a.toast.show({title:"Antigravity model reload failed",description:Pe(o),variant:"error"})}}})),()=>{try{$e?.()}catch{}$e=void 0,v.clear(),x.clear(),q.clear(),W.clear(),O.clear(),R.clear(),Te.clear(),me.clear(),ye.clear(),N.clear(),Ee.clear(),ze.clear();for(const t of T.values())clearTimeout(t);T.clear(),D.clear(),le=null,ve+=1,Ke(null),J(null),Re(!1)}}});e.delegateEvents(["click"]);exports.default=Wa;
