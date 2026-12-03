"use strict";Object.defineProperties(exports,{__esModule:{value:!0},[Symbol.toStringTag]:{value:"Module"}});const e=require("solid-js/web"),n=require("solid-js"),fe=require("@opencode/plugin/gui"),It=require("@opencode/plugin/rpc");function Nt(a,b,$,C){n.createEffect(n.on(a,$));let O=!0;return n.onCleanup(()=>{O=!1}),async(F,q)=>{const E=a(),A=()=>O&&!b.aborted&&a()===E;try{await F(A)}catch(z){A()&&C(z)}finally{A()&&q()}}}function Bt(a,{compact:b=!1}={}){const $=a.trim(),C=$.toLowerCase();return C==="5h"?"5h":C==="weekly"||C==="7d"||C==="1w"||b&&C==="week"?b?"wk":"Weekly":C==="daily"||C==="1d"||C==="24h"||b&&C==="day"?b?"day":"Daily":$||"Limit"}function Ht(a){const b=Math.min(100,Math.max(0,Number.isFinite(a)?a:0)),$=Math.round(b*10)/10;return Number.isInteger($)?`${$}%`:`${$.toFixed(1)}%`}function Gt(a,b=Date.now(),{prefix:$="",compact:C=!1}={}){if(!a)return null;const O=Date.parse(a);if(!Number.isFinite(O)||O<=0)return null;const F=O-b;if(F<=0)return`${$}soon`;const q=C?$:`${$}in `,E=Math.floor(F/6e4);if(E<1)return`${q}<1m`;const A=Math.floor(E/1440),z=Math.floor(E%1440/60),se=E%60;return A>0?z>0?`${q}${A}d ${z}h`:`${q}${A}d`:z>0?se>0?`${q}${z}h ${se}m`:`${q}${z}h`:`${q}${se}m`}const pt={type:"object",properties:{sessionID:{type:"string"}},required:["sessionID"],additionalProperties:!1},mt=["turbo","auto","accept-edits","default","plan"],yt=["off","manual","dedup","all"],Qt={type:"object",properties:{agyName:{type:"string"},matchBy:{type:"string",enum:["name","url","command"]},source:{type:"string",enum:["global","workspace","plugin"]}},required:["agyName","matchBy","source"],additionalProperties:!1},Wt={type:"object",properties:{name:{type:"string"},type:{type:"string",enum:["local","remote"]},disabled:{type:"boolean"},enabled:{type:"boolean"},duplicateOf:Qt,skippedByDedup:{type:"boolean"},authRequired:{type:"boolean"}},required:["name","type","disabled","enabled"],additionalProperties:!1},ee={anyOf:[{type:"string"},{type:"null"}]},vt={anyOf:[{type:"number"},{type:"null"}]},Vt={type:"object",properties:{id:{type:"string"},name:{type:"string"},window:{type:"string"},windowSeconds:vt,remainingFraction:{type:"number"},remainingPercent:{type:"number"},usedPercent:{type:"number"},resetAt:ee},required:["id","name","window","windowSeconds","remainingFraction","remainingPercent","usedPercent","resetAt"],additionalProperties:!1},Jt={type:"object",properties:{name:{type:"string"},description:ee,buckets:{type:"array",items:Vt}},required:["name","description","buckets"],additionalProperties:!1},Kt={type:"object",properties:{fetchedAt:{type:"number"},planTier:ee,groups:{type:"array",items:Jt}},required:["fetchedAt","planTier","groups"],additionalProperties:!1},Xt={type:"object",properties:{ok:{type:"boolean"},snapshot:{anyOf:[Kt,{type:"null"}]},error:ee,cached:{type:"boolean"}},required:["ok","snapshot","error","cached"],additionalProperties:!1},Z={type:"object",properties:{sessionID:{type:"string"},mode:{type:"string",enum:mt},codeModeEnabled:{type:"boolean"},starting:{type:"boolean"},acpSessionId:ee,connected:{type:"boolean"},busy:{type:"boolean"},modelCount:{type:"number"},relayedToolCount:{type:"number"},lastError:ee,cooldownUntil:vt,sandboxEnabled:{type:"boolean"},extraDirs:{type:"array",items:{type:"string"}},mcpPassthroughMode:{type:"string",enum:yt},agyMcpCount:{type:"number"},passthroughMcpServers:{type:"array",items:{type:"string"}},availableMcpServers:{type:"array",items:Wt},planTier:ee},required:["sessionID","mode","codeModeEnabled","starting","acpSessionId","connected","busy","modelCount","relayedToolCount","lastError","cooldownUntil","sandboxEnabled","extraDirs","mcpPassthroughMode","agyMcpCount","passthroughMcpServers","availableMcpServers","planTier"],additionalProperties:!1},Yt=It.Rpc.define({id:"antigravity-acp",methods:{getState:{input:pt,output:Z},setMode:{input:{type:"object",properties:{sessionID:{type:"string"},mode:{type:"string",enum:mt}},required:["sessionID","mode"],additionalProperties:!1},output:Z},setCodeMode:{input:{type:"object",properties:{sessionID:{type:"string"},codeModeEnabled:{type:"boolean"}},required:["sessionID","codeModeEnabled"],additionalProperties:!1},output:Z},setPassthroughMcp:{input:{type:"object",properties:{sessionID:{type:"string"},serverName:{type:"string"},enabled:{type:"boolean"}},required:["sessionID","serverName","enabled"],additionalProperties:!1},output:Z},setMcpPassthroughMode:{input:{type:"object",properties:{sessionID:{type:"string"},mode:{type:"string",enum:yt}},required:["sessionID","mode"],additionalProperties:!1},output:Z},resetSession:{input:pt,output:Z},warmSession:{input:{type:"object",properties:{sessionID:{type:"string"}},additionalProperties:!1},output:Z},reloadModels:{input:{type:"object",properties:{},additionalProperties:!1},output:{type:"object",properties:{modelCount:{type:"number"}},required:["modelCount"],additionalProperties:!1}},getUsage:{input:{type:"object",properties:{force:{type:"boolean"}},additionalProperties:!1},output:Xt}},events:{}});var Zt=e.template("<span class=agy-chip>Sandbox"),ea=e.template("<div role=group class=agy-mcp-list>"),ta=e.template("<div class=agy-sec><div class=agy-sec-head><span class=agy-sec-title>Direct MCP passthrough</span><span class=agy-sec-badge></span></div><div role=group class=agy-mcp-mode-seg></div><p class=agy-hint>"),aa=e.template("<div class=agy-quota-loading><span>Checking Antigravity quota..."),ra=e.template('<div class=agy-pop><div class=agy-status><div class=agy-status-main><span class=agy-dot aria-hidden=true></span><span class=agy-status-text></span></div><div class=agy-meta-chips><span class=agy-chip></span></div></div><div class=agy-sec><div class=agy-sec-head><span class=agy-sec-title>Approval mode</span></div><div role=group class=agy-mode-grid></div><p class=agy-hint></p></div><div class=agy-sec><div class=agy-sec-head><span class=agy-sec-title>ACP mode</span><span class=agy-sec-badge></span></div><div role=group class=agy-bridge-seg><button type=button class=agy-bridge-btn><span>Pure ACP</span></button><button type=button class=agy-bridge-btn><span>+ Code Mode</span></button></div><p class=agy-hint></p></div><div class=agy-sec><div class=agy-sec-head><div class=agy-quota-head-left><span class=agy-sec-title>Quota</span></div><button type=button class=agy-quota-refresh aria-label="Refresh Antigravity quota"><span>Refresh</span></button></div><div role=region class=agy-quota-card></div></div><div class=agy-actions>'),na=e.template("<div role=alert class=agy-alert><span class=agy-alert-icon aria-hidden=true></span><span class=agy-alert-body>"),oa=e.template("<span class=agy-check-icon aria-hidden=true>"),ia=e.template("<button type=button class=agy-seg-btn><span>"),sa=e.template("<button type=button class=agy-mcp-mode-btn><span>"),la=e.template("<span class=agy-mcp-badge data-tone=auth>auth required"),da=e.template("<span class=agy-mcp-badge data-tone=agy>in agy"),ca=e.template("<span class=agy-mcp-badge data-tone=skipped>skipped"),ua=e.template("<button type=button class=agy-mcp-btn><span class=agy-mcp-name></span><span class=agy-mcp-tags><span class=agy-mcp-tag>"),ga=e.template("<span class=agy-chip>"),pa=e.template("<div role=alert class=agy-alert data-tone=danger><span class=agy-alert-icon aria-hidden=true></span><span class=agy-alert-body>"),ba=e.template("<p class=agy-hint>No quota buckets returned."),fa=e.template("<div class=agy-quota-group><div class=agy-quota-group-name>"),ma=e.template("<div class=agy-quota-row><div class=agy-quota-row-meta><span class=agy-quota-win></span><span class=agy-quota-vals><span class=agy-quota-pct></span></span></div><div role=progressbar aria-valuemin=0 aria-valuemax=100 class=agy-quota-track><div class=agy-quota-fill>"),ya=e.template("<span class=agy-quota-reset>");const bt="antigravity-acp",ft=1e4,va=20,ha=10,me={turbo:"Turbo",auto:"Auto","accept-edits":"Accept edits",default:"Ask",plan:"Plan"},De=[{id:"turbo",label:"Turbo",detail:"Runs with --dangerously-skip-permissions and bypasses Auto's terminal sandbox."},{id:"auto",label:"Auto",detail:"Approves edits and shell commands automatically."},{id:"accept-edits",label:"Accept edits",detail:"Approves file edits; prompts before shell commands."},{id:"default",label:"Ask",detail:"Prompts before file edits and shell commands."},{id:"plan",label:"Plan",detail:"Creates a plan before executing changes."}],Ie=[{id:"off",label:"Off",detail:"Direct MCP passthrough is off (zero OpenCode MCP servers attached to agy acp)."},{id:"manual",label:"Manual",detail:"Selected servers attach directly to agy acp (~20k-token shared eager schema budget; keep to high-frequency servers)."},{id:"dedup",label:"Dedup",detail:"Auto-attaches enabled OpenCode MCPs except those already active in agy (also skips duplicate top-level tools in the oc relay)."},{id:"all",label:"All",detail:"Auto-attaches all enabled OpenCode MCP servers regardless of agy duplicates (~20k-token shared eager schema budget)."}];function we(a){if(a instanceof Error)return a.message;if(typeof a=="string")return a;try{const b=JSON.stringify(a);return b===void 0?String(a):b}catch{return String(a)}}function xa(a){return a<=ha?"critical":a<=va?"low":"ok"}const wa=`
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
`,Ca=fe.Plugin.define({setup(a){a.add(fe.Style,wa);const b=()=>a.client.rpc(Yt),$=new Map,C=new Set,O=new Set,F=new Map,q=new Set,E=new Map,A=new Map,z=new Map,[se,ht]=n.createSignal(0),Ce=new Map,le=new Map,de=new Map,[ye,Ne]=n.createSignal(null),[Se,$e]=n.createSignal(!1),[Be,ce]=n.createSignal(null);let te=null,ue=0;const G=t=>{const o=(Ce.get(t)??0)+1;return Ce.set(t,o),o},Q=t=>{let o=$.get(t);return o||(o=n.createSignal(void 0),$.set(t,o)),o},j=t=>({...t?{location:{directory:t}}:{},signal:a.signal}),W=(t,o,s,p)=>{if(a.signal.aborted||s<(le.get(t)??0))return;le.set(t,s);const[c,f]=Q(t),w=n.untrack(c);if(C.add(t),F.delete(t),o.connected?(z.delete(t),E.delete(t)):w?.starting&&!o.starting&&E.set(t,Date.now()),f(o),o.starting)He(t,p);else{const R=A.get(t);R!==void 0&&clearTimeout(R),A.delete(t)}},ae=(t,o,s=!1)=>{if(!t||a.signal.aborted)return Promise.resolve();if(!s){if(C.has(t)||O.has(t))return Promise.resolve();const f=F.get(t);if(f!==void 0&&Date.now()-f<ft)return Promise.resolve()}const p=G(t);O.add(t);const c=(async()=>{try{const f=await b().getState({sessionID:t},j(o));W(t,f,p,o)}catch{!a.signal.aborted&&p>=(le.get(t)??0)&&F.set(t,Date.now())}finally{O.delete(t)}})();return de.set(t,c),c.finally(()=>{de.get(t)===c&&de.delete(t)}),c},xt=async(t,o)=>{if(!t||a.signal.aborted||q.has(t))return;const s=n.untrack(Q(t)[0]),p=Date.now();if(s?.connected||s?.starting||(s?.cooldownUntil??0)>p)return;const c=E.get(t);if(c!==void 0&&p-c<ft)return;q.add(t);const f=G(t),w=()=>!a.signal.aborted&&f>=(le.get(t)??0);try{const R=await b().warmSession({sessionID:t},j(o));if(!w())return;!R.starting&&!R.connected&&E.set(t,Date.now()),W(t,R,f,o)}catch{w()&&E.set(t,Date.now())}finally{q.delete(t)}},He=(t,o)=>{if(!t||a.signal.aborted||A.has(t))return;const s=z.get(t)??0;z.set(t,s+1);const p=Math.min(1500*Math.pow(2,s),12e3);A.set(t,setTimeout(()=>{if(A.delete(t),a.signal.aborted||!n.untrack(()=>Q(t)[0]())?.starting)return;const f=()=>ae(t,o,!0),w=de.get(t);(w?w.then(f,f):f()).finally(()=>{if(a.signal.aborted)return;n.untrack(()=>Q(t)[0]())?.starting&&n.untrack(()=>He(t,o))})},p))},ke=()=>{const t=a.sessions.current();if(t)return{sessionID:t.id,directory:t.directory??t.location?.directory}},Me=n.createMemo(()=>a.screen.current()?.composer.model()?.providerID===bt?ke():void 0,void 0,{equals:(t,o)=>t?.sessionID===o?.sessionID&&t?.directory===o?.directory});n.createEffect(n.on(Me,t=>{if(!t)return;const{sessionID:o,directory:s}=t;ae(o,s),xt(o,s)}));const wt=n.createMemo(()=>{const t=Me();return t?Q(t.sessionID)[0]()?.cooldownUntil:void 0});n.createEffect(n.on([Me,wt],([t,o])=>{const s=(o??0)-Date.now();if(!t||s<=0||a.signal.aborted)return;const p=setTimeout(()=>{a.signal.aborted||(ht(c=>c+1),ae(t.sessionID,t.directory,!0))},s);n.onCleanup(()=>clearTimeout(p))}));const Ge=(t,o=!1)=>{if(a.signal.aborted)return Promise.resolve();if(te&&!o)return te;const s=++ue;$e(!0),o&&ce(null);const p=b().getUsage({force:o},j(t)).then(c=>{a.signal.aborted||s!==ue||(c.ok&&c.snapshot?(Ne(c.snapshot),ce(null)):ce(c.error??"Failed to load Antigravity quota."))}).catch(c=>{a.signal.aborted||s!==ue||ce(we(c))}).finally(()=>{te===p&&(te=null),!a.signal.aborted&&s===ue&&$e(!1)});return te=p,p};function Ct(t){const o=n.createUniqueId(),[s,p]=n.createSignal(null),[c,f]=n.createSignal(!1),[w,R]=n.createSignal(null),[ge,Ae]=n.createSignal(null),[Qe,Pe]=n.createSignal(!1),[St,V]=n.createSignal(null),[We,ve]=n.createSignal(Date.now()),J=()=>t.session.id,K=()=>t.session.directory,P=()=>Q(J())[0](),pe=Nt(()=>t.session.visit,a.signal,()=>{p(null),f(!1),R(null),Ae(null),Pe(!1),V(null)},r=>V(we(r)));n.createEffect(()=>{const r=J(),l=K();n.untrack(()=>{ae(r,l,!0),Ge(l,!1)})}),n.createEffect(()=>{const r=P()?.cooldownUntil;if(!r||r<=Date.now())return;ve(Date.now());const l=setInterval(()=>{const u=Date.now();ve(u),u>=r&&clearInterval(l)},1e3);n.onCleanup(()=>clearInterval(l))}),n.createEffect(()=>{const r=ye();if(!r||!r.groups.some(u=>u.buckets.some(_=>!!_.resetAt)))return;ve(Date.now());const l=setInterval(()=>{ve(Date.now())},6e4);n.onCleanup(()=>clearInterval(l))});const _e=()=>P()?.mode??"auto",re=()=>P()?.codeModeEnabled??!0,$t=()=>De.find(r=>r.id===_e())??De[1],ne=()=>P()?.mcpPassthroughMode??"manual",kt=()=>Ie.find(r=>r.id===ne())??Ie[1],qe=()=>P()?.availableMcpServers??[],Ve=()=>P()?.passthroughMcpServers?.length??0,Je=()=>P()?.agyMcpCount??0,Ee=()=>{const r=P()?.cooldownUntil;if(!r)return 0;const l=r-We();return l>0?Math.ceil(l/1e3):0},Mt=()=>{const r=P();return r?.busy||r?.starting?"busy":Ee()>0?"cooldown":r?.lastError?"error":r?.connected?"connected":"idle"},At=()=>{const r=P();if(r?.busy)return"Running";if(r?.starting)return"Starting...";const l=Ee();return l>0?`Cooldown · ${l}s`:r?.lastError?"Error":r?.connected?"Connected":"Standby"},Pt=()=>{const r=St();if(r)return{tone:"danger",text:r};const l=Ee(),u=P();if(l>0)return{tone:"warning",text:`Circuit breaker paused requests for ${l}s after upstream API error${u?.lastError?`: ${u.lastError}`:"."}`};if(u?.lastError)return{tone:"danger",text:u.lastError}},Ke=()=>{const r=P();return r?r.codeModeEnabled?r.relayedToolCount>0?`Code Mode (${r.relayedToolCount})`:"Code Mode":r.relayedToolCount>0?`Pure ACP (+${r.relayedToolCount})`:"Pure ACP":"Code Mode"},_t=async r=>{if(s()!==null||_e()===r)return;const l=J(),u=K();V(null),p(r);const _=G(l);await pe(async()=>{const L=await b().setMode({sessionID:l,mode:r},j(u));W(l,L,_,u)},()=>p(null))},Xe=async r=>{if(c()||re()===r)return;const l=J(),u=K();V(null),f(!0);const _=G(l);await pe(async L=>{const oe=await b().setCodeMode({sessionID:l,codeModeEnabled:r},j(u));W(l,oe,_,u),L()&&a.toast.show({title:"ACP mode updated",description:r?"Code Mode MCP attached (single 'oc' server, switching reconnects with a plain-text handoff of conversation context)":"Pure ACP — 100% native agy acp, zero bridged MCPs (switching reconnects with a plain-text handoff of conversation context)",variant:"success"})},()=>f(!1))},qt=async r=>{if(w()!==null||ne()===r)return;const l=J(),u=K();V(null),R(r);const _=G(l);await pe(async()=>{const L=await b().setMcpPassthroughMode({sessionID:l,mode:r},j(u));W(l,L,_,u)},()=>R(null))},Et=async(r,l)=>{if(ge()!==null)return;const u=J(),_=K();V(null),Ae(r);const L=G(u);await pe(async()=>{const oe=await b().setPassthroughMcp({sessionID:u,serverName:r,enabled:l},j(_));W(u,oe,L,_)},()=>Ae(null))},Tt=async()=>{if(Qe())return;const r=J(),l=K();V(null),Pe(!0),await pe(async u=>{const _=await b().reloadModels({},j(l));ae(r,l,!0),u()&&a.toast.show({title:"Antigravity models refreshed",description:`${_.modelCount} models available`,variant:"success"})},()=>Pe(!1))},Ye=`${o}-mode`,Ze=`${o}-mode-hint`,et=`${o}-bridge`,Te=`${o}-bridge-hint`,ze=`${o}-mcp`,Oe=`${o}-mcp-hint`,tt=`${o}-quota`,zt=()=>ye()?.planTier??P()?.planTier??null;return(()=>{var r=ra(),l=r.firstChild,u=l.firstChild,_=u.firstChild,L=_.nextSibling,oe=u.nextSibling,at=oe.firstChild,Re=l.nextSibling,rt=Re.firstChild,Ot=rt.firstChild,je=rt.nextSibling,nt=je.nextSibling,ot=Re.nextSibling,it=ot.firstChild,st=it.firstChild,Rt=st.nextSibling,Ue=it.nextSibling,X=Ue.firstChild,jt=X.firstChild,ie=X.nextSibling,Ut=ie.firstChild,lt=Ue.nextSibling,Fe=ot.nextSibling,dt=Fe.firstChild,Le=dt.firstChild,Ft=Le.firstChild,he=Le.nextSibling,Lt=he.firstChild,xe=dt.nextSibling,Dt=Fe.nextSibling;return e.insert(L,At),e.insert(oe,e.createComponent(n.Show,{get when(){return P()?.sandboxEnabled},get children(){return Zt()}}),at),e.insert(at,Ke),e.insert(r,e.createComponent(n.Show,{get when(){return Pt()},children:i=>(()=>{var g=na(),S=g.firstChild,h=S.nextSibling;return e.insert(S,e.createComponent(a.ui.Icon,{get name(){return i().tone==="warning"?"warning":"circle-exclamation"},size:"small"})),e.insert(h,()=>i().text),e.effect(v=>{var m=i().tone,y=i().text;return m!==v.e&&e.setAttribute(g,"data-tone",v.e=m),y!==v.t&&e.setAttribute(g,"title",v.t=y),v},{e:void 0,t:void 0}),g})()}),Re),e.setAttribute(Ot,"id",Ye),e.setAttribute(je,"aria-labelledby",Ye),e.insert(je,e.createComponent(n.For,{each:De,children:i=>{const g=()=>_e()===i.id,S=()=>s()===i.id;return(()=>{var h=ia(),v=h.firstChild;return h.$$click=()=>{_t(i.id)},e.setAttribute(h,"aria-describedby",Ze),e.insert(v,()=>i.label),e.insert(h,e.createComponent(n.Show,{get when(){return!S()},get fallback(){return e.createComponent(a.ui.Loader,{size:"small"})},get children(){return e.createComponent(n.Show,{get when(){return g()},get children(){var m=oa();return e.insert(m,e.createComponent(a.ui.Icon,{name:"check-small",size:"small"})),m}})}}),null),e.effect(m=>{var y=i.id,d=g(),D=s()!==null;return y!==m.e&&e.setAttribute(h,"data-mode",m.e=y),d!==m.t&&e.setAttribute(h,"aria-pressed",m.t=d),D!==m.a&&(h.disabled=m.a=D),m},{e:void 0,t:void 0,a:void 0}),h})()}})),e.setAttribute(nt,"id",Ze),e.insert(nt,()=>$t().detail),e.setAttribute(st,"id",et),e.insert(Rt,Ke),e.setAttribute(Ue,"aria-labelledby",et),X.$$click=()=>{Xe(!1)},e.setAttribute(X,"aria-describedby",Te),e.insert(X,e.createComponent(n.Show,{get when(){return e.memo(()=>!!c())()&&re()},get children(){return e.createComponent(a.ui.Loader,{size:"small"})}}),jt),ie.$$click=()=>{Xe(!0)},e.setAttribute(ie,"aria-describedby",Te),e.insert(ie,e.createComponent(n.Show,{get when(){return e.memo(()=>!!c())()&&!re()},get children(){return e.createComponent(a.ui.Loader,{size:"small"})}}),Ut),e.setAttribute(lt,"id",Te),e.insert(lt,()=>re()?"Code Mode default: attaches only the single 'oc' Code Mode MCP server (zero prompt injection; switching reconnects with a plain-text handoff of conversation context).":"Pure ACP opt-out: mcpServers [], zero bridged MCPs, 100% native agy acp (switching reconnects with a plain-text handoff of conversation context)."),e.insert(r,e.createComponent(n.Show,{get when(){return qe().length>0||ne()!=="manual"},get children(){var i=ta(),g=i.firstChild,S=g.firstChild,h=S.nextSibling,v=g.nextSibling,m=v.nextSibling;return e.setAttribute(S,"id",ze),e.insert(h,(()=>{var y=e.memo(()=>ne()==="off");return()=>y()?"Off":e.memo(()=>Ve()>0)()?`${Ve()} active`:"None"})(),null),e.insert(h,(()=>{var y=e.memo(()=>Je()>0);return()=>y()?` · ${Je()} in agy`:""})(),null),e.setAttribute(v,"aria-labelledby",ze),e.insert(v,e.createComponent(n.For,{each:Ie,children:y=>{const d=()=>ne()===y.id,D=()=>w()===y.id;return(()=>{var T=sa(),I=T.firstChild;return T.$$click=()=>{qt(y.id)},e.setAttribute(T,"aria-describedby",Oe),e.insert(T,e.createComponent(n.Show,{get when(){return D()},get children(){return e.createComponent(a.ui.Loader,{size:"small"})}}),I),e.insert(I,()=>y.label),e.effect(U=>{var k=d(),N=w()!==null||ge()!==null;return k!==U.e&&e.setAttribute(T,"aria-pressed",U.e=k),N!==U.t&&(T.disabled=U.t=N),U},{e:void 0,t:void 0}),T})()}})),e.insert(i,e.createComponent(n.Show,{get when(){return qe().length>0},get children(){var y=ea();return e.setAttribute(y,"aria-labelledby",ze),e.insert(y,e.createComponent(n.For,{get each(){return qe()},children:d=>{const D=()=>ge()===d.name,T=()=>d.duplicateOf?`Already active in agy as "${d.duplicateOf.agyName}" (matched by ${d.duplicateOf.matchBy}, ${d.duplicateOf.source})`:void 0,I=()=>d.authRequired?"Upstream returned 401: OpenCode OAuth tokens cannot be forwarded directly to agy. Use Code Mode or sign in via agy.":void 0,U=()=>{const k=[I(),T()].filter(Boolean);return k.length>0?k.join(" · "):void 0};return(()=>{var k=ua(),N=k.firstChild,Y=N.nextSibling,B=Y.firstChild;return k.$$click=()=>{Et(d.name,!d.enabled)},e.setAttribute(k,"aria-describedby",Oe),e.insert(N,()=>d.name),e.insert(Y,e.createComponent(n.Show,{get when(){return d.authRequired},get children(){var x=la();return e.effect(()=>e.setAttribute(x,"title",I())),x}}),B),e.insert(Y,e.createComponent(n.Show,{get when(){return d.duplicateOf},get children(){var x=da();return e.effect(()=>e.setAttribute(x,"title",T())),x}}),B),e.insert(Y,e.createComponent(n.Show,{get when(){return d.skippedByDedup},get children(){var x=ca();return e.effect(()=>e.setAttribute(x,"title",T())),x}}),B),e.insert(B,e.createComponent(n.Show,{get when(){return!D()},get fallback(){return e.createComponent(a.ui.Loader,{size:"small"})},get children(){return e.memo(()=>!!d.disabled)()?"disabled":e.memo(()=>!!d.skippedByDedup)()?d.type:e.memo(()=>!!d.enabled)()?`${d.type} · ON`:d.type}})),e.effect(x=>{var M=d.enabled,H=U(),be=d.disabled||ne()!=="manual"||ge()!==null||w()!==null;return M!==x.e&&e.setAttribute(k,"aria-pressed",x.e=M),H!==x.t&&e.setAttribute(k,"title",x.t=H),be!==x.a&&(k.disabled=x.a=be),x},{e:void 0,t:void 0,a:void 0}),k})()}})),y}}),m),e.setAttribute(m,"id",Oe),e.insert(m,()=>kt().detail),i}}),Fe),e.setAttribute(Ft,"id",tt),e.insert(Le,e.createComponent(n.Show,{get when(){return zt()},children:i=>(()=>{var g=ga();return e.insert(g,i),g})()}),null),he.$$click=()=>{Ge(K(),!0)},e.insert(he,e.createComponent(n.Show,{get when(){return Se()},get fallback(){return e.createComponent(a.ui.Icon,{name:"refresh",size:"small"})},get children(){return e.createComponent(a.ui.Loader,{size:"small"})}}),Lt),e.setAttribute(xe,"aria-labelledby",tt),e.insert(xe,e.createComponent(n.Show,{get when(){return e.memo(()=>!!(Se()&&!ye()))()&&!Be()},get children(){var i=aa(),g=i.firstChild;return e.insert(i,e.createComponent(a.ui.Loader,{size:"small"}),g),i}}),null),e.insert(xe,e.createComponent(n.Show,{get when(){return Be()},children:i=>(()=>{var g=pa(),S=g.firstChild,h=S.nextSibling;return e.insert(S,e.createComponent(a.ui.Icon,{name:"circle-exclamation",size:"small"})),e.insert(h,i),e.effect(()=>e.setAttribute(g,"title",i())),g})()}),null),e.insert(xe,e.createComponent(n.Show,{get when(){return ye()},children:i=>e.createComponent(n.Show,{get when(){return i().groups.length>0},get fallback(){return ba()},get children(){return e.createComponent(n.For,{get each(){return i().groups},children:g=>(()=>{var S=fa(),h=S.firstChild;return e.insert(h,()=>g.name),e.insert(S,e.createComponent(n.For,{get each(){return g.buckets},children:v=>{const m=()=>Bt(v.window),y=()=>Ht(v.remainingPercent),d=()=>xa(v.remainingPercent),D=()=>Gt(v.resetAt,We(),{prefix:"resets "}),T=()=>`${Math.max(0,Math.min(100,v.remainingPercent))}%`;return(()=>{var I=ma(),U=I.firstChild,k=U.firstChild,N=k.nextSibling,Y=N.firstChild,B=U.nextSibling,x=B.firstChild;return e.insert(k,m),e.insert(Y,y),e.insert(N,e.createComponent(n.Show,{get when(){return D()},children:M=>(()=>{var H=ya();return e.insert(H,()=>`· ${M()}`),H})()}),null),e.effect(M=>{var H=d(),be=`${g.name} ${m()} remaining`,ct=Math.round(v.remainingPercent),ut=d(),gt=T();return H!==M.e&&e.setAttribute(Y,"data-tone",M.e=H),be!==M.t&&e.setAttribute(B,"aria-label",M.t=be),ct!==M.a&&e.setAttribute(B,"aria-valuenow",M.a=ct),ut!==M.o&&e.setAttribute(x,"data-tone",M.o=ut),gt!==M.i&&e.setStyleProperty(x,"width",M.i=gt),M},{e:void 0,t:void 0,a:void 0,o:void 0,i:void 0}),I})()}}),null),S})()})}})}),null),e.insert(Dt,e.createComponent(a.ui.Button,{size:"small",variant:"neutral",icon:"refresh",get busy(){return Qe()},class:"agy-action-btn",onClick:()=>{Tt()},get children(){return`Models (${P()?.modelCount??9})`}})),e.effect(i=>{var g=Mt(),S=!re(),h=c(),v=re(),m=c(),y=Se();return g!==i.e&&e.setAttribute(_,"data-state",i.e=g),S!==i.t&&e.setAttribute(X,"aria-pressed",i.t=S),h!==i.a&&(X.disabled=i.a=h),v!==i.o&&e.setAttribute(ie,"aria-pressed",i.o=v),m!==i.i&&(ie.disabled=i.i=m),y!==i.n&&(he.disabled=i.n=y),i},{e:void 0,t:void 0,a:void 0,o:void 0,i:void 0,n:void 0}),r})()}return a.add(fe.ComposerPill,{id:"controls",order:-10,show(t){if(t.screen.composer.model()?.providerID!==bt)return;const s=Q(t.session.id)[0](),p=s?.mode??"auto";s?.cooldownUntil&&se();const c=!!(s?.cooldownUntil&&s.cooldownUntil>Date.now());let f=`ACP · ${me[p]}`,w;return s?.busy?(f=`ACP · ${me[p]} · Running`,w="success"):s?.starting?f=`ACP · ${me[p]} · Starting...`:c?(f="ACP · Cooldown",w="warning"):s?.lastError?(f=`ACP · ${me[p]} · Error`,w="danger"):s?.connected&&(f=`ACP · ${me[p]} · Connected`,w="success"),{icon:"brain",label:f,title:"Antigravity ACP",tone:w}},menu:t=>Ct(t)}),a.add(fe.Command,()=>({id:"reset",title:"Antigravity ACP: Reset Session",section:"session",slash:{name:"agy-reset"},run:async()=>{const t=ke();if(!t)return;const o=G(t.sessionID);try{const s=await b().resetSession({sessionID:t.sessionID},j(t.directory));W(t.sessionID,s,o,t.directory),a.toast.show({title:"Antigravity ACP session reset",variant:"success"})}catch(s){a.toast.show({title:"Antigravity ACP session reset failed",description:we(s),variant:"error"})}}})),a.add(fe.Command,()=>({id:"reload",title:"Antigravity ACP: Reload Models",section:"model",slash:{name:"agy-reload"},run:async()=>{const t=ke();try{const o=await b().reloadModels({},j(t?.directory));t&&ae(t.sessionID,t.directory,!0),a.toast.show({title:"Antigravity models refreshed",description:`${o.modelCount} models available`,variant:"success"})}catch(o){a.toast.show({title:"Antigravity model reload failed",description:we(o),variant:"error"})}}})),()=>{$.clear(),C.clear(),O.clear(),F.clear(),q.clear(),E.clear(),Ce.clear(),le.clear(),de.clear();for(const t of A.values())clearTimeout(t);A.clear(),z.clear(),te=null,ue+=1,Ne(null),ce(null),$e(!1)}}});e.delegateEvents(["click"]);exports.default=Ca;
