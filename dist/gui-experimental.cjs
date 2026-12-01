"use strict";Object.defineProperties(exports,{__esModule:{value:!0},[Symbol.toStringTag]:{value:"Module"}});const t=require("solid-js/web"),o=require("solid-js"),W=require("@opencode/plugin/gui"),Ie=require("@opencode/plugin/rpc"),je={type:"object",properties:{sessionID:{type:"string"}},required:["sessionID"],additionalProperties:!1},Re=["turbo","auto","accept-edits","default","plan"],De={type:"object",properties:{name:{type:"string"},type:{type:"string",enum:["local","remote"]},disabled:{type:"boolean"},enabled:{type:"boolean"}},required:["name","type","disabled","enabled"],additionalProperties:!1},U={type:"object",properties:{sessionID:{type:"string"},mode:{type:"string",enum:Re},codeModeEnabled:{type:"boolean"},starting:{type:"boolean"},acpSessionId:{anyOf:[{type:"string"},{type:"null"}]},connected:{type:"boolean"},busy:{type:"boolean"},modelCount:{type:"number"},relayedToolCount:{type:"number"},lastError:{anyOf:[{type:"string"},{type:"null"}]},cooldownUntil:{anyOf:[{type:"number"},{type:"null"}]},sandboxEnabled:{type:"boolean"},extraDirs:{type:"array",items:{type:"string"}},passthroughMcpServers:{type:"array",items:{type:"string"}},availableMcpServers:{type:"array",items:De}},required:["sessionID","mode","codeModeEnabled","starting","acpSessionId","connected","busy","modelCount","relayedToolCount","lastError","cooldownUntil","sandboxEnabled","extraDirs","passthroughMcpServers","availableMcpServers"],additionalProperties:!1},et=Ie.Rpc.define({id:"antigravity-acp",methods:{getState:{input:je,output:U},setMode:{input:{type:"object",properties:{sessionID:{type:"string"},mode:{type:"string",enum:Re}},required:["sessionID","mode"],additionalProperties:!1},output:U},setCodeMode:{input:{type:"object",properties:{sessionID:{type:"string"},codeModeEnabled:{type:"boolean"}},required:["sessionID","codeModeEnabled"],additionalProperties:!1},output:U},setPassthroughMcp:{input:{type:"object",properties:{sessionID:{type:"string"},serverName:{type:"string"},enabled:{type:"boolean"}},required:["sessionID","serverName","enabled"],additionalProperties:!1},output:U},resetSession:{input:je,output:U},warmSession:{input:{type:"object",properties:{sessionID:{type:"string"}},additionalProperties:!1},output:U},reloadModels:{input:{type:"object",properties:{},additionalProperties:!1},output:{type:"object",properties:{modelCount:{type:"number"}},required:["modelCount"],additionalProperties:!1}}},events:{}});var tt=t.template("<span class=agy-chip>Sandbox"),at=t.template("<div class=agy-sec><div class=agy-sec-head><span class=agy-sec-title>Direct MCP passthrough</span><span class=agy-sec-badge></span></div><div role=group class=agy-mcp-list></div><p class=agy-hint>Selected servers attach directly to agy acp (~20k-token shared eager schema budget; keep to high-frequency servers)."),rt=t.template("<div class=agy-pop><div class=agy-status><div class=agy-status-main><span class=agy-dot aria-hidden=true></span><span class=agy-status-text></span></div><div class=agy-meta-chips><span class=agy-chip></span></div></div><div class=agy-sec><div class=agy-sec-head><span class=agy-sec-title>Approval mode</span></div><div role=group class=agy-mode-grid></div><p class=agy-hint></p></div><div class=agy-sec><div class=agy-sec-head><span class=agy-sec-title>ACP mode</span><span class=agy-sec-badge></span></div><div role=group class=agy-bridge-seg><button type=button class=agy-bridge-btn><span>Pure ACP</span></button><button type=button class=agy-bridge-btn><span>+ Code Mode</span></button></div><p class=agy-hint></p></div><div class=agy-actions>"),nt=t.template("<div role=alert class=agy-alert><span class=agy-alert-icon aria-hidden=true></span><span class=agy-alert-body>"),ot=t.template("<span class=agy-check-icon aria-hidden=true>"),it=t.template("<button type=button class=agy-seg-btn><span>"),st=t.template("<button type=button class=agy-mcp-btn><span class=agy-mcp-name></span><span class=agy-mcp-tag>");const lt="antigravity-acp",qe=1e4,X={turbo:"Turbo",auto:"Auto","accept-edits":"Accept edits",default:"Ask",plan:"Plan"},de=[{id:"turbo",label:"Turbo",detail:"Runs with --dangerously-skip-permissions and bypasses Auto's terminal sandbox."},{id:"auto",label:"Auto",detail:"Approves edits and shell commands automatically."},{id:"accept-edits",label:"Accept edits",detail:"Approves file edits; prompts before shell commands."},{id:"default",label:"Ask",detail:"Prompts before file edits and shell commands."},{id:"plan",label:"Plan",detail:"Creates a plan before executing changes."}];function ee(n){if(n instanceof Error)return n.message;if(typeof n=="string")return n;try{const x=JSON.stringify(n);return x===void 0?String(n):x}catch{return String(n)}}const dt=`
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
`,ct=W.Plugin.define({setup(n){n.add(W.Style,dt);const x=()=>n.client.rpc(et),te=new Map,Y=new Set,H=new Set,L=new Map,_=new Set,N=new Map,B=new Map,Z=new Map,I=new Map,G=new Map,z=e=>{const r=(Z.get(e)??0)+1;return Z.set(e,r),r},j=e=>{let r=te.get(e);return r||(r=o.createSignal(void 0),te.set(e,r)),r},M=e=>({...e?{location:{directory:e}}:{},signal:n.signal}),q=(e,r,l)=>{if(l!==void 0){const y=I.get(e)??0;if(l<y)return;I.set(e,l)}else I.set(e,Z.get(e)??0);const[g,b]=j(e),d=o.untrack(g);Y.add(e),L.delete(e),b(r),d?.starting&&!r.starting&&!r.connected&&_.delete(e),r.starting||B.delete(e),r.starting&&!n.signal.aborted&&o.untrack(()=>ae(e,void 0))},J=(e,r,l=!1)=>{if(!e||n.signal.aborted)return Promise.resolve();if(!l){if(Y.has(e)||H.has(e))return Promise.resolve();const d=L.get(e);if(d!==void 0&&Date.now()-d<qe)return Promise.resolve()}const g=z(e);H.add(e);const b=x().getState({sessionID:e},M(r)).then(d=>{n.signal.aborted||q(e,d,g)}).catch(()=>{L.set(e,Date.now())}).finally(()=>{H.delete(e)});return G.set(e,b),b.finally(()=>{G.get(e)===b&&G.delete(e)}),b},Oe=(e,r)=>{if(!e||Y.has(e)||H.has(e))return;const l=L.get(e);l!==void 0&&Date.now()-l<qe||queueMicrotask(()=>{o.untrack(()=>J(e,r,!1))})},Te=(e,r)=>{if(!e||n.signal.aborted)return;if(_.has(e)){const g=o.untrack(()=>j(e)[0]());if(g?.connected||g?.starting)return;_.delete(e)}_.add(e);const l=z(e);x().warmSession({sessionID:e},M(r)).then(g=>{n.signal.aborted||(!g.starting&&!g.connected&&_.delete(e),q(e,g,l))}).catch(()=>{_.delete(e)})},ae=(e,r)=>{if(!e||n.signal.aborted||N.has(e))return;const l=B.get(e)??0;B.set(e,l+1);const g=Math.min(1500*Math.pow(2,l),12e3);N.set(e,setTimeout(()=>{if(N.delete(e),n.signal.aborted)return;if(!o.untrack(()=>j(e)[0]())?.starting){B.delete(e);return}const d=()=>J(e,r,!0),y=G.get(e);(y?y.then(d,d):d()).finally(()=>{if(n.signal.aborted)return;o.untrack(()=>j(e)[0]())?.starting&&o.untrack(()=>ae(e,r))})},g))};function Fe(e){const r=o.createUniqueId(),[l,g]=o.createSignal(null),[b,d]=o.createSignal(!1),[y,K]=o.createSignal(null),[S,A]=o.createSignal(!1),[Ue,$]=o.createSignal(null),[He,ge]=o.createSignal(Date.now()),R=()=>e.session.id,V=()=>e.session.directory,h=()=>j(R())[0]();o.createEffect(()=>{const a=R(),i=V();o.untrack(()=>J(a,i,!0))}),o.createEffect(()=>{const a=h()?.cooldownUntil;if(!a||a<=Date.now())return;ge(Date.now());const i=setInterval(()=>{const c=Date.now();ge(c),c>=a&&clearInterval(i)},1e3);o.onCleanup(()=>clearInterval(i))});const re=()=>h()?.mode??"auto",O=()=>h()?.codeModeEnabled??!0,Le=()=>de.find(a=>a.id===re())??de[1],ue=()=>h()?.availableMcpServers??[],pe=()=>h()?.passthroughMcpServers?.length??0,ne=()=>{const a=h()?.cooldownUntil;if(!a)return 0;const i=a-He();return i>0?Math.ceil(i/1e3):0},Ne=()=>{const a=h();return a?.busy||a?.starting?"busy":ne()>0?"cooldown":a?.lastError?"error":a?.connected?"connected":"idle"},Be=()=>{const a=h();if(a?.busy)return"Running";if(a?.starting)return"Starting...";const i=ne();return i>0?`Cooldown · ${i}s`:a?.lastError?"Error":a?.connected?"Connected":"Standby"},Ge=()=>{const a=Ue();if(a)return{tone:"danger",text:a};const i=ne(),c=h();if(i>0)return{tone:"warning",text:`Circuit breaker paused requests for ${i}s after upstream API error${c?.lastError?`: ${c.lastError}`:"."}`};if(c?.lastError)return{tone:"danger",text:c.lastError}},be=()=>{const a=h();return a?a.codeModeEnabled?a.relayedToolCount>0?`Code Mode (${a.relayedToolCount})`:"Code Mode":"Pure ACP":"Code Mode"},Je=async a=>{if(l()!==null||re()===a)return;const i=R(),c=V();$(null),g(a);const P=z(i);try{const w=await x().setMode({sessionID:i,mode:a},M(c));q(i,w,P)}catch(w){$(ee(w))}finally{g(null)}},fe=async a=>{if(b()||O()===a)return;const i=R(),c=V();$(null),d(!0);const P=z(i);try{const w=await x().setCodeMode({sessionID:i,codeModeEnabled:a},M(c));q(i,w,P),n.toast.show({title:"ACP mode updated",description:a?"Code Mode MCP attached (single 'oc' server, switching reconnects with a plain-text handoff of conversation context)":"Pure ACP — 100% native agy acp, zero bridged MCPs (switching reconnects with a plain-text handoff of conversation context)",variant:"success"})}catch(w){$(ee(w))}finally{d(!1)}},Ke=async(a,i)=>{if(y()!==null)return;const c=R(),P=V();$(null),K(a);const w=z(c);try{const T=await x().setPassthroughMcp({sessionID:c,serverName:a,enabled:i},M(P));q(c,T,w)}catch(T){$(ee(T))}finally{K(null)}},Ve=async()=>{if(S())return;const a=R(),i=V();$(null),A(!0);try{const c=await x().reloadModels({},M(i));J(a,i,!0),n.toast.show({title:"Antigravity models refreshed",description:`${c.modelCount} models available`,variant:"success"})}catch(c){$(ee(c))}finally{A(!1)}},ye=`${r}-mode`,ve=`${r}-mode-hint`,me=`${r}-bridge`,oe=`${r}-bridge-hint`,he=`${r}-mcp`,xe=`${r}-mcp-hint`;return(()=>{var a=rt(),i=a.firstChild,c=i.firstChild,P=c.firstChild,w=P.nextSibling,T=c.nextSibling,we=T.firstChild,ie=i.nextSibling,Se=ie.firstChild,Qe=Se.firstChild,se=Se.nextSibling,Ce=se.nextSibling,ke=ie.nextSibling,Me=ke.firstChild,Ae=Me.firstChild,We=Ae.nextSibling,le=Me.nextSibling,E=le.firstChild,Xe=E.firstChild,F=E.nextSibling,Ye=F.firstChild,$e=le.nextSibling,Pe=ke.nextSibling;return t.insert(w,Be),t.insert(T,t.createComponent(o.Show,{get when(){return h()?.sandboxEnabled},get children(){return tt()}}),we),t.insert(we,be),t.insert(a,t.createComponent(o.Show,{get when(){return Ge()},children:s=>(()=>{var m=nt(),C=m.firstChild,f=C.nextSibling;return t.insert(C,t.createComponent(n.ui.Icon,{get name(){return s().tone==="warning"?"warning":"circle-exclamation"},size:"small"})),t.insert(f,()=>s().text),t.effect(v=>{var u=s().tone,p=s().text;return u!==v.e&&t.setAttribute(m,"data-tone",v.e=u),p!==v.t&&t.setAttribute(m,"title",v.t=p),v},{e:void 0,t:void 0}),m})()}),ie),t.setAttribute(Qe,"id",ye),t.setAttribute(se,"aria-labelledby",ye),t.insert(se,t.createComponent(o.For,{each:de,children:s=>{const m=()=>re()===s.id,C=()=>l()===s.id;return(()=>{var f=it(),v=f.firstChild;return f.$$click=()=>{Je(s.id)},t.setAttribute(f,"aria-describedby",ve),t.insert(v,()=>s.label),t.insert(f,t.createComponent(o.Show,{get when(){return!C()},get fallback(){return t.createComponent(n.ui.Loader,{size:"small"})},get children(){return t.createComponent(o.Show,{get when(){return m()},get children(){var u=ot();return t.insert(u,t.createComponent(n.ui.Icon,{name:"check-small",size:"small"})),u}})}}),null),t.effect(u=>{var p=s.id,D=m(),k=l()!==null;return p!==u.e&&t.setAttribute(f,"data-mode",u.e=p),D!==u.t&&t.setAttribute(f,"aria-pressed",u.t=D),k!==u.a&&(f.disabled=u.a=k),u},{e:void 0,t:void 0,a:void 0}),f})()}})),t.setAttribute(Ce,"id",ve),t.insert(Ce,()=>Le().detail),t.setAttribute(Ae,"id",me),t.insert(We,be),t.setAttribute(le,"aria-labelledby",me),E.$$click=()=>{fe(!1)},t.setAttribute(E,"aria-describedby",oe),t.insert(E,t.createComponent(o.Show,{get when(){return t.memo(()=>!!b())()&&O()},get children(){return t.createComponent(n.ui.Loader,{size:"small"})}}),Xe),F.$$click=()=>{fe(!0)},t.setAttribute(F,"aria-describedby",oe),t.insert(F,t.createComponent(o.Show,{get when(){return t.memo(()=>!!b())()&&!O()},get children(){return t.createComponent(n.ui.Loader,{size:"small"})}}),Ye),t.setAttribute($e,"id",oe),t.insert($e,()=>O()?"Code Mode default: attaches only the single 'oc' Code Mode MCP server (zero prompt injection; switching reconnects with a plain-text handoff of conversation context).":"Pure ACP opt-out: mcpServers [], zero bridged MCPs, 100% native agy acp (switching reconnects with a plain-text handoff of conversation context)."),t.insert(a,t.createComponent(o.Show,{get when(){return ue().length>0},get children(){var s=at(),m=s.firstChild,C=m.firstChild,f=C.nextSibling,v=m.nextSibling,u=v.nextSibling;return t.setAttribute(C,"id",he),t.insert(f,(()=>{var p=t.memo(()=>pe()>0);return()=>p()?`${pe()} active`:"None"})()),t.setAttribute(v,"aria-labelledby",he),t.insert(v,t.createComponent(o.For,{get each(){return ue()},children:p=>{const D=()=>y()===p.name;return(()=>{var k=st(),_e=k.firstChild,Ze=_e.nextSibling;return k.$$click=()=>{Ke(p.name,!p.enabled)},t.setAttribute(k,"aria-describedby",xe),t.insert(_e,()=>p.name),t.insert(Ze,t.createComponent(o.Show,{get when(){return!D()},get fallback(){return t.createComponent(n.ui.Loader,{size:"small"})},get children(){return t.memo(()=>!!p.disabled)()?"disabled":t.memo(()=>!!p.enabled)()?`${p.type} · ON`:p.type}})),t.effect(Q=>{var Ee=p.enabled,ze=p.disabled||y()!==null;return Ee!==Q.e&&t.setAttribute(k,"aria-pressed",Q.e=Ee),ze!==Q.t&&(k.disabled=Q.t=ze),Q},{e:void 0,t:void 0}),k})()}})),t.setAttribute(u,"id",xe),s}}),Pe),t.insert(Pe,t.createComponent(n.ui.Button,{size:"small",variant:"neutral",icon:"refresh",get busy(){return S()},class:"agy-action-btn",onClick:()=>{Ve()},get children(){return`Models (${h()?.modelCount??9})`}})),t.effect(s=>{var m=Ne(),C=!O(),f=b(),v=O(),u=b();return m!==s.e&&t.setAttribute(P,"data-state",s.e=m),C!==s.t&&t.setAttribute(E,"aria-pressed",s.t=C),f!==s.a&&(E.disabled=s.a=f),v!==s.o&&t.setAttribute(F,"aria-pressed",s.o=v),u!==s.i&&(F.disabled=s.i=u),s},{e:void 0,t:void 0,a:void 0,o:void 0,i:void 0}),a})()}n.add(W.ComposerPill,{id:"controls",order:-10,show(e){if(e.screen.composer.model()?.providerID!==lt)return;const l=e.session.id,g=e.session.directory,[b]=o.untrack(()=>j(l));Oe(l,g),o.untrack(()=>Te(l,g));const d=b(),y=d?.mode??"auto",K=!!(d?.cooldownUntil&&d.cooldownUntil>Date.now());d?.starting&&o.untrack(()=>ae(l,g));let S=`ACP · ${X[y]}`,A;return d?.busy?(S=`ACP · ${X[y]} · Running`,A="success"):d?.starting?S=`ACP · ${X[y]} · Starting...`:K?(S="ACP · Cooldown",A="warning"):d?.lastError?(S=`ACP · ${X[y]} · Error`,A="danger"):d?.connected&&(S=`ACP · ${X[y]} · Connected`,A="success"),{icon:"brain",label:S,title:"Antigravity ACP",tone:A}},menu:e=>Fe(e)});const ce=()=>{const e=n.sessions.current();if(!e)return;const r=e.directory??e.location?.directory;return{sessionID:e.id,directory:r}};return n.add(W.Command,()=>({id:"reset",title:"Antigravity ACP: Reset Session",section:"session",slash:{name:"agy-reset"},run:async()=>{const e=ce();if(!e)return;const r=z(e.sessionID),l=await x().resetSession({sessionID:e.sessionID},M(e.directory));q(e.sessionID,l,r),n.toast.show({title:"Antigravity ACP session reset",variant:"success"})}})),n.add(W.Command,()=>({id:"reload",title:"Antigravity ACP: Reload Models",section:"model",slash:{name:"agy-reload"},run:async()=>{const e=ce(),r=await x().reloadModels({},M(e?.directory));e&&J(e.sessionID,e.directory,!0),n.toast.show({title:"Antigravity models refreshed",description:`${r.modelCount} models available`,variant:"success"})}})),()=>{te.clear(),Y.clear(),H.clear(),L.clear(),_.clear(),Z.clear(),I.clear(),G.clear();for(const e of N.values())clearTimeout(e);N.clear(),B.clear()}}});t.delegateEvents(["click"]);exports.default=ct;
