"use strict";Object.defineProperties(exports,{__esModule:{value:!0},[Symbol.toStringTag]:{value:"Module"}});const e=require("solid-js/web"),n=require("solid-js"),pe=require("@opencode/plugin/gui"),Rt=require("@opencode/plugin/rpc"),dt={type:"object",properties:{sessionID:{type:"string"}},required:["sessionID"],additionalProperties:!1},ut=["turbo","auto","accept-edits","default","plan"],gt=["off","manual","dedup","all"],jt={type:"object",properties:{agyName:{type:"string"},matchBy:{type:"string",enum:["name","url","command"]},source:{type:"string",enum:["global","workspace","plugin"]}},required:["agyName","matchBy","source"],additionalProperties:!1},Ft={type:"object",properties:{name:{type:"string"},type:{type:"string",enum:["local","remote"]},disabled:{type:"boolean"},enabled:{type:"boolean"},duplicateOf:jt,skippedByDedup:{type:"boolean"},authRequired:{type:"boolean"}},required:["name","type","disabled","enabled"],additionalProperties:!1},Y={anyOf:[{type:"string"},{type:"null"}]},pt={anyOf:[{type:"number"},{type:"null"}]},Lt={type:"object",properties:{id:{type:"string"},name:{type:"string"},window:{type:"string"},windowSeconds:pt,remainingFraction:{type:"number"},remainingPercent:{type:"number"},usedPercent:{type:"number"},resetAt:Y},required:["id","name","window","windowSeconds","remainingFraction","remainingPercent","usedPercent","resetAt"],additionalProperties:!1},Nt={type:"object",properties:{name:{type:"string"},description:Y,buckets:{type:"array",items:Lt}},required:["name","description","buckets"],additionalProperties:!1},Ut={type:"object",properties:{fetchedAt:{type:"number"},planTier:Y,groups:{type:"array",items:Nt}},required:["fetchedAt","planTier","groups"],additionalProperties:!1},Bt={type:"object",properties:{ok:{type:"boolean"},snapshot:{anyOf:[Ut,{type:"null"}]},error:Y,cached:{type:"boolean"}},required:["ok","snapshot","error","cached"],additionalProperties:!1},X={type:"object",properties:{sessionID:{type:"string"},mode:{type:"string",enum:ut},codeModeEnabled:{type:"boolean"},starting:{type:"boolean"},acpSessionId:Y,connected:{type:"boolean"},busy:{type:"boolean"},modelCount:{type:"number"},relayedToolCount:{type:"number"},lastError:Y,cooldownUntil:pt,sandboxEnabled:{type:"boolean"},extraDirs:{type:"array",items:{type:"string"}},mcpPassthroughMode:{type:"string",enum:gt},agyMcpCount:{type:"number"},passthroughMcpServers:{type:"array",items:{type:"string"}},availableMcpServers:{type:"array",items:Ft},planTier:Y},required:["sessionID","mode","codeModeEnabled","starting","acpSessionId","connected","busy","modelCount","relayedToolCount","lastError","cooldownUntil","sandboxEnabled","extraDirs","mcpPassthroughMode","agyMcpCount","passthroughMcpServers","availableMcpServers","planTier"],additionalProperties:!1},Ht=Rt.Rpc.define({id:"antigravity-acp",methods:{getState:{input:dt,output:X},setMode:{input:{type:"object",properties:{sessionID:{type:"string"},mode:{type:"string",enum:ut}},required:["sessionID","mode"],additionalProperties:!1},output:X},setCodeMode:{input:{type:"object",properties:{sessionID:{type:"string"},codeModeEnabled:{type:"boolean"}},required:["sessionID","codeModeEnabled"],additionalProperties:!1},output:X},setPassthroughMcp:{input:{type:"object",properties:{sessionID:{type:"string"},serverName:{type:"string"},enabled:{type:"boolean"}},required:["sessionID","serverName","enabled"],additionalProperties:!1},output:X},setMcpPassthroughMode:{input:{type:"object",properties:{sessionID:{type:"string"},mode:{type:"string",enum:gt}},required:["sessionID","mode"],additionalProperties:!1},output:X},resetSession:{input:dt,output:X},warmSession:{input:{type:"object",properties:{sessionID:{type:"string"}},additionalProperties:!1},output:X},reloadModels:{input:{type:"object",properties:{},additionalProperties:!1},output:{type:"object",properties:{modelCount:{type:"number"}},required:["modelCount"],additionalProperties:!1}},getUsage:{input:{type:"object",properties:{force:{type:"boolean"}},additionalProperties:!1},output:Bt}},events:{}});var It=e.template("<span class=agy-chip>Sandbox"),Dt=e.template("<div role=group class=agy-mcp-list>"),Qt=e.template("<div class=agy-sec><div class=agy-sec-head><span class=agy-sec-title>Direct MCP passthrough</span><span class=agy-sec-badge></span></div><div role=group class=agy-mcp-mode-seg></div><p class=agy-hint>"),Gt=e.template("<div class=agy-quota-loading><span>Checking Antigravity quota..."),Wt=e.template('<div class=agy-pop><div class=agy-status><div class=agy-status-main><span class=agy-dot aria-hidden=true></span><span class=agy-status-text></span></div><div class=agy-meta-chips><span class=agy-chip></span></div></div><div class=agy-sec><div class=agy-sec-head><span class=agy-sec-title>Approval mode</span></div><div role=group class=agy-mode-grid></div><p class=agy-hint></p></div><div class=agy-sec><div class=agy-sec-head><span class=agy-sec-title>ACP mode</span><span class=agy-sec-badge></span></div><div role=group class=agy-bridge-seg><button type=button class=agy-bridge-btn><span>Pure ACP</span></button><button type=button class=agy-bridge-btn><span>+ Code Mode</span></button></div><p class=agy-hint></p></div><div class=agy-sec><div class=agy-sec-head><div class=agy-quota-head-left><span class=agy-sec-title>Quota</span></div><button type=button class=agy-quota-refresh aria-label="Refresh Antigravity quota"><span>Refresh</span></button></div><div role=region class=agy-quota-card></div></div><div class=agy-actions>'),Jt=e.template("<div role=alert class=agy-alert><span class=agy-alert-icon aria-hidden=true></span><span class=agy-alert-body>"),Kt=e.template("<span class=agy-check-icon aria-hidden=true>"),Vt=e.template("<button type=button class=agy-seg-btn><span>"),Xt=e.template("<button type=button class=agy-mcp-mode-btn><span>"),Yt=e.template("<span class=agy-mcp-badge data-tone=auth>auth required"),Zt=e.template("<span class=agy-mcp-badge data-tone=agy>in agy"),ea=e.template("<span class=agy-mcp-badge data-tone=skipped>skipped"),ta=e.template("<button type=button class=agy-mcp-btn><span class=agy-mcp-name></span><span class=agy-mcp-tags><span class=agy-mcp-tag>"),aa=e.template("<span class=agy-chip>"),ra=e.template("<div role=alert class=agy-alert data-tone=danger><span class=agy-alert-icon aria-hidden=true></span><span class=agy-alert-body>"),na=e.template("<p class=agy-hint>No quota buckets returned."),oa=e.template("<div class=agy-quota-group><div class=agy-quota-group-name>"),ia=e.template("<div class=agy-quota-row><div class=agy-quota-row-meta><span class=agy-quota-win></span><span class=agy-quota-vals><span class=agy-quota-pct></span></span></div><div role=progressbar aria-valuemin=0 aria-valuemax=100 class=agy-quota-track><div class=agy-quota-fill>"),sa=e.template("<span class=agy-quota-reset>");const la="antigravity-acp",ct=1e4,da=20,ca=10,be={turbo:"Turbo",auto:"Auto","accept-edits":"Accept edits",default:"Ask",plan:"Plan"},Re=[{id:"turbo",label:"Turbo",detail:"Runs with --dangerously-skip-permissions and bypasses Auto's terminal sandbox."},{id:"auto",label:"Auto",detail:"Approves edits and shell commands automatically."},{id:"accept-edits",label:"Accept edits",detail:"Approves file edits; prompts before shell commands."},{id:"default",label:"Ask",detail:"Prompts before file edits and shell commands."},{id:"plan",label:"Plan",detail:"Creates a plan before executing changes."}],je=[{id:"off",label:"Off",detail:"Direct MCP passthrough is off (zero OpenCode MCP servers attached to agy acp)."},{id:"manual",label:"Manual",detail:"Selected servers attach directly to agy acp (~20k-token shared eager schema budget; keep to high-frequency servers)."},{id:"dedup",label:"Dedup",detail:"Auto-attaches enabled OpenCode MCPs except those already active in agy (also skips duplicate top-level tools in the oc relay)."},{id:"all",label:"All",detail:"Auto-attaches all enabled OpenCode MCP servers regardless of agy duplicates (~20k-token shared eager schema budget)."}];function oe(r){if(r instanceof Error)return r.message;if(typeof r=="string")return r;try{const g=JSON.stringify(r);return g===void 0?String(r):g}catch{return String(r)}}function ua(r){const g=r.trim().toLowerCase();return g==="5h"?"5h":g==="weekly"||g==="7d"||g==="1w"?"Weekly":g==="daily"||g==="1d"||g==="24h"?"Daily":r.trim()||"Limit"}function ga(r){const g=Math.min(100,Math.max(0,Number.isFinite(r)?r:0)),E=Math.round(g*10)/10;return Number.isInteger(E)?`${E}%`:`${E.toFixed(1)}%`}function pa(r,g){if(!r)return null;const E=Date.parse(r);if(!Number.isFinite(E)||E<=0)return null;const D=E-g;if(D<=0)return"resets soon";const z=Math.floor(D/6e4);if(z<1)return"resets in <1m";const j=Math.floor(z/1440),A=Math.floor(z%1440/60),F=z%60;return j>0?A>0?`resets in ${j}d ${A}h`:`resets in ${j}d`:A>0?F>0?`resets in ${A}h ${F}m`:`resets in ${A}h`:`resets in ${F}m`}function ba(r){return r<=ca?"critical":r<=da?"low":"ok"}const fa=`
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
`,ma=pe.Plugin.define({setup(r){r.add(pe.Style,fa);const g=()=>r.client.rpc(Ht),E=new Map,D=new Set,z=new Set,j=new Map,A=new Set,F=new Map,ie=new Map,fe=new Map,me=new Map,se=new Map,[ye,Fe]=n.createSignal(null),[we,Ce]=n.createSignal(!1),[Le,le]=n.createSignal(null);let Z=null,de=0;const Q=t=>{const o=(fe.get(t)??0)+1;return fe.set(t,o),o},ee=t=>{let o=E.get(t);return o||(o=n.createSignal(void 0),E.set(t,o)),o},T=t=>({...t?{location:{directory:t}}:{},signal:r.signal}),G=(t,o,l)=>{if(l!==void 0){const k=me.get(t)??0;if(l<k)return;me.set(t,l)}else me.set(t,fe.get(t)??0);const[p,m]=ee(t),y=n.untrack(p);D.add(t),j.delete(t),m(o),y?.starting&&!o.starting&&!o.connected&&A.delete(t),o.starting||ie.delete(t),o.starting&&!r.signal.aborted&&n.untrack(()=>Se(t,void 0))},ce=(t,o,l=!1)=>{if(!t||r.signal.aborted)return Promise.resolve();if(!l){if(D.has(t)||z.has(t))return Promise.resolve();const y=j.get(t);if(y!==void 0&&Date.now()-y<ct)return Promise.resolve()}const p=Q(t);z.add(t);const m=g().getState({sessionID:t},T(o)).then(y=>{r.signal.aborted||G(t,y,p)}).catch(()=>{j.set(t,Date.now())}).finally(()=>{z.delete(t)});return se.set(t,m),m.finally(()=>{se.get(t)===m&&se.delete(t)}),m},bt=(t,o)=>{if(!t||D.has(t)||z.has(t))return;const l=j.get(t);l!==void 0&&Date.now()-l<ct||queueMicrotask(()=>{n.untrack(()=>ce(t,o,!1))})},ft=(t,o)=>{if(!t||r.signal.aborted)return;if(A.has(t)){const p=n.untrack(()=>ee(t)[0]());if(p?.connected||p?.starting)return;A.delete(t)}A.add(t);const l=Q(t);g().warmSession({sessionID:t},T(o)).then(p=>{r.signal.aborted||(!p.starting&&!p.connected&&A.delete(t),G(t,p,l))}).catch(()=>{A.delete(t)})},Se=(t,o)=>{if(!t||r.signal.aborted||F.has(t))return;const l=ie.get(t)??0;ie.set(t,l+1);const p=Math.min(1500*Math.pow(2,l),12e3);F.set(t,setTimeout(()=>{if(F.delete(t),r.signal.aborted)return;if(!n.untrack(()=>ee(t)[0]())?.starting){ie.delete(t);return}const y=()=>ce(t,o,!0),k=se.get(t);(k?k.then(y,y):y()).finally(()=>{if(r.signal.aborted)return;n.untrack(()=>ee(t)[0]())?.starting&&n.untrack(()=>Se(t,o))})},p))},Ne=(t,o=!1)=>{if(r.signal.aborted)return Promise.resolve();if(Z&&!o)return Z;const l=++de;Ce(!0),o&&le(null);const p=g().getUsage({force:o},T(t)).then(m=>{r.signal.aborted||l!==de||(m.ok&&m.snapshot?(Fe(m.snapshot),le(null)):le(m.error??"Failed to load Antigravity quota."))}).catch(m=>{r.signal.aborted||l!==de||le(oe(m))}).finally(()=>{Z===p&&(Z=null),!r.signal.aborted&&l===de&&Ce(!1)});return Z=p,p};function mt(t){const o=n.createUniqueId(),[l,p]=n.createSignal(null),[m,y]=n.createSignal(!1),[k,ue]=n.createSignal(null),[_,L]=n.createSignal(null),[Be,He]=n.createSignal(!1),[yt,O]=n.createSignal(null),[Ie,ve]=n.createSignal(Date.now()),W=()=>t.session.id,J=()=>t.session.directory,$=()=>ee(W())[0]();n.createEffect(()=>{const a=W(),s=J();n.untrack(()=>{ce(a,s,!0),Ne(s,!1)})}),n.createEffect(()=>{const a=$()?.cooldownUntil;if(!a||a<=Date.now())return;ve(Date.now());const s=setInterval(()=>{const c=Date.now();ve(c),c>=a&&clearInterval(s)},1e3);n.onCleanup(()=>clearInterval(s))}),n.createEffect(()=>{const a=ye();if(!a||!a.groups.some(c=>c.buckets.some(q=>!!q.resetAt)))return;ve(Date.now());const s=setInterval(()=>{ve(Date.now())},6e4);n.onCleanup(()=>clearInterval(s))});const ke=()=>$()?.mode??"auto",te=()=>$()?.codeModeEnabled??!0,vt=()=>Re.find(a=>a.id===ke())??Re[1],ae=()=>$()?.mcpPassthroughMode??"manual",ht=()=>je.find(a=>a.id===ae())??je[1],$e=()=>$()?.availableMcpServers??[],De=()=>$()?.passthroughMcpServers?.length??0,Qe=()=>$()?.agyMcpCount??0,Me=()=>{const a=$()?.cooldownUntil;if(!a)return 0;const s=a-Ie();return s>0?Math.ceil(s/1e3):0},xt=()=>{const a=$();return a?.busy||a?.starting?"busy":Me()>0?"cooldown":a?.lastError?"error":a?.connected?"connected":"idle"},wt=()=>{const a=$();if(a?.busy)return"Running";if(a?.starting)return"Starting...";const s=Me();return s>0?`Cooldown · ${s}s`:a?.lastError?"Error":a?.connected?"Connected":"Standby"},Ct=()=>{const a=yt();if(a)return{tone:"danger",text:a};const s=Me(),c=$();if(s>0)return{tone:"warning",text:`Circuit breaker paused requests for ${s}s after upstream API error${c?.lastError?`: ${c.lastError}`:"."}`};if(c?.lastError)return{tone:"danger",text:c.lastError}},Ge=()=>{const a=$();return a?a.codeModeEnabled?a.relayedToolCount>0?`Code Mode (${a.relayedToolCount})`:"Code Mode":a.relayedToolCount>0?`Pure ACP (+${a.relayedToolCount})`:"Pure ACP":"Code Mode"},St=async a=>{if(l()!==null||ke()===a)return;const s=W(),c=J();O(null),p(a);const q=Q(s);try{const M=await g().setMode({sessionID:s,mode:a},T(c));G(s,M,q)}catch(M){O(oe(M))}finally{p(null)}},We=async a=>{if(m()||te()===a)return;const s=W(),c=J();O(null),y(!0);const q=Q(s);try{const M=await g().setCodeMode({sessionID:s,codeModeEnabled:a},T(c));G(s,M,q),r.toast.show({title:"ACP mode updated",description:a?"Code Mode MCP attached (single 'oc' server, switching reconnects with a plain-text handoff of conversation context)":"Pure ACP — 100% native agy acp, zero bridged MCPs (switching reconnects with a plain-text handoff of conversation context)",variant:"success"})}catch(M){O(oe(M))}finally{y(!1)}},kt=async a=>{if(k()!==null||ae()===a)return;const s=W(),c=J();O(null),ue(a);const q=Q(s);try{const M=await g().setMcpPassthroughMode({sessionID:s,mode:a},T(c));G(s,M,q)}catch(M){O(oe(M))}finally{ue(null)}},$t=async(a,s)=>{if(_()!==null)return;const c=W(),q=J();O(null),L(a);const M=Q(c);try{const re=await g().setPassthroughMcp({sessionID:c,serverName:a,enabled:s},T(q));G(c,re,M)}catch(re){O(oe(re))}finally{L(null)}},Mt=async()=>{if(Be())return;const a=W(),s=J();O(null),He(!0);try{const c=await g().reloadModels({},T(s));ce(a,s,!0),r.toast.show({title:"Antigravity models refreshed",description:`${c.modelCount} models available`,variant:"success"})}catch(c){O(oe(c))}finally{He(!1)}},Je=`${o}-mode`,Ke=`${o}-mode-hint`,Ve=`${o}-bridge`,Ae=`${o}-bridge-hint`,Pe=`${o}-mcp`,_e=`${o}-mcp-hint`,Xe=`${o}-quota`,At=()=>ye()?.planTier??$()?.planTier??null;return(()=>{var a=Wt(),s=a.firstChild,c=s.firstChild,q=c.firstChild,M=q.nextSibling,re=c.nextSibling,Ye=re.firstChild,qe=s.nextSibling,Ze=qe.firstChild,Pt=Ze.firstChild,Ee=Ze.nextSibling,et=Ee.nextSibling,tt=qe.nextSibling,at=tt.firstChild,rt=at.firstChild,_t=rt.nextSibling,ze=at.nextSibling,K=ze.firstChild,qt=K.firstChild,ne=K.nextSibling,Et=ne.firstChild,nt=ze.nextSibling,Te=tt.nextSibling,ot=Te.firstChild,Oe=ot.firstChild,zt=Oe.firstChild,he=Oe.nextSibling,Tt=he.firstChild,xe=ot.nextSibling,Ot=Te.nextSibling;return e.insert(M,wt),e.insert(re,e.createComponent(n.Show,{get when(){return $()?.sandboxEnabled},get children(){return It()}}),Ye),e.insert(Ye,Ge),e.insert(a,e.createComponent(n.Show,{get when(){return Ct()},children:i=>(()=>{var u=Jt(),w=u.firstChild,h=w.nextSibling;return e.insert(w,e.createComponent(r.ui.Icon,{get name(){return i().tone==="warning"?"warning":"circle-exclamation"},size:"small"})),e.insert(h,()=>i().text),e.effect(v=>{var b=i().tone,f=i().text;return b!==v.e&&e.setAttribute(u,"data-tone",v.e=b),f!==v.t&&e.setAttribute(u,"title",v.t=f),v},{e:void 0,t:void 0}),u})()}),qe),e.setAttribute(Pt,"id",Je),e.setAttribute(Ee,"aria-labelledby",Je),e.insert(Ee,e.createComponent(n.For,{each:Re,children:i=>{const u=()=>ke()===i.id,w=()=>l()===i.id;return(()=>{var h=Vt(),v=h.firstChild;return h.$$click=()=>{St(i.id)},e.setAttribute(h,"aria-describedby",Ke),e.insert(v,()=>i.label),e.insert(h,e.createComponent(n.Show,{get when(){return!w()},get fallback(){return e.createComponent(r.ui.Loader,{size:"small"})},get children(){return e.createComponent(n.Show,{get when(){return u()},get children(){var b=Kt();return e.insert(b,e.createComponent(r.ui.Icon,{name:"check-small",size:"small"})),b}})}}),null),e.effect(b=>{var f=i.id,d=u(),N=l()!==null;return f!==b.e&&e.setAttribute(h,"data-mode",b.e=f),d!==b.t&&e.setAttribute(h,"aria-pressed",b.t=d),N!==b.a&&(h.disabled=b.a=N),b},{e:void 0,t:void 0,a:void 0}),h})()}})),e.setAttribute(et,"id",Ke),e.insert(et,()=>vt().detail),e.setAttribute(rt,"id",Ve),e.insert(_t,Ge),e.setAttribute(ze,"aria-labelledby",Ve),K.$$click=()=>{We(!1)},e.setAttribute(K,"aria-describedby",Ae),e.insert(K,e.createComponent(n.Show,{get when(){return e.memo(()=>!!m())()&&te()},get children(){return e.createComponent(r.ui.Loader,{size:"small"})}}),qt),ne.$$click=()=>{We(!0)},e.setAttribute(ne,"aria-describedby",Ae),e.insert(ne,e.createComponent(n.Show,{get when(){return e.memo(()=>!!m())()&&!te()},get children(){return e.createComponent(r.ui.Loader,{size:"small"})}}),Et),e.setAttribute(nt,"id",Ae),e.insert(nt,()=>te()?"Code Mode default: attaches only the single 'oc' Code Mode MCP server (zero prompt injection; switching reconnects with a plain-text handoff of conversation context).":"Pure ACP opt-out: mcpServers [], zero bridged MCPs, 100% native agy acp (switching reconnects with a plain-text handoff of conversation context)."),e.insert(a,e.createComponent(n.Show,{get when(){return $e().length>0||ae()!=="manual"},get children(){var i=Qt(),u=i.firstChild,w=u.firstChild,h=w.nextSibling,v=u.nextSibling,b=v.nextSibling;return e.setAttribute(w,"id",Pe),e.insert(h,(()=>{var f=e.memo(()=>ae()==="off");return()=>f()?"Off":e.memo(()=>De()>0)()?`${De()} active`:"None"})(),null),e.insert(h,(()=>{var f=e.memo(()=>Qe()>0);return()=>f()?` · ${Qe()} in agy`:""})(),null),e.setAttribute(v,"aria-labelledby",Pe),e.insert(v,e.createComponent(n.For,{each:je,children:f=>{const d=()=>ae()===f.id,N=()=>k()===f.id;return(()=>{var P=Xt(),U=P.firstChild;return P.$$click=()=>{kt(f.id)},e.setAttribute(P,"aria-describedby",_e),e.insert(P,e.createComponent(n.Show,{get when(){return N()},get children(){return e.createComponent(r.ui.Loader,{size:"small"})}}),U),e.insert(U,()=>f.label),e.effect(R=>{var C=d(),B=k()!==null||_()!==null;return C!==R.e&&e.setAttribute(P,"aria-pressed",R.e=C),B!==R.t&&(P.disabled=R.t=B),R},{e:void 0,t:void 0}),P})()}})),e.insert(i,e.createComponent(n.Show,{get when(){return $e().length>0},get children(){var f=Dt();return e.setAttribute(f,"aria-labelledby",Pe),e.insert(f,e.createComponent(n.For,{get each(){return $e()},children:d=>{const N=()=>_()===d.name,P=()=>d.duplicateOf?`Already active in agy as "${d.duplicateOf.agyName}" (matched by ${d.duplicateOf.matchBy}, ${d.duplicateOf.source})`:void 0,U=()=>d.authRequired?"Upstream returned 401: OpenCode OAuth tokens cannot be forwarded directly to agy. Use Code Mode or sign in via agy.":void 0,R=()=>{const C=[U(),P()].filter(Boolean);return C.length>0?C.join(" · "):void 0};return(()=>{var C=ta(),B=C.firstChild,V=B.nextSibling,H=V.firstChild;return C.$$click=()=>{$t(d.name,!d.enabled)},e.setAttribute(C,"aria-describedby",_e),e.insert(B,()=>d.name),e.insert(V,e.createComponent(n.Show,{get when(){return d.authRequired},get children(){var x=Yt();return e.effect(()=>e.setAttribute(x,"title",U())),x}}),H),e.insert(V,e.createComponent(n.Show,{get when(){return d.duplicateOf},get children(){var x=Zt();return e.effect(()=>e.setAttribute(x,"title",P())),x}}),H),e.insert(V,e.createComponent(n.Show,{get when(){return d.skippedByDedup},get children(){var x=ea();return e.effect(()=>e.setAttribute(x,"title",P())),x}}),H),e.insert(H,e.createComponent(n.Show,{get when(){return!N()},get fallback(){return e.createComponent(r.ui.Loader,{size:"small"})},get children(){return e.memo(()=>!!d.disabled)()?"disabled":e.memo(()=>!!d.skippedByDedup)()?d.type:e.memo(()=>!!d.enabled)()?`${d.type} · ON`:d.type}})),e.effect(x=>{var S=d.enabled,I=R(),ge=d.disabled||ae()!=="manual"||_()!==null||k()!==null;return S!==x.e&&e.setAttribute(C,"aria-pressed",x.e=S),I!==x.t&&e.setAttribute(C,"title",x.t=I),ge!==x.a&&(C.disabled=x.a=ge),x},{e:void 0,t:void 0,a:void 0}),C})()}})),f}}),b),e.setAttribute(b,"id",_e),e.insert(b,()=>ht().detail),i}}),Te),e.setAttribute(zt,"id",Xe),e.insert(Oe,e.createComponent(n.Show,{get when(){return At()},children:i=>(()=>{var u=aa();return e.insert(u,i),u})()}),null),he.$$click=()=>{Ne(J(),!0)},e.insert(he,e.createComponent(n.Show,{get when(){return we()},get fallback(){return e.createComponent(r.ui.Icon,{name:"refresh",size:"small"})},get children(){return e.createComponent(r.ui.Loader,{size:"small"})}}),Tt),e.setAttribute(xe,"aria-labelledby",Xe),e.insert(xe,e.createComponent(n.Show,{get when(){return e.memo(()=>!!(we()&&!ye()))()&&!Le()},get children(){var i=Gt(),u=i.firstChild;return e.insert(i,e.createComponent(r.ui.Loader,{size:"small"}),u),i}}),null),e.insert(xe,e.createComponent(n.Show,{get when(){return Le()},children:i=>(()=>{var u=ra(),w=u.firstChild,h=w.nextSibling;return e.insert(w,e.createComponent(r.ui.Icon,{name:"circle-exclamation",size:"small"})),e.insert(h,i),e.effect(()=>e.setAttribute(u,"title",i())),u})()}),null),e.insert(xe,e.createComponent(n.Show,{get when(){return ye()},children:i=>e.createComponent(n.Show,{get when(){return i().groups.length>0},get fallback(){return na()},get children(){return e.createComponent(n.For,{get each(){return i().groups},children:u=>(()=>{var w=oa(),h=w.firstChild;return e.insert(h,()=>u.name),e.insert(w,e.createComponent(n.For,{get each(){return u.buckets},children:v=>{const b=()=>ua(v.window),f=()=>ga(v.remainingPercent),d=()=>ba(v.remainingPercent),N=()=>pa(v.resetAt,Ie()),P=()=>`${Math.max(0,Math.min(100,v.remainingPercent))}%`;return(()=>{var U=ia(),R=U.firstChild,C=R.firstChild,B=C.nextSibling,V=B.firstChild,H=R.nextSibling,x=H.firstChild;return e.insert(C,b),e.insert(V,f),e.insert(B,e.createComponent(n.Show,{get when(){return N()},children:S=>(()=>{var I=sa();return e.insert(I,()=>`· ${S()}`),I})()}),null),e.effect(S=>{var I=d(),ge=`${u.name} ${b()} remaining`,it=Math.round(v.remainingPercent),st=d(),lt=P();return I!==S.e&&e.setAttribute(V,"data-tone",S.e=I),ge!==S.t&&e.setAttribute(H,"aria-label",S.t=ge),it!==S.a&&e.setAttribute(H,"aria-valuenow",S.a=it),st!==S.o&&e.setAttribute(x,"data-tone",S.o=st),lt!==S.i&&e.setStyleProperty(x,"width",S.i=lt),S},{e:void 0,t:void 0,a:void 0,o:void 0,i:void 0}),U})()}}),null),w})()})}})}),null),e.insert(Ot,e.createComponent(r.ui.Button,{size:"small",variant:"neutral",icon:"refresh",get busy(){return Be()},class:"agy-action-btn",onClick:()=>{Mt()},get children(){return`Models (${$()?.modelCount??9})`}})),e.effect(i=>{var u=xt(),w=!te(),h=m(),v=te(),b=m(),f=we();return u!==i.e&&e.setAttribute(q,"data-state",i.e=u),w!==i.t&&e.setAttribute(K,"aria-pressed",i.t=w),h!==i.a&&(K.disabled=i.a=h),v!==i.o&&e.setAttribute(ne,"aria-pressed",i.o=v),b!==i.i&&(ne.disabled=i.i=b),f!==i.n&&(he.disabled=i.n=f),i},{e:void 0,t:void 0,a:void 0,o:void 0,i:void 0,n:void 0}),a})()}r.add(pe.ComposerPill,{id:"controls",order:-10,show(t){if(t.screen.composer.model()?.providerID!==la)return;const l=t.session.id,p=t.session.directory,[m]=n.untrack(()=>ee(l));bt(l,p),n.untrack(()=>ft(l,p));const y=m(),k=y?.mode??"auto",ue=!!(y?.cooldownUntil&&y.cooldownUntil>Date.now());y?.starting&&n.untrack(()=>Se(l,p));let _=`ACP · ${be[k]}`,L;return y?.busy?(_=`ACP · ${be[k]} · Running`,L="success"):y?.starting?_=`ACP · ${be[k]} · Starting...`:ue?(_="ACP · Cooldown",L="warning"):y?.lastError?(_=`ACP · ${be[k]} · Error`,L="danger"):y?.connected&&(_=`ACP · ${be[k]} · Connected`,L="success"),{icon:"brain",label:_,title:"Antigravity ACP",tone:L}},menu:t=>mt(t)});const Ue=()=>{const t=r.sessions.current();if(!t)return;const o=t.directory??t.location?.directory;return{sessionID:t.id,directory:o}};return r.add(pe.Command,()=>({id:"reset",title:"Antigravity ACP: Reset Session",section:"session",slash:{name:"agy-reset"},run:async()=>{const t=Ue();if(!t)return;const o=Q(t.sessionID),l=await g().resetSession({sessionID:t.sessionID},T(t.directory));G(t.sessionID,l,o),r.toast.show({title:"Antigravity ACP session reset",variant:"success"})}})),r.add(pe.Command,()=>({id:"reload",title:"Antigravity ACP: Reload Models",section:"model",slash:{name:"agy-reload"},run:async()=>{const t=Ue(),o=await g().reloadModels({},T(t?.directory));t&&ce(t.sessionID,t.directory,!0),r.toast.show({title:"Antigravity models refreshed",description:`${o.modelCount} models available`,variant:"success"})}})),()=>{E.clear(),D.clear(),z.clear(),j.clear(),A.clear(),fe.clear(),me.clear(),se.clear();for(const t of F.values())clearTimeout(t);F.clear(),ie.clear(),Z=null,de+=1,Fe(null),le(null),Ce(!1)}}});e.delegateEvents(["click"]);exports.default=ma;
