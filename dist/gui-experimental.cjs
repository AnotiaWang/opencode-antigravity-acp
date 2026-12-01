"use strict";Object.defineProperties(exports,{__esModule:{value:!0},[Symbol.toStringTag]:{value:"Module"}});const e=require("solid-js/web"),n=require("solid-js"),oe=require("@opencode/plugin/gui"),Mt=require("@opencode/plugin/rpc"),nt={type:"object",properties:{sessionID:{type:"string"}},required:["sessionID"],additionalProperties:!1},it=["turbo","auto","accept-edits","default","plan"],Pt={type:"object",properties:{name:{type:"string"},type:{type:"string",enum:["local","remote"]},disabled:{type:"boolean"},enabled:{type:"boolean"}},required:["name","type","disabled","enabled"],additionalProperties:!1},U={anyOf:[{type:"string"},{type:"null"}]},st={anyOf:[{type:"number"},{type:"null"}]},_t={type:"object",properties:{id:{type:"string"},name:{type:"string"},window:{type:"string"},windowSeconds:st,remainingFraction:{type:"number"},remainingPercent:{type:"number"},usedPercent:{type:"number"},resetAt:U},required:["id","name","window","windowSeconds","remainingFraction","remainingPercent","usedPercent","resetAt"],additionalProperties:!1},qt={type:"object",properties:{name:{type:"string"},description:U,buckets:{type:"array",items:_t}},required:["name","description","buckets"],additionalProperties:!1},Et={type:"object",properties:{fetchedAt:{type:"number"},planTier:U,groups:{type:"array",items:qt}},required:["fetchedAt","planTier","groups"],additionalProperties:!1},zt={type:"object",properties:{ok:{type:"boolean"},snapshot:{anyOf:[Et,{type:"null"}]},error:U,cached:{type:"boolean"}},required:["ok","snapshot","error","cached"],additionalProperties:!1},V={type:"object",properties:{sessionID:{type:"string"},mode:{type:"string",enum:it},codeModeEnabled:{type:"boolean"},starting:{type:"boolean"},acpSessionId:U,connected:{type:"boolean"},busy:{type:"boolean"},modelCount:{type:"number"},relayedToolCount:{type:"number"},lastError:U,cooldownUntil:st,sandboxEnabled:{type:"boolean"},extraDirs:{type:"array",items:{type:"string"}},passthroughMcpServers:{type:"array",items:{type:"string"}},availableMcpServers:{type:"array",items:Pt},planTier:U},required:["sessionID","mode","codeModeEnabled","starting","acpSessionId","connected","busy","modelCount","relayedToolCount","lastError","cooldownUntil","sandboxEnabled","extraDirs","passthroughMcpServers","availableMcpServers","planTier"],additionalProperties:!1},Tt=Mt.Rpc.define({id:"antigravity-acp",methods:{getState:{input:nt,output:V},setMode:{input:{type:"object",properties:{sessionID:{type:"string"},mode:{type:"string",enum:it}},required:["sessionID","mode"],additionalProperties:!1},output:V},setCodeMode:{input:{type:"object",properties:{sessionID:{type:"string"},codeModeEnabled:{type:"boolean"}},required:["sessionID","codeModeEnabled"],additionalProperties:!1},output:V},setPassthroughMcp:{input:{type:"object",properties:{sessionID:{type:"string"},serverName:{type:"string"},enabled:{type:"boolean"}},required:["sessionID","serverName","enabled"],additionalProperties:!1},output:V},resetSession:{input:nt,output:V},warmSession:{input:{type:"object",properties:{sessionID:{type:"string"}},additionalProperties:!1},output:V},reloadModels:{input:{type:"object",properties:{},additionalProperties:!1},output:{type:"object",properties:{modelCount:{type:"number"}},required:["modelCount"],additionalProperties:!1}},getUsage:{input:{type:"object",properties:{force:{type:"boolean"}},additionalProperties:!1},output:zt}},events:{}});var Rt=e.template("<span class=agy-chip>Sandbox"),jt=e.template("<div class=agy-sec><div class=agy-sec-head><span class=agy-sec-title>Direct MCP passthrough</span><span class=agy-sec-badge></span></div><div role=group class=agy-mcp-list></div><p class=agy-hint>Selected servers attach directly to agy acp (~20k-token shared eager schema budget; keep to high-frequency servers)."),Ot=e.template("<div class=agy-quota-loading><span>Checking Antigravity quota..."),Ft=e.template('<div class=agy-pop><div class=agy-status><div class=agy-status-main><span class=agy-dot aria-hidden=true></span><span class=agy-status-text></span></div><div class=agy-meta-chips><span class=agy-chip></span></div></div><div class=agy-sec><div class=agy-sec-head><span class=agy-sec-title>Approval mode</span></div><div role=group class=agy-mode-grid></div><p class=agy-hint></p></div><div class=agy-sec><div class=agy-sec-head><span class=agy-sec-title>ACP mode</span><span class=agy-sec-badge></span></div><div role=group class=agy-bridge-seg><button type=button class=agy-bridge-btn><span>Pure ACP</span></button><button type=button class=agy-bridge-btn><span>+ Code Mode</span></button></div><p class=agy-hint></p></div><div class=agy-sec><div class=agy-sec-head><div class=agy-quota-head-left><span class=agy-sec-title>Quota</span></div><button type=button class=agy-quota-refresh aria-label="Refresh Antigravity quota"><span>Refresh</span></button></div><div role=region class=agy-quota-card></div></div><div class=agy-actions>'),Lt=e.template("<div role=alert class=agy-alert><span class=agy-alert-icon aria-hidden=true></span><span class=agy-alert-body>"),Ut=e.template("<span class=agy-check-icon aria-hidden=true>"),Nt=e.template("<button type=button class=agy-seg-btn><span>"),Ht=e.template("<button type=button class=agy-mcp-btn><span class=agy-mcp-name></span><span class=agy-mcp-tag>"),Bt=e.template("<span class=agy-chip>"),It=e.template("<div role=alert class=agy-alert data-tone=danger><span class=agy-alert-icon aria-hidden=true></span><span class=agy-alert-body>"),Qt=e.template("<p class=agy-hint>No quota buckets returned."),Gt=e.template("<div class=agy-quota-group><div class=agy-quota-group-name>"),Wt=e.template("<div class=agy-quota-row><div class=agy-quota-row-meta><span class=agy-quota-win></span><span class=agy-quota-vals><span class=agy-quota-pct></span></span></div><div role=progressbar aria-valuemin=0 aria-valuemax=100 class=agy-quota-track><div class=agy-quota-fill>"),Jt=e.template("<span class=agy-quota-reset>");const Kt="antigravity-acp",ot=1e4,Vt=20,Xt=10,ie={turbo:"Turbo",auto:"Auto","accept-edits":"Accept edits",default:"Ask",plan:"Plan"},Pe=[{id:"turbo",label:"Turbo",detail:"Runs with --dangerously-skip-permissions and bypasses Auto's terminal sandbox."},{id:"auto",label:"Auto",detail:"Approves edits and shell commands automatically."},{id:"accept-edits",label:"Accept edits",detail:"Approves file edits; prompts before shell commands."},{id:"default",label:"Ask",detail:"Prompts before file edits and shell commands."},{id:"plan",label:"Plan",detail:"Creates a plan before executing changes."}];function se(a){if(a instanceof Error)return a.message;if(typeof a=="string")return a;try{const c=JSON.stringify(a);return c===void 0?String(a):c}catch{return String(a)}}function Yt(a){const c=a.trim().toLowerCase();return c==="5h"?"5h":c==="weekly"||c==="7d"||c==="1w"?"Weekly":c==="daily"||c==="1d"||c==="24h"?"Daily":a.trim()||"Limit"}function Zt(a){const c=Math.min(100,Math.max(0,Number.isFinite(a)?a:0)),$=Math.round(c*10)/10;return Number.isInteger($)?`${$}%`:`${$.toFixed(1)}%`}function Dt(a,c){if(!a)return null;const $=Date.parse(a);if(!Number.isFinite($)||$<=0)return null;const O=$-c;if(O<=0)return"resets soon";const M=Math.floor(O/6e4);if(M<1)return"resets in <1m";const q=Math.floor(M/1440),w=Math.floor(M%1440/60),E=M%60;return q>0?w>0?`resets in ${q}d ${w}h`:`resets in ${q}d`:w>0?E>0?`resets in ${w}h ${E}m`:`resets in ${w}h`:`resets in ${E}m`}function ea(a){return a<=Xt?"critical":a<=Vt?"low":"ok"}const ta=`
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
  opacity: 0.5;
  cursor: default;
}
.agy-mcp-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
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
`,aa=oe.Plugin.define({setup(a){a.add(oe.Style,ta);const c=()=>a.client.rpc(Tt),$=new Map,O=new Set,M=new Set,q=new Map,w=new Set,E=new Map,X=new Map,le=new Map,de=new Map,Y=new Map,[ce,_e]=n.createSignal(null),[me,ye]=n.createSignal(!1),[qe,Z]=n.createSignal(null);let N=null,D=0;const H=t=>{const o=(le.get(t)??0)+1;return le.set(t,o),o},B=t=>{let o=$.get(t);return o||(o=n.createSignal(void 0),$.set(t,o)),o},z=t=>({...t?{location:{directory:t}}:{},signal:a.signal}),I=(t,o,l)=>{if(l!==void 0){const x=de.get(t)??0;if(l<x)return;de.set(t,l)}else de.set(t,le.get(t)??0);const[g,b]=B(t),f=n.untrack(g);O.add(t),q.delete(t),b(o),f?.starting&&!o.starting&&!o.connected&&w.delete(t),o.starting||X.delete(t),o.starting&&!a.signal.aborted&&n.untrack(()=>ve(t,void 0))},ee=(t,o,l=!1)=>{if(!t||a.signal.aborted)return Promise.resolve();if(!l){if(O.has(t)||M.has(t))return Promise.resolve();const f=q.get(t);if(f!==void 0&&Date.now()-f<ot)return Promise.resolve()}const g=H(t);M.add(t);const b=c().getState({sessionID:t},z(o)).then(f=>{a.signal.aborted||I(t,f,g)}).catch(()=>{q.set(t,Date.now())}).finally(()=>{M.delete(t)});return Y.set(t,b),b.finally(()=>{Y.get(t)===b&&Y.delete(t)}),b},lt=(t,o)=>{if(!t||O.has(t)||M.has(t))return;const l=q.get(t);l!==void 0&&Date.now()-l<ot||queueMicrotask(()=>{n.untrack(()=>ee(t,o,!1))})},dt=(t,o)=>{if(!t||a.signal.aborted)return;if(w.has(t)){const g=n.untrack(()=>B(t)[0]());if(g?.connected||g?.starting)return;w.delete(t)}w.add(t);const l=H(t);c().warmSession({sessionID:t},z(o)).then(g=>{a.signal.aborted||(!g.starting&&!g.connected&&w.delete(t),I(t,g,l))}).catch(()=>{w.delete(t)})},ve=(t,o)=>{if(!t||a.signal.aborted||E.has(t))return;const l=X.get(t)??0;X.set(t,l+1);const g=Math.min(1500*Math.pow(2,l),12e3);E.set(t,setTimeout(()=>{if(E.delete(t),a.signal.aborted)return;if(!n.untrack(()=>B(t)[0]())?.starting){X.delete(t);return}const f=()=>ee(t,o,!0),x=Y.get(t);(x?x.then(f,f):f()).finally(()=>{if(a.signal.aborted)return;n.untrack(()=>B(t)[0]())?.starting&&n.untrack(()=>ve(t,o))})},g))},Ee=(t,o=!1)=>{if(a.signal.aborted)return Promise.resolve();if(N&&!o)return N;const l=++D;ye(!0),o&&Z(null);const g=c().getUsage({force:o},z(t)).then(b=>{a.signal.aborted||l!==D||(b.ok&&b.snapshot?(_e(b.snapshot),Z(null)):Z(b.error??"Failed to load Antigravity quota."))}).catch(b=>{a.signal.aborted||l!==D||Z(se(b))}).finally(()=>{N===g&&(N=null),!a.signal.aborted&&l===D&&ye(!1)});return N=g,g};function ct(t){const o=n.createUniqueId(),[l,g]=n.createSignal(null),[b,f]=n.createSignal(!1),[x,te]=n.createSignal(null),[P,T]=n.createSignal(!1),[ut,R]=n.createSignal(null),[Te,ue]=n.createSignal(Date.now()),Q=()=>t.session.id,G=()=>t.session.directory,S=()=>B(Q())[0]();n.createEffect(()=>{const r=Q(),s=G();n.untrack(()=>{ee(r,s,!0),Ee(s,!1)})}),n.createEffect(()=>{const r=S()?.cooldownUntil;if(!r||r<=Date.now())return;ue(Date.now());const s=setInterval(()=>{const u=Date.now();ue(u),u>=r&&clearInterval(s)},1e3);n.onCleanup(()=>clearInterval(s))}),n.createEffect(()=>{const r=ce();if(!r||!r.groups.some(u=>u.buckets.some(_=>!!_.resetAt)))return;ue(Date.now());const s=setInterval(()=>{ue(Date.now())},6e4);n.onCleanup(()=>clearInterval(s))});const he=()=>S()?.mode??"auto",W=()=>S()?.codeModeEnabled??!0,gt=()=>Pe.find(r=>r.id===he())??Pe[1],Re=()=>S()?.availableMcpServers??[],je=()=>S()?.passthroughMcpServers?.length??0,xe=()=>{const r=S()?.cooldownUntil;if(!r)return 0;const s=r-Te();return s>0?Math.ceil(s/1e3):0},pt=()=>{const r=S();return r?.busy||r?.starting?"busy":xe()>0?"cooldown":r?.lastError?"error":r?.connected?"connected":"idle"},bt=()=>{const r=S();if(r?.busy)return"Running";if(r?.starting)return"Starting...";const s=xe();return s>0?`Cooldown · ${s}s`:r?.lastError?"Error":r?.connected?"Connected":"Standby"},ft=()=>{const r=ut();if(r)return{tone:"danger",text:r};const s=xe(),u=S();if(s>0)return{tone:"warning",text:`Circuit breaker paused requests for ${s}s after upstream API error${u?.lastError?`: ${u.lastError}`:"."}`};if(u?.lastError)return{tone:"danger",text:u.lastError}},Oe=()=>{const r=S();return r?r.codeModeEnabled?r.relayedToolCount>0?`Code Mode (${r.relayedToolCount})`:"Code Mode":"Pure ACP":"Code Mode"},mt=async r=>{if(l()!==null||he()===r)return;const s=Q(),u=G();R(null),g(r);const _=H(s);try{const k=await c().setMode({sessionID:s,mode:r},z(u));I(s,k,_)}catch(k){R(se(k))}finally{g(null)}},Fe=async r=>{if(b()||W()===r)return;const s=Q(),u=G();R(null),f(!0);const _=H(s);try{const k=await c().setCodeMode({sessionID:s,codeModeEnabled:r},z(u));I(s,k,_),a.toast.show({title:"ACP mode updated",description:r?"Code Mode MCP attached (single 'oc' server, switching reconnects with a plain-text handoff of conversation context)":"Pure ACP — 100% native agy acp, zero bridged MCPs (switching reconnects with a plain-text handoff of conversation context)",variant:"success"})}catch(k){R(se(k))}finally{f(!1)}},yt=async(r,s)=>{if(x()!==null)return;const u=Q(),_=G();R(null),te(r);const k=H(u);try{const J=await c().setPassthroughMcp({sessionID:u,serverName:r,enabled:s},z(_));I(u,J,k)}catch(J){R(se(J))}finally{te(null)}},vt=async()=>{if(P())return;const r=Q(),s=G();R(null),T(!0);try{const u=await c().reloadModels({},z(s));ee(r,s,!0),a.toast.show({title:"Antigravity models refreshed",description:`${u.modelCount} models available`,variant:"success"})}catch(u){R(se(u))}finally{T(!1)}},Le=`${o}-mode`,Ue=`${o}-mode-hint`,Ne=`${o}-bridge`,we=`${o}-bridge-hint`,He=`${o}-mcp`,Be=`${o}-mcp-hint`,Ie=`${o}-quota`,ht=()=>ce()?.planTier??S()?.planTier??null;return(()=>{var r=Ft(),s=r.firstChild,u=s.firstChild,_=u.firstChild,k=_.nextSibling,J=u.nextSibling,Qe=J.firstChild,Se=s.nextSibling,Ge=Se.firstChild,xt=Ge.firstChild,Ce=Ge.nextSibling,We=Ce.nextSibling,Je=Se.nextSibling,Ke=Je.firstChild,Ve=Ke.firstChild,wt=Ve.nextSibling,$e=Ke.nextSibling,F=$e.firstChild,St=F.firstChild,K=F.nextSibling,Ct=K.firstChild,Xe=$e.nextSibling,ke=Je.nextSibling,Ye=ke.firstChild,Ae=Ye.firstChild,$t=Ae.firstChild,ge=Ae.nextSibling,kt=ge.firstChild,pe=Ye.nextSibling,At=ke.nextSibling;return e.insert(k,bt),e.insert(J,e.createComponent(n.Show,{get when(){return S()?.sandboxEnabled},get children(){return Rt()}}),Qe),e.insert(Qe,Oe),e.insert(r,e.createComponent(n.Show,{get when(){return ft()},children:i=>(()=>{var d=Lt(),h=d.firstChild,v=h.nextSibling;return e.insert(h,e.createComponent(a.ui.Icon,{get name(){return i().tone==="warning"?"warning":"circle-exclamation"},size:"small"})),e.insert(v,()=>i().text),e.effect(m=>{var y=i().tone,p=i().text;return y!==m.e&&e.setAttribute(d,"data-tone",m.e=y),p!==m.t&&e.setAttribute(d,"title",m.t=p),m},{e:void 0,t:void 0}),d})()}),Se),e.setAttribute(xt,"id",Le),e.setAttribute(Ce,"aria-labelledby",Le),e.insert(Ce,e.createComponent(n.For,{each:Pe,children:i=>{const d=()=>he()===i.id,h=()=>l()===i.id;return(()=>{var v=Nt(),m=v.firstChild;return v.$$click=()=>{mt(i.id)},e.setAttribute(v,"aria-describedby",Ue),e.insert(m,()=>i.label),e.insert(v,e.createComponent(n.Show,{get when(){return!h()},get fallback(){return e.createComponent(a.ui.Loader,{size:"small"})},get children(){return e.createComponent(n.Show,{get when(){return d()},get children(){var y=Ut();return e.insert(y,e.createComponent(a.ui.Icon,{name:"check-small",size:"small"})),y}})}}),null),e.effect(y=>{var p=i.id,L=d(),A=l()!==null;return p!==y.e&&e.setAttribute(v,"data-mode",y.e=p),L!==y.t&&e.setAttribute(v,"aria-pressed",y.t=L),A!==y.a&&(v.disabled=y.a=A),y},{e:void 0,t:void 0,a:void 0}),v})()}})),e.setAttribute(We,"id",Ue),e.insert(We,()=>gt().detail),e.setAttribute(Ve,"id",Ne),e.insert(wt,Oe),e.setAttribute($e,"aria-labelledby",Ne),F.$$click=()=>{Fe(!1)},e.setAttribute(F,"aria-describedby",we),e.insert(F,e.createComponent(n.Show,{get when(){return e.memo(()=>!!b())()&&W()},get children(){return e.createComponent(a.ui.Loader,{size:"small"})}}),St),K.$$click=()=>{Fe(!0)},e.setAttribute(K,"aria-describedby",we),e.insert(K,e.createComponent(n.Show,{get when(){return e.memo(()=>!!b())()&&!W()},get children(){return e.createComponent(a.ui.Loader,{size:"small"})}}),Ct),e.setAttribute(Xe,"id",we),e.insert(Xe,()=>W()?"Code Mode default: attaches only the single 'oc' Code Mode MCP server (zero prompt injection; switching reconnects with a plain-text handoff of conversation context).":"Pure ACP opt-out: mcpServers [], zero bridged MCPs, 100% native agy acp (switching reconnects with a plain-text handoff of conversation context)."),e.insert(r,e.createComponent(n.Show,{get when(){return Re().length>0},get children(){var i=jt(),d=i.firstChild,h=d.firstChild,v=h.nextSibling,m=d.nextSibling,y=m.nextSibling;return e.setAttribute(h,"id",He),e.insert(v,(()=>{var p=e.memo(()=>je()>0);return()=>p()?`${je()} active`:"None"})()),e.setAttribute(m,"aria-labelledby",He),e.insert(m,e.createComponent(n.For,{get each(){return Re()},children:p=>{const L=()=>x()===p.name;return(()=>{var A=Ht(),be=A.firstChild,fe=be.nextSibling;return A.$$click=()=>{yt(p.name,!p.enabled)},e.setAttribute(A,"aria-describedby",Be),e.insert(be,()=>p.name),e.insert(fe,e.createComponent(n.Show,{get when(){return!L()},get fallback(){return e.createComponent(a.ui.Loader,{size:"small"})},get children(){return e.memo(()=>!!p.disabled)()?"disabled":e.memo(()=>!!p.enabled)()?`${p.type} · ON`:p.type}})),e.effect(j=>{var ae=p.enabled,re=p.disabled||x()!==null;return ae!==j.e&&e.setAttribute(A,"aria-pressed",j.e=ae),re!==j.t&&(A.disabled=j.t=re),j},{e:void 0,t:void 0}),A})()}})),e.setAttribute(y,"id",Be),i}}),ke),e.setAttribute($t,"id",Ie),e.insert(Ae,e.createComponent(n.Show,{get when(){return ht()},children:i=>(()=>{var d=Bt();return e.insert(d,i),d})()}),null),ge.$$click=()=>{Ee(G(),!0)},e.insert(ge,e.createComponent(n.Show,{get when(){return me()},get fallback(){return e.createComponent(a.ui.Icon,{name:"refresh",size:"small"})},get children(){return e.createComponent(a.ui.Loader,{size:"small"})}}),kt),e.setAttribute(pe,"aria-labelledby",Ie),e.insert(pe,e.createComponent(n.Show,{get when(){return e.memo(()=>!!(me()&&!ce()))()&&!qe()},get children(){var i=Ot(),d=i.firstChild;return e.insert(i,e.createComponent(a.ui.Loader,{size:"small"}),d),i}}),null),e.insert(pe,e.createComponent(n.Show,{get when(){return qe()},children:i=>(()=>{var d=It(),h=d.firstChild,v=h.nextSibling;return e.insert(h,e.createComponent(a.ui.Icon,{name:"circle-exclamation",size:"small"})),e.insert(v,i),e.effect(()=>e.setAttribute(d,"title",i())),d})()}),null),e.insert(pe,e.createComponent(n.Show,{get when(){return ce()},children:i=>e.createComponent(n.Show,{get when(){return i().groups.length>0},get fallback(){return Qt()},get children(){return e.createComponent(n.For,{get each(){return i().groups},children:d=>(()=>{var h=Gt(),v=h.firstChild;return e.insert(v,()=>d.name),e.insert(h,e.createComponent(n.For,{get each(){return d.buckets},children:m=>{const y=()=>Yt(m.window),p=()=>Zt(m.remainingPercent),L=()=>ea(m.remainingPercent),A=()=>Dt(m.resetAt,Te()),be=()=>`${Math.max(0,Math.min(100,m.remainingPercent))}%`;return(()=>{var fe=Wt(),j=fe.firstChild,ae=j.firstChild,re=ae.nextSibling,Ze=re.firstChild,Me=j.nextSibling,De=Me.firstChild;return e.insert(ae,y),e.insert(Ze,p),e.insert(re,e.createComponent(n.Show,{get when(){return A()},children:C=>(()=>{var ne=Jt();return e.insert(ne,()=>`· ${C()}`),ne})()}),null),e.effect(C=>{var ne=L(),et=`${d.name} ${y()} remaining`,tt=Math.round(m.remainingPercent),at=L(),rt=be();return ne!==C.e&&e.setAttribute(Ze,"data-tone",C.e=ne),et!==C.t&&e.setAttribute(Me,"aria-label",C.t=et),tt!==C.a&&e.setAttribute(Me,"aria-valuenow",C.a=tt),at!==C.o&&e.setAttribute(De,"data-tone",C.o=at),rt!==C.i&&e.setStyleProperty(De,"width",C.i=rt),C},{e:void 0,t:void 0,a:void 0,o:void 0,i:void 0}),fe})()}}),null),h})()})}})}),null),e.insert(At,e.createComponent(a.ui.Button,{size:"small",variant:"neutral",icon:"refresh",get busy(){return P()},class:"agy-action-btn",onClick:()=>{vt()},get children(){return`Models (${S()?.modelCount??9})`}})),e.effect(i=>{var d=pt(),h=!W(),v=b(),m=W(),y=b(),p=me();return d!==i.e&&e.setAttribute(_,"data-state",i.e=d),h!==i.t&&e.setAttribute(F,"aria-pressed",i.t=h),v!==i.a&&(F.disabled=i.a=v),m!==i.o&&e.setAttribute(K,"aria-pressed",i.o=m),y!==i.i&&(K.disabled=i.i=y),p!==i.n&&(ge.disabled=i.n=p),i},{e:void 0,t:void 0,a:void 0,o:void 0,i:void 0,n:void 0}),r})()}a.add(oe.ComposerPill,{id:"controls",order:-10,show(t){if(t.screen.composer.model()?.providerID!==Kt)return;const l=t.session.id,g=t.session.directory,[b]=n.untrack(()=>B(l));lt(l,g),n.untrack(()=>dt(l,g));const f=b(),x=f?.mode??"auto",te=!!(f?.cooldownUntil&&f.cooldownUntil>Date.now());f?.starting&&n.untrack(()=>ve(l,g));let P=`ACP · ${ie[x]}`,T;return f?.busy?(P=`ACP · ${ie[x]} · Running`,T="success"):f?.starting?P=`ACP · ${ie[x]} · Starting...`:te?(P="ACP · Cooldown",T="warning"):f?.lastError?(P=`ACP · ${ie[x]} · Error`,T="danger"):f?.connected&&(P=`ACP · ${ie[x]} · Connected`,T="success"),{icon:"brain",label:P,title:"Antigravity ACP",tone:T}},menu:t=>ct(t)});const ze=()=>{const t=a.sessions.current();if(!t)return;const o=t.directory??t.location?.directory;return{sessionID:t.id,directory:o}};return a.add(oe.Command,()=>({id:"reset",title:"Antigravity ACP: Reset Session",section:"session",slash:{name:"agy-reset"},run:async()=>{const t=ze();if(!t)return;const o=H(t.sessionID),l=await c().resetSession({sessionID:t.sessionID},z(t.directory));I(t.sessionID,l,o),a.toast.show({title:"Antigravity ACP session reset",variant:"success"})}})),a.add(oe.Command,()=>({id:"reload",title:"Antigravity ACP: Reload Models",section:"model",slash:{name:"agy-reload"},run:async()=>{const t=ze(),o=await c().reloadModels({},z(t?.directory));t&&ee(t.sessionID,t.directory,!0),a.toast.show({title:"Antigravity models refreshed",description:`${o.modelCount} models available`,variant:"success"})}})),()=>{$.clear(),O.clear(),M.clear(),q.clear(),w.clear(),le.clear(),de.clear(),Y.clear();for(const t of E.values())clearTimeout(t);E.clear(),X.clear(),N=null,D+=1,_e(null),Z(null),ye(!1)}}});e.delegateEvents(["click"]);exports.default=aa;
