"use strict";Object.defineProperties(exports,{__esModule:{value:!0},[Symbol.toStringTag]:{value:"Module"}});const e=require("solid-js/web"),n=require("solid-js"),ge=require("@opencode/plugin/gui"),jt=require("@opencode/plugin/rpc"),dt={type:"object",properties:{sessionID:{type:"string"}},required:["sessionID"],additionalProperties:!1},ut=["turbo","auto","accept-edits","default","plan"],gt=["off","manual","dedup","all"],Rt={type:"object",properties:{agyName:{type:"string"},matchBy:{type:"string",enum:["name","url","command"]},source:{type:"string",enum:["global","workspace","plugin"]}},required:["agyName","matchBy","source"],additionalProperties:!1},Ft={type:"object",properties:{name:{type:"string"},type:{type:"string",enum:["local","remote"]},disabled:{type:"boolean"},enabled:{type:"boolean"},duplicateOf:Rt,skippedByDedup:{type:"boolean"}},required:["name","type","disabled","enabled"],additionalProperties:!1},K={anyOf:[{type:"string"},{type:"null"}]},pt={anyOf:[{type:"number"},{type:"null"}]},Lt={type:"object",properties:{id:{type:"string"},name:{type:"string"},window:{type:"string"},windowSeconds:pt,remainingFraction:{type:"number"},remainingPercent:{type:"number"},usedPercent:{type:"number"},resetAt:K},required:["id","name","window","windowSeconds","remainingFraction","remainingPercent","usedPercent","resetAt"],additionalProperties:!1},Nt={type:"object",properties:{name:{type:"string"},description:K,buckets:{type:"array",items:Lt}},required:["name","description","buckets"],additionalProperties:!1},Ut={type:"object",properties:{fetchedAt:{type:"number"},planTier:K,groups:{type:"array",items:Nt}},required:["fetchedAt","planTier","groups"],additionalProperties:!1},Bt={type:"object",properties:{ok:{type:"boolean"},snapshot:{anyOf:[Ut,{type:"null"}]},error:K,cached:{type:"boolean"}},required:["ok","snapshot","error","cached"],additionalProperties:!1},J={type:"object",properties:{sessionID:{type:"string"},mode:{type:"string",enum:ut},codeModeEnabled:{type:"boolean"},starting:{type:"boolean"},acpSessionId:K,connected:{type:"boolean"},busy:{type:"boolean"},modelCount:{type:"number"},relayedToolCount:{type:"number"},lastError:K,cooldownUntil:pt,sandboxEnabled:{type:"boolean"},extraDirs:{type:"array",items:{type:"string"}},mcpPassthroughMode:{type:"string",enum:gt},agyMcpCount:{type:"number"},passthroughMcpServers:{type:"array",items:{type:"string"}},availableMcpServers:{type:"array",items:Ft},planTier:K},required:["sessionID","mode","codeModeEnabled","starting","acpSessionId","connected","busy","modelCount","relayedToolCount","lastError","cooldownUntil","sandboxEnabled","extraDirs","mcpPassthroughMode","agyMcpCount","passthroughMcpServers","availableMcpServers","planTier"],additionalProperties:!1},Ht=jt.Rpc.define({id:"antigravity-acp",methods:{getState:{input:dt,output:J},setMode:{input:{type:"object",properties:{sessionID:{type:"string"},mode:{type:"string",enum:ut}},required:["sessionID","mode"],additionalProperties:!1},output:J},setCodeMode:{input:{type:"object",properties:{sessionID:{type:"string"},codeModeEnabled:{type:"boolean"}},required:["sessionID","codeModeEnabled"],additionalProperties:!1},output:J},setPassthroughMcp:{input:{type:"object",properties:{sessionID:{type:"string"},serverName:{type:"string"},enabled:{type:"boolean"}},required:["sessionID","serverName","enabled"],additionalProperties:!1},output:J},setMcpPassthroughMode:{input:{type:"object",properties:{sessionID:{type:"string"},mode:{type:"string",enum:gt}},required:["sessionID","mode"],additionalProperties:!1},output:J},resetSession:{input:dt,output:J},warmSession:{input:{type:"object",properties:{sessionID:{type:"string"}},additionalProperties:!1},output:J},reloadModels:{input:{type:"object",properties:{},additionalProperties:!1},output:{type:"object",properties:{modelCount:{type:"number"}},required:["modelCount"],additionalProperties:!1}},getUsage:{input:{type:"object",properties:{force:{type:"boolean"}},additionalProperties:!1},output:Bt}},events:{}});var It=e.template("<span class=agy-chip>Sandbox"),Dt=e.template("<div role=group class=agy-mcp-list>"),Qt=e.template("<div class=agy-sec><div class=agy-sec-head><span class=agy-sec-title>Direct MCP passthrough</span><span class=agy-sec-badge></span></div><div role=group class=agy-mcp-mode-seg></div><p class=agy-hint>"),Gt=e.template("<div class=agy-quota-loading><span>Checking Antigravity quota..."),Wt=e.template('<div class=agy-pop><div class=agy-status><div class=agy-status-main><span class=agy-dot aria-hidden=true></span><span class=agy-status-text></span></div><div class=agy-meta-chips><span class=agy-chip></span></div></div><div class=agy-sec><div class=agy-sec-head><span class=agy-sec-title>Approval mode</span></div><div role=group class=agy-mode-grid></div><p class=agy-hint></p></div><div class=agy-sec><div class=agy-sec-head><span class=agy-sec-title>ACP mode</span><span class=agy-sec-badge></span></div><div role=group class=agy-bridge-seg><button type=button class=agy-bridge-btn><span>Pure ACP</span></button><button type=button class=agy-bridge-btn><span>+ Code Mode</span></button></div><p class=agy-hint></p></div><div class=agy-sec><div class=agy-sec-head><div class=agy-quota-head-left><span class=agy-sec-title>Quota</span></div><button type=button class=agy-quota-refresh aria-label="Refresh Antigravity quota"><span>Refresh</span></button></div><div role=region class=agy-quota-card></div></div><div class=agy-actions>'),Jt=e.template("<div role=alert class=agy-alert><span class=agy-alert-icon aria-hidden=true></span><span class=agy-alert-body>"),Kt=e.template("<span class=agy-check-icon aria-hidden=true>"),Vt=e.template("<button type=button class=agy-seg-btn><span>"),Xt=e.template("<button type=button class=agy-mcp-mode-btn><span>"),Yt=e.template("<span class=agy-mcp-badge data-tone=agy>in agy"),Zt=e.template("<span class=agy-mcp-badge data-tone=skipped>skipped"),ea=e.template("<button type=button class=agy-mcp-btn><span class=agy-mcp-name></span><span class=agy-mcp-tags><span class=agy-mcp-tag>"),ta=e.template("<span class=agy-chip>"),aa=e.template("<div role=alert class=agy-alert data-tone=danger><span class=agy-alert-icon aria-hidden=true></span><span class=agy-alert-body>"),ra=e.template("<p class=agy-hint>No quota buckets returned."),na=e.template("<div class=agy-quota-group><div class=agy-quota-group-name>"),oa=e.template("<div class=agy-quota-row><div class=agy-quota-row-meta><span class=agy-quota-win></span><span class=agy-quota-vals><span class=agy-quota-pct></span></span></div><div role=progressbar aria-valuemin=0 aria-valuemax=100 class=agy-quota-track><div class=agy-quota-fill>"),ia=e.template("<span class=agy-quota-reset>");const sa="antigravity-acp",ct=1e4,la=20,da=10,pe={turbo:"Turbo",auto:"Auto","accept-edits":"Accept edits",default:"Ask",plan:"Plan"},Oe=[{id:"turbo",label:"Turbo",detail:"Runs with --dangerously-skip-permissions and bypasses Auto's terminal sandbox."},{id:"auto",label:"Auto",detail:"Approves edits and shell commands automatically."},{id:"accept-edits",label:"Accept edits",detail:"Approves file edits; prompts before shell commands."},{id:"default",label:"Ask",detail:"Prompts before file edits and shell commands."},{id:"plan",label:"Plan",detail:"Creates a plan before executing changes."}],je=[{id:"off",label:"Off",detail:"Direct MCP passthrough is off (zero OpenCode MCP servers attached to agy acp)."},{id:"manual",label:"Manual",detail:"Selected servers attach directly to agy acp (~20k-token shared eager schema budget; keep to high-frequency servers)."},{id:"dedup",label:"Dedup",detail:"Auto-attaches enabled OpenCode MCPs except those already active in agy (also skips duplicate top-level tools in the oc relay)."},{id:"all",label:"All",detail:"Auto-attaches all enabled OpenCode MCP servers regardless of agy duplicates (~20k-token shared eager schema budget)."}];function re(r){if(r instanceof Error)return r.message;if(typeof r=="string")return r;try{const g=JSON.stringify(r);return g===void 0?String(r):g}catch{return String(r)}}function ca(r){const g=r.trim().toLowerCase();return g==="5h"?"5h":g==="weekly"||g==="7d"||g==="1w"?"Weekly":g==="daily"||g==="1d"||g==="24h"?"Daily":r.trim()||"Limit"}function ua(r){const g=Math.min(100,Math.max(0,Number.isFinite(r)?r:0)),E=Math.round(g*10)/10;return Number.isInteger(E)?`${E}%`:`${E.toFixed(1)}%`}function ga(r,g){if(!r)return null;const E=Date.parse(r);if(!Number.isFinite(E)||E<=0)return null;const H=E-g;if(H<=0)return"resets soon";const T=Math.floor(H/6e4);if(T<1)return"resets in <1m";const R=Math.floor(T/1440),M=Math.floor(T%1440/60),F=T%60;return R>0?M>0?`resets in ${R}d ${M}h`:`resets in ${R}d`:M>0?F>0?`resets in ${M}h ${F}m`:`resets in ${M}h`:`resets in ${F}m`}function pa(r){return r<=da?"critical":r<=la?"low":"ok"}const ba=`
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
`,fa=ge.Plugin.define({setup(r){r.add(ge.Style,ba);const g=()=>r.client.rpc(Ht),E=new Map,H=new Set,T=new Set,R=new Map,M=new Set,F=new Map,ne=new Map,be=new Map,fe=new Map,oe=new Map,[me,Re]=n.createSignal(null),[xe,we]=n.createSignal(!1),[Fe,ie]=n.createSignal(null);let V=null,se=0;const I=t=>{const o=(be.get(t)??0)+1;return be.set(t,o),o},X=t=>{let o=E.get(t);return o||(o=n.createSignal(void 0),E.set(t,o)),o},O=t=>({...t?{location:{directory:t}}:{},signal:r.signal}),D=(t,o,l)=>{if(l!==void 0){const S=fe.get(t)??0;if(l<S)return;fe.set(t,l)}else fe.set(t,be.get(t)??0);const[p,m]=X(t),y=n.untrack(p);H.add(t),R.delete(t),m(o),y?.starting&&!o.starting&&!o.connected&&M.delete(t),o.starting||ne.delete(t),o.starting&&!r.signal.aborted&&n.untrack(()=>Ce(t,void 0))},le=(t,o,l=!1)=>{if(!t||r.signal.aborted)return Promise.resolve();if(!l){if(H.has(t)||T.has(t))return Promise.resolve();const y=R.get(t);if(y!==void 0&&Date.now()-y<ct)return Promise.resolve()}const p=I(t);T.add(t);const m=g().getState({sessionID:t},O(o)).then(y=>{r.signal.aborted||D(t,y,p)}).catch(()=>{R.set(t,Date.now())}).finally(()=>{T.delete(t)});return oe.set(t,m),m.finally(()=>{oe.get(t)===m&&oe.delete(t)}),m},bt=(t,o)=>{if(!t||H.has(t)||T.has(t))return;const l=R.get(t);l!==void 0&&Date.now()-l<ct||queueMicrotask(()=>{n.untrack(()=>le(t,o,!1))})},ft=(t,o)=>{if(!t||r.signal.aborted)return;if(M.has(t)){const p=n.untrack(()=>X(t)[0]());if(p?.connected||p?.starting)return;M.delete(t)}M.add(t);const l=I(t);g().warmSession({sessionID:t},O(o)).then(p=>{r.signal.aborted||(!p.starting&&!p.connected&&M.delete(t),D(t,p,l))}).catch(()=>{M.delete(t)})},Ce=(t,o)=>{if(!t||r.signal.aborted||F.has(t))return;const l=ne.get(t)??0;ne.set(t,l+1);const p=Math.min(1500*Math.pow(2,l),12e3);F.set(t,setTimeout(()=>{if(F.delete(t),r.signal.aborted)return;if(!n.untrack(()=>X(t)[0]())?.starting){ne.delete(t);return}const y=()=>le(t,o,!0),S=oe.get(t);(S?S.then(y,y):y()).finally(()=>{if(r.signal.aborted)return;n.untrack(()=>X(t)[0]())?.starting&&n.untrack(()=>Ce(t,o))})},p))},Le=(t,o=!1)=>{if(r.signal.aborted)return Promise.resolve();if(V&&!o)return V;const l=++se;we(!0),o&&ie(null);const p=g().getUsage({force:o},O(t)).then(m=>{r.signal.aborted||l!==se||(m.ok&&m.snapshot?(Re(m.snapshot),ie(null)):ie(m.error??"Failed to load Antigravity quota."))}).catch(m=>{r.signal.aborted||l!==se||ie(re(m))}).finally(()=>{V===p&&(V=null),!r.signal.aborted&&l===se&&we(!1)});return V=p,p};function mt(t){const o=n.createUniqueId(),[l,p]=n.createSignal(null),[m,y]=n.createSignal(!1),[S,de]=n.createSignal(null),[_,U]=n.createSignal(null),[Ue,Be]=n.createSignal(!1),[yt,j]=n.createSignal(null),[He,ye]=n.createSignal(Date.now()),Q=()=>t.session.id,G=()=>t.session.directory,k=()=>X(Q())[0]();n.createEffect(()=>{const a=Q(),s=G();n.untrack(()=>{le(a,s,!0),Le(s,!1)})}),n.createEffect(()=>{const a=k()?.cooldownUntil;if(!a||a<=Date.now())return;ye(Date.now());const s=setInterval(()=>{const d=Date.now();ye(d),d>=a&&clearInterval(s)},1e3);n.onCleanup(()=>clearInterval(s))}),n.createEffect(()=>{const a=me();if(!a||!a.groups.some(d=>d.buckets.some(q=>!!q.resetAt)))return;ye(Date.now());const s=setInterval(()=>{ye(Date.now())},6e4);n.onCleanup(()=>clearInterval(s))});const Se=()=>k()?.mode??"auto",Y=()=>k()?.codeModeEnabled??!0,vt=()=>Oe.find(a=>a.id===Se())??Oe[1],Z=()=>k()?.mcpPassthroughMode??"manual",ht=()=>je.find(a=>a.id===Z())??je[1],ke=()=>k()?.availableMcpServers??[],Ie=()=>k()?.passthroughMcpServers?.length??0,De=()=>k()?.agyMcpCount??0,$e=()=>{const a=k()?.cooldownUntil;if(!a)return 0;const s=a-He();return s>0?Math.ceil(s/1e3):0},xt=()=>{const a=k();return a?.busy||a?.starting?"busy":$e()>0?"cooldown":a?.lastError?"error":a?.connected?"connected":"idle"},wt=()=>{const a=k();if(a?.busy)return"Running";if(a?.starting)return"Starting...";const s=$e();return s>0?`Cooldown · ${s}s`:a?.lastError?"Error":a?.connected?"Connected":"Standby"},Ct=()=>{const a=yt();if(a)return{tone:"danger",text:a};const s=$e(),d=k();if(s>0)return{tone:"warning",text:`Circuit breaker paused requests for ${s}s after upstream API error${d?.lastError?`: ${d.lastError}`:"."}`};if(d?.lastError)return{tone:"danger",text:d.lastError}},Qe=()=>{const a=k();return a?a.codeModeEnabled?a.relayedToolCount>0?`Code Mode (${a.relayedToolCount})`:"Code Mode":a.relayedToolCount>0?`Pure ACP (+${a.relayedToolCount})`:"Pure ACP":"Code Mode"},St=async a=>{if(l()!==null||Se()===a)return;const s=Q(),d=G();j(null),p(a);const q=I(s);try{const $=await g().setMode({sessionID:s,mode:a},O(d));D(s,$,q)}catch($){j(re($))}finally{p(null)}},Ge=async a=>{if(m()||Y()===a)return;const s=Q(),d=G();j(null),y(!0);const q=I(s);try{const $=await g().setCodeMode({sessionID:s,codeModeEnabled:a},O(d));D(s,$,q),r.toast.show({title:"ACP mode updated",description:a?"Code Mode MCP attached (single 'oc' server, switching reconnects with a plain-text handoff of conversation context)":"Pure ACP — 100% native agy acp, zero bridged MCPs (switching reconnects with a plain-text handoff of conversation context)",variant:"success"})}catch($){j(re($))}finally{y(!1)}},kt=async a=>{if(S()!==null||Z()===a)return;const s=Q(),d=G();j(null),de(a);const q=I(s);try{const $=await g().setMcpPassthroughMode({sessionID:s,mode:a},O(d));D(s,$,q)}catch($){j(re($))}finally{de(null)}},$t=async(a,s)=>{if(_()!==null)return;const d=Q(),q=G();j(null),U(a);const $=I(d);try{const ee=await g().setPassthroughMcp({sessionID:d,serverName:a,enabled:s},O(q));D(d,ee,$)}catch(ee){j(re(ee))}finally{U(null)}},Mt=async()=>{if(Ue())return;const a=Q(),s=G();j(null),Be(!0);try{const d=await g().reloadModels({},O(s));le(a,s,!0),r.toast.show({title:"Antigravity models refreshed",description:`${d.modelCount} models available`,variant:"success"})}catch(d){j(re(d))}finally{Be(!1)}},We=`${o}-mode`,Je=`${o}-mode-hint`,Ke=`${o}-bridge`,Me=`${o}-bridge-hint`,Ae=`${o}-mcp`,Pe=`${o}-mcp-hint`,Ve=`${o}-quota`,At=()=>me()?.planTier??k()?.planTier??null;return(()=>{var a=Wt(),s=a.firstChild,d=s.firstChild,q=d.firstChild,$=q.nextSibling,ee=d.nextSibling,Xe=ee.firstChild,_e=s.nextSibling,Ye=_e.firstChild,Pt=Ye.firstChild,qe=Ye.nextSibling,Ze=qe.nextSibling,et=_e.nextSibling,tt=et.firstChild,at=tt.firstChild,_t=at.nextSibling,Ee=tt.nextSibling,W=Ee.firstChild,qt=W.firstChild,te=W.nextSibling,Et=te.firstChild,rt=Ee.nextSibling,ze=et.nextSibling,nt=ze.firstChild,Te=nt.firstChild,zt=Te.firstChild,ve=Te.nextSibling,Tt=ve.firstChild,he=nt.nextSibling,Ot=ze.nextSibling;return e.insert($,wt),e.insert(ee,e.createComponent(n.Show,{get when(){return k()?.sandboxEnabled},get children(){return It()}}),Xe),e.insert(Xe,Qe),e.insert(a,e.createComponent(n.Show,{get when(){return Ct()},children:i=>(()=>{var c=Jt(),x=c.firstChild,h=x.nextSibling;return e.insert(x,e.createComponent(r.ui.Icon,{get name(){return i().tone==="warning"?"warning":"circle-exclamation"},size:"small"})),e.insert(h,()=>i().text),e.effect(v=>{var b=i().tone,f=i().text;return b!==v.e&&e.setAttribute(c,"data-tone",v.e=b),f!==v.t&&e.setAttribute(c,"title",v.t=f),v},{e:void 0,t:void 0}),c})()}),_e),e.setAttribute(Pt,"id",We),e.setAttribute(qe,"aria-labelledby",We),e.insert(qe,e.createComponent(n.For,{each:Oe,children:i=>{const c=()=>Se()===i.id,x=()=>l()===i.id;return(()=>{var h=Vt(),v=h.firstChild;return h.$$click=()=>{St(i.id)},e.setAttribute(h,"aria-describedby",Je),e.insert(v,()=>i.label),e.insert(h,e.createComponent(n.Show,{get when(){return!x()},get fallback(){return e.createComponent(r.ui.Loader,{size:"small"})},get children(){return e.createComponent(n.Show,{get when(){return c()},get children(){var b=Kt();return e.insert(b,e.createComponent(r.ui.Icon,{name:"check-small",size:"small"})),b}})}}),null),e.effect(b=>{var f=i.id,u=c(),B=l()!==null;return f!==b.e&&e.setAttribute(h,"data-mode",b.e=f),u!==b.t&&e.setAttribute(h,"aria-pressed",b.t=u),B!==b.a&&(h.disabled=b.a=B),b},{e:void 0,t:void 0,a:void 0}),h})()}})),e.setAttribute(Ze,"id",Je),e.insert(Ze,()=>vt().detail),e.setAttribute(at,"id",Ke),e.insert(_t,Qe),e.setAttribute(Ee,"aria-labelledby",Ke),W.$$click=()=>{Ge(!1)},e.setAttribute(W,"aria-describedby",Me),e.insert(W,e.createComponent(n.Show,{get when(){return e.memo(()=>!!m())()&&Y()},get children(){return e.createComponent(r.ui.Loader,{size:"small"})}}),qt),te.$$click=()=>{Ge(!0)},e.setAttribute(te,"aria-describedby",Me),e.insert(te,e.createComponent(n.Show,{get when(){return e.memo(()=>!!m())()&&!Y()},get children(){return e.createComponent(r.ui.Loader,{size:"small"})}}),Et),e.setAttribute(rt,"id",Me),e.insert(rt,()=>Y()?"Code Mode default: attaches only the single 'oc' Code Mode MCP server (zero prompt injection; switching reconnects with a plain-text handoff of conversation context).":"Pure ACP opt-out: mcpServers [], zero bridged MCPs, 100% native agy acp (switching reconnects with a plain-text handoff of conversation context)."),e.insert(a,e.createComponent(n.Show,{get when(){return ke().length>0||Z()!=="manual"},get children(){var i=Qt(),c=i.firstChild,x=c.firstChild,h=x.nextSibling,v=c.nextSibling,b=v.nextSibling;return e.setAttribute(x,"id",Ae),e.insert(h,(()=>{var f=e.memo(()=>Z()==="off");return()=>f()?"Off":e.memo(()=>Ie()>0)()?`${Ie()} active`:"None"})(),null),e.insert(h,(()=>{var f=e.memo(()=>De()>0);return()=>f()?` · ${De()} in agy`:""})(),null),e.setAttribute(v,"aria-labelledby",Ae),e.insert(v,e.createComponent(n.For,{each:je,children:f=>{const u=()=>Z()===f.id,B=()=>S()===f.id;return(()=>{var A=Xt(),P=A.firstChild;return A.$$click=()=>{kt(f.id)},e.setAttribute(A,"aria-describedby",Pe),e.insert(A,e.createComponent(n.Show,{get when(){return B()},get children(){return e.createComponent(r.ui.Loader,{size:"small"})}}),P),e.insert(P,()=>f.label),e.effect(z=>{var L=u(),N=S()!==null||_()!==null;return L!==z.e&&e.setAttribute(A,"aria-pressed",z.e=L),N!==z.t&&(A.disabled=z.t=N),z},{e:void 0,t:void 0}),A})()}})),e.insert(i,e.createComponent(n.Show,{get when(){return ke().length>0},get children(){var f=Dt();return e.setAttribute(f,"aria-labelledby",Ae),e.insert(f,e.createComponent(n.For,{get each(){return ke()},children:u=>{const B=()=>_()===u.name,A=()=>u.duplicateOf?`Already active in agy as "${u.duplicateOf.agyName}" (matched by ${u.duplicateOf.matchBy}, ${u.duplicateOf.source})`:void 0;return(()=>{var P=ea(),z=P.firstChild,L=z.nextSibling,N=L.firstChild;return P.$$click=()=>{$t(u.name,!u.enabled)},e.setAttribute(P,"aria-describedby",Pe),e.insert(z,()=>u.name),e.insert(L,e.createComponent(n.Show,{get when(){return u.duplicateOf},get children(){var w=Yt();return e.effect(()=>e.setAttribute(w,"title",A())),w}}),N),e.insert(L,e.createComponent(n.Show,{get when(){return u.skippedByDedup},get children(){var w=Zt();return e.effect(()=>e.setAttribute(w,"title",A())),w}}),N),e.insert(N,e.createComponent(n.Show,{get when(){return!B()},get fallback(){return e.createComponent(r.ui.Loader,{size:"small"})},get children(){return e.memo(()=>!!u.disabled)()?"disabled":e.memo(()=>!!u.skippedByDedup)()?u.type:e.memo(()=>!!u.enabled)()?`${u.type} · ON`:u.type}})),e.effect(w=>{var ae=u.enabled,ce=A(),C=u.disabled||Z()!=="manual"||_()!==null||S()!==null;return ae!==w.e&&e.setAttribute(P,"aria-pressed",w.e=ae),ce!==w.t&&e.setAttribute(P,"title",w.t=ce),C!==w.a&&(P.disabled=w.a=C),w},{e:void 0,t:void 0,a:void 0}),P})()}})),f}}),b),e.setAttribute(b,"id",Pe),e.insert(b,()=>ht().detail),i}}),ze),e.setAttribute(zt,"id",Ve),e.insert(Te,e.createComponent(n.Show,{get when(){return At()},children:i=>(()=>{var c=ta();return e.insert(c,i),c})()}),null),ve.$$click=()=>{Le(G(),!0)},e.insert(ve,e.createComponent(n.Show,{get when(){return xe()},get fallback(){return e.createComponent(r.ui.Icon,{name:"refresh",size:"small"})},get children(){return e.createComponent(r.ui.Loader,{size:"small"})}}),Tt),e.setAttribute(he,"aria-labelledby",Ve),e.insert(he,e.createComponent(n.Show,{get when(){return e.memo(()=>!!(xe()&&!me()))()&&!Fe()},get children(){var i=Gt(),c=i.firstChild;return e.insert(i,e.createComponent(r.ui.Loader,{size:"small"}),c),i}}),null),e.insert(he,e.createComponent(n.Show,{get when(){return Fe()},children:i=>(()=>{var c=aa(),x=c.firstChild,h=x.nextSibling;return e.insert(x,e.createComponent(r.ui.Icon,{name:"circle-exclamation",size:"small"})),e.insert(h,i),e.effect(()=>e.setAttribute(c,"title",i())),c})()}),null),e.insert(he,e.createComponent(n.Show,{get when(){return me()},children:i=>e.createComponent(n.Show,{get when(){return i().groups.length>0},get fallback(){return ra()},get children(){return e.createComponent(n.For,{get each(){return i().groups},children:c=>(()=>{var x=na(),h=x.firstChild;return e.insert(h,()=>c.name),e.insert(x,e.createComponent(n.For,{get each(){return c.buckets},children:v=>{const b=()=>ca(v.window),f=()=>ua(v.remainingPercent),u=()=>pa(v.remainingPercent),B=()=>ga(v.resetAt,He()),A=()=>`${Math.max(0,Math.min(100,v.remainingPercent))}%`;return(()=>{var P=oa(),z=P.firstChild,L=z.firstChild,N=L.nextSibling,w=N.firstChild,ae=z.nextSibling,ce=ae.firstChild;return e.insert(L,b),e.insert(w,f),e.insert(N,e.createComponent(n.Show,{get when(){return B()},children:C=>(()=>{var ue=ia();return e.insert(ue,()=>`· ${C()}`),ue})()}),null),e.effect(C=>{var ue=u(),ot=`${c.name} ${b()} remaining`,it=Math.round(v.remainingPercent),st=u(),lt=A();return ue!==C.e&&e.setAttribute(w,"data-tone",C.e=ue),ot!==C.t&&e.setAttribute(ae,"aria-label",C.t=ot),it!==C.a&&e.setAttribute(ae,"aria-valuenow",C.a=it),st!==C.o&&e.setAttribute(ce,"data-tone",C.o=st),lt!==C.i&&e.setStyleProperty(ce,"width",C.i=lt),C},{e:void 0,t:void 0,a:void 0,o:void 0,i:void 0}),P})()}}),null),x})()})}})}),null),e.insert(Ot,e.createComponent(r.ui.Button,{size:"small",variant:"neutral",icon:"refresh",get busy(){return Ue()},class:"agy-action-btn",onClick:()=>{Mt()},get children(){return`Models (${k()?.modelCount??9})`}})),e.effect(i=>{var c=xt(),x=!Y(),h=m(),v=Y(),b=m(),f=xe();return c!==i.e&&e.setAttribute(q,"data-state",i.e=c),x!==i.t&&e.setAttribute(W,"aria-pressed",i.t=x),h!==i.a&&(W.disabled=i.a=h),v!==i.o&&e.setAttribute(te,"aria-pressed",i.o=v),b!==i.i&&(te.disabled=i.i=b),f!==i.n&&(ve.disabled=i.n=f),i},{e:void 0,t:void 0,a:void 0,o:void 0,i:void 0,n:void 0}),a})()}r.add(ge.ComposerPill,{id:"controls",order:-10,show(t){if(t.screen.composer.model()?.providerID!==sa)return;const l=t.session.id,p=t.session.directory,[m]=n.untrack(()=>X(l));bt(l,p),n.untrack(()=>ft(l,p));const y=m(),S=y?.mode??"auto",de=!!(y?.cooldownUntil&&y.cooldownUntil>Date.now());y?.starting&&n.untrack(()=>Ce(l,p));let _=`ACP · ${pe[S]}`,U;return y?.busy?(_=`ACP · ${pe[S]} · Running`,U="success"):y?.starting?_=`ACP · ${pe[S]} · Starting...`:de?(_="ACP · Cooldown",U="warning"):y?.lastError?(_=`ACP · ${pe[S]} · Error`,U="danger"):y?.connected&&(_=`ACP · ${pe[S]} · Connected`,U="success"),{icon:"brain",label:_,title:"Antigravity ACP",tone:U}},menu:t=>mt(t)});const Ne=()=>{const t=r.sessions.current();if(!t)return;const o=t.directory??t.location?.directory;return{sessionID:t.id,directory:o}};return r.add(ge.Command,()=>({id:"reset",title:"Antigravity ACP: Reset Session",section:"session",slash:{name:"agy-reset"},run:async()=>{const t=Ne();if(!t)return;const o=I(t.sessionID),l=await g().resetSession({sessionID:t.sessionID},O(t.directory));D(t.sessionID,l,o),r.toast.show({title:"Antigravity ACP session reset",variant:"success"})}})),r.add(ge.Command,()=>({id:"reload",title:"Antigravity ACP: Reload Models",section:"model",slash:{name:"agy-reload"},run:async()=>{const t=Ne(),o=await g().reloadModels({},O(t?.directory));t&&le(t.sessionID,t.directory,!0),r.toast.show({title:"Antigravity models refreshed",description:`${o.modelCount} models available`,variant:"success"})}})),()=>{E.clear(),H.clear(),T.clear(),R.clear(),M.clear(),be.clear(),fe.clear(),oe.clear();for(const t of F.values())clearTimeout(t);F.clear(),ne.clear(),V=null,se+=1,Re(null),ie(null),we(!1)}}});e.delegateEvents(["click"]);exports.default=fa;
