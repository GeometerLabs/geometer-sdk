/**
 * The MCP App page `ui://geometer/line-hud`: the small frame an AI tool shows in its chat so that a person can see one step the AI
 * wants to take, and answer it. It follows "Draw the line": three fields divided by a leaning line (goes ahead, needs approval,
 * blocked), and the step is a point that sits in one of them. The ids in the code and the protocol stay `goes_ahead`,
 * `waits_for_person` and `stopped`; only the words that people read say "Needs approval" and "Blocked".
 *
 * One self-contained page: no requests, no fonts to load, and text from a message only ever reaches `textContent`.
 *
 * It speaks the MCP Apps protocol (JSON-RPC over postMessage with the host):
 * - sends `ui/initialize`, `ui/notifications/initialized`, `ui/notifications/size-changed`, and `ui/message` (the person's answer);
 * - reads `ui/notifications/tool-input`, `tool-result` (from `handoff_preview` or `plugin_compose`), `tool-cancelled` and
 *   `host-context-changed` (the theme).
 * Until something arrives it shows an invented sample, marked as one.
 *
 * The page does not run or block anything. An answer is a message in the chat, and the page says so beside the buttons.
 *
 * The tests reject a few words and one character in the whole page, comments and CSS included, so lengths here never use percentages.
 */

/** The marks of the sites (PlaceMark.tsx): the shape alone tells the three places apart. */
const MARKS = `<svg hidden>
<symbol id="m-in" viewBox="0 0 28 28"><circle cx="14" cy="14" r="13" fill="currentColor"/><path class="cut" d="m8 14.6 4.1 4.1 7.9-8.8"/></symbol>
<symbol id="m-on" viewBox="0 0 28 28"><circle class="ring" cx="14" cy="14" r="11.7"/><path d="M14 1a13 13 0 0 0 0 26Z" fill="currentColor"/></symbol>
<symbol id="m-out" viewBox="0 0 28 28"><circle class="ring" cx="14" cy="14" r="11.7"/><path class="ring" d="m5.7 22.3 16.6-16.6"/></symbol>
</svg>`;

const use = (name: string) => `<svg class="mk" aria-hidden="true"><use href="#m-${name}"/></svg>`;

const CSS = `
:root{color-scheme:light dark;--zone:light-dark(#d8d4ff,#302b66);--rule:light-dark(#5a43d4,#b1b2fe);--after:light-dark(#2c1a86,#121038);--tint:light-dark(#f4f3ff,#131423);--ink:light-dark(#0d1321,#eef1f8);--canvas:light-dark(#ffffff,#0a0d16);--muted:light-dark(#465064,#b8bfd0);--line:light-dark(#cfd3de,#343b52);--on-rule:light-dark(#ffffff,#0d1321);--ok:light-dark(#0a5c3d,#8af0c0);--wait:light-dark(#6b4400,#f2c14e);--no:light-dark(#a01c12,#ff8a73)}
*{box-sizing:border-box;margin:0;padding:0}
[hidden]{display:none!important}
body{font:1rem/1.45 'DM Sans',system-ui,-apple-system,sans-serif;background:var(--canvas);color:var(--ink);overflow-wrap:anywhere}
main{max-width:60rem;margin:0 auto}
.mk{width:1.25rem;height:1.25rem;flex:none}
.ring{fill:none;stroke:currentColor;stroke-width:2.6}
.cut{fill:none;stroke:var(--canvas);stroke-width:2.8}
.stage{position:relative;overflow:hidden;container-type:inline-size}
.stage ul{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));list-style:none}
.stage li{position:relative;isolation:isolate;display:grid;grid-template-rows:4rem auto;justify-items:center;align-content:start;padding:.75rem .25rem .8rem;text-align:center;font-size:.875rem;line-height:1.25;min-height:8rem}
.stage li::before{content:"";position:absolute;z-index:-1;inset:0 -1px 0 0;transform:skewX(-9deg);background:var(--zone)}
.stage li:nth-child(1)::before{left:-2rem}
.stage li:nth-child(2){color:var(--on-rule);--canvas:var(--rule)}
.stage li:nth-child(2)::before{background:var(--rule)}
.stage li:nth-child(3){color:#fff;--canvas:var(--after)}
.stage li:nth-child(3)::before{background:var(--after);right:-2rem}
.stage li>.mk{align-self:center;width:1.5rem;height:1.5rem;translate:.3rem}
.stage li span{translate:-.3rem;text-wrap:balance}
.stage li[aria-current]{font-weight:700;font-size:1rem}
.stage li[aria-current]>.mk{visibility:hidden}
.point{position:absolute;top:.75rem;left:calc(33.333cqw * var(--i,1) + 16.667cqw - 1.7rem);width:4rem;height:4rem;border-radius:999px;background:var(--canvas);display:grid;place-items:center;transition:left .5s cubic-bezier(.2,.8,.2,1)}
.point .mk{width:3rem;height:3rem}
.point[data-p=goes_ahead]{color:var(--ok)}
.point[data-p=waits_for_person]{color:var(--wait)}
.point[data-p=stopped]{color:var(--no)}
.sheet{padding:1.25rem 1.25rem 1.5rem;display:grid;grid-template-columns:minmax(0,1fr);gap:1.1rem}
h1{font-size:1.4rem;line-height:1.2;font-weight:600;letter-spacing:-.025em;text-wrap:balance}
h1.long{font-size:1.0625rem;line-height:1.35;letter-spacing:0}
h2{font-size:1rem;font-weight:700}
.sub{color:var(--muted);font-size:.9375rem;margin-top:.4rem}
.verdict{font-size:1.0625rem;line-height:1.45}
.verdict b{display:flex;align-items:center;gap:.5rem;font-size:1.3rem;line-height:1.25;letter-spacing:-.02em;margin-bottom:.3rem}
.verdict .goes_ahead{color:var(--ok)}
.verdict .waits_for_person{color:var(--wait)}
.verdict .stopped{color:var(--no)}
.facts{display:grid;gap:1.1rem}
.facts section{border-top:1px solid var(--line);padding-top:.8rem}
ul.open{list-style:none;margin-top:.3rem}
ul.open li{display:grid;grid-template-columns:auto minmax(0,1fr);gap:.55rem;padding:.2rem 0}
ul.open .mk{width:.85rem;height:.85rem;margin-top:.3rem;color:var(--wait)}
ul.open li>div>small{display:block;color:var(--muted);font-size:.875rem}
p.body{margin-top:.3rem}
.acts{display:flex;flex-wrap:wrap;gap:.65rem}
button{font:inherit;cursor:pointer;color:var(--ink);background:var(--canvas)}
.act{display:inline-flex;align-items:center;justify-content:center;gap:.55rem;flex:1 1 auto;white-space:nowrap;max-width:16rem;min-height:3rem;padding:.4rem .9rem;border:2px solid var(--ink);border-radius:999px;font-weight:600}
.act:disabled{cursor:not-allowed;color:var(--muted);border-color:var(--line)}
.act:disabled .mk{color:var(--muted)}
.act .go{color:var(--ok)}
.act .no{color:var(--no)}
.ack{display:flex;gap:.6rem;align-items:flex-start;cursor:pointer;margin-bottom:.8rem}
.ack input{width:1.25rem;height:1.25rem;flex:none;accent-color:var(--rule);margin-top:.1rem}
.note{color:var(--muted);font-size:.875rem;margin-top:.7rem}
.alert{display:flex;gap:.6rem;border:2px solid var(--no);padding:.7rem .85rem;margin-bottom:.8rem}
.alert .mk{color:var(--no)}
.more{border-top:1px solid var(--line)}
details{border-bottom:1px solid var(--line)}
summary{cursor:pointer;padding:.7rem 0;font-size:.9375rem;font-weight:600}
details>ul,details>dl,details>p{padding:0 0 .8rem;font-size:.875rem}
details>ul{padding-left:1.1rem}
dl{display:grid;grid-template-columns:minmax(0,1fr);gap:.1rem}
dt{color:var(--muted)}
dd{margin-bottom:.5rem}
.samples{display:flex;flex-wrap:wrap;gap:.4rem;align-items:center}
.samples h2{width:100vw;max-width:100cqw;font-size:.875rem;font-weight:400;color:var(--muted)}
.samples button{min-height:2.25rem;padding:0 .85rem;border:1px solid var(--line);border-radius:999px;font-size:.875rem}
.samples button[aria-pressed=true]{background:var(--ink);border-color:var(--ink);color:var(--canvas)}
:focus-visible{outline:3px solid var(--rule);outline-offset:3px}
.verdict:focus:not(:focus-visible){outline:none}
.sheet{container-type:inline-size}
@media (min-width:600px){
.sheet{padding:1.5rem 2rem 2rem;gap:1.35rem}
h1{font-size:1.75rem}
h1.long{font-size:1.125rem}
.facts{grid-template-columns:repeat(2,minmax(0,1fr));gap:2rem}
dl{grid-template-columns:11rem minmax(0,1fr);column-gap:1rem}
dd{margin-bottom:.2rem}
.stage li{font-size:1rem}
.stage li[aria-current]{font-size:1.125rem}
}
@media (prefers-reduced-motion:reduce){.point{transition:none}}
`;

const BODY = `<main>
${MARKS}
<div class="stage">
<ul aria-label="The three places a step can go">
<li data-p="goes_ahead">${use("in")}<span>Goes ahead</span></li>
<li data-p="waits_for_person">${use("on")}<span>Needs approval</span></li>
<li data-p="stopped">${use("out")}<span>Blocked</span></li>
</ul>
<div class="point" id="point" aria-hidden="true">${use("on")}</div>
</div>
<div class="sheet">
<header><h1 id="action"></h1><p class="sub" id="sub"></p></header>
<p class="verdict" id="verdict" tabindex="-1" role="status"></p>
<div class="facts" id="facts">
<section id="s-open"><h2 id="h-open">Not known yet</h2><ul class="open" id="open"></ul><p class="body" id="none"></p></section>
<section id="s-undo"><h2>Can it be undone?</h2><p class="body" id="undo"></p></section>
</div>
<div id="answer">
<div class="alert" id="failed" role="alert" hidden>${use("out")}<p>Your answer did not reach the chat. Nothing was decided. You can try again.</p></div>
<label class="ack" id="ack"><input type="checkbox" id="ack-box"><span>I have read what is not known and whether this can be undone.</span></label>
<div class="acts" id="acts">
<button type="button" class="act" id="allow"><svg class="mk go" aria-hidden="true"><use href="#m-in"/></svg>Approve</button>
<button type="button" class="act" id="stop"><svg class="mk no" aria-hidden="true"><use href="#m-out"/></svg>Decline</button>
<button type="button" class="act" id="again">Start the sample again</button>
</div>
<p class="note" id="note"></p>
</div>
<div class="more" id="more">
<details id="d-facts"><summary id="facts-title"></summary><ul id="checked"></ul></details>
<details id="d-tech"><summary>Details for the technical team</summary><dl id="tech"></dl></details>
</div>
<div class="samples" id="samples" role="group" aria-labelledby="samples-title">
<h2 id="samples-title">Look at another sample</h2>
<button type="button" data-combo="combo.active-oversight">Alerts and approvals</button>
<button type="button" data-combo="combo.software-factory">Software</button>
<button type="button" data-combo="combo.traceable-truth">Research and writing</button>
<button type="button" data-combo="combo.embodied-service">Calls and robots</button>
</div>
</div>
</main>`;

const SCRIPT = String.raw`
const $=(id)=>document.getElementById(id);
const el=(tag,text)=>{const n=document.createElement(tag);if(text!==undefined)n.textContent=text;return n};
const list=(v)=>Array.isArray(v)?v.filter((x)=>typeof x==='string'):[];
const things=(n)=>n===1?'1 thing':n+' things';
const PLACES={goes_ahead:['Goes ahead',0,'in'],waits_for_person:['Needs approval',1,'on'],stopped:['Blocked',2,'out']};
const NAMES={'pr-assumption-lens':'Code changes','intent-collision-radar':'Two AIs on one project','legible-handoff':'Steps AI takes in your tools','calm-oncall':'Alerts at night','operator-flight-check':'Practice for approvers','bracket-research':'Customer interviews','reality-anchor':'Reports and memos','sovereign-second-brain':'Private notes','voice-tempo-guard':'Calls and kiosks','proxemic-affordance-sim':'Robots near people (simulation)'};

/* Invented samples, in the shape of a handoff_preview result. */
const SAMPLES={
'combo.active-oversight':{place:'waits_for_person',action:'Lock a payroll account that signed in from a new country at 2:14 at night',unknowns:['Whether this person is travelling'],assumptions:['That somebody else signed in, not the account owner'],irreversible:false,undoNote:'The account can be unlocked again. Work missed in the meantime does not come back.',facts:['The sign-in came from a country not seen before on this account','The time was 2:14 at night'],plugins:['legible-handoff','calm-oncall','operator-flight-check']},
'combo.software-factory':{place:'waits_for_person',action:'Change the sign-in code and send it for review',why:'This needs approval because it changes how people sign in, and the AI guessed 1 thing.',assumptions:['That people stay signed in as long as before'],irreversible:false,facts:['6 files changed','The tests passed'],plugins:['pr-assumption-lens','legible-handoff','intent-collision-radar']},
'combo.traceable-truth':{place:'goes_ahead',action:'Add 14 exact quotes, each with its source, to the interview report',irreversible:false,facts:['Each quote points to the place in the interview where it was said'],plugins:['bracket-research','reality-anchor','sovereign-second-brain']},
'combo.embodied-service':{place:'stopped',action:'Move the robot to 32 cm from a person, in a simulation',why:'Your rules block a robot closer than 45 cm to a person.',irreversible:false,facts:['The distance reading is new: 32 cm'],plugins:['legible-handoff','voice-tempo-guard','proxemic-affordance-sim']}
};

/* What is on screen. kind: sample, live, checking, composing, rules or error. */
let view,args={},answer='',sending=false,failed=false,turn=0;

function why(d){
if(d.why)return d.why;
if(d.place==='stopped')return d.reason||'A rule blocks this.';
if(d.place==='goes_ahead')return d.irreversible===false?'Nothing in it is guessed or unknown, and it can be undone.':'Nothing in it is guessed or unknown.';
const c=d.counts||{},causes=[];
if(d.irreversible)causes.push('it cannot be undone');
if(d.unknowns.length)causes.push(things(d.unknowns.length)+(d.unknowns.length===1?' is':' are')+' not known');
if(d.assumptions.length)causes.push('the AI guessed '+things(d.assumptions.length));
if(c.rapid_streak_count>=5)causes.push('you have approved '+c.rapid_streak_count+' steps in quick succession');
if(c.unaided_drills_completed<c.required_unaided_drills)causes.push('the approver still has practice to do');
if(!causes.length)return d.reason||'A rule requires approval.';
const last=causes.pop();
return 'This needs approval because '+(causes.length?causes.join(', ')+' and ':'')+last+'.';
}

function normal(d){return Object.assign({},d,{unknowns:list(d.unknowns),assumptions:list(d.assumptions),facts:list(d.facts),plugins:list(d.plugins)})}
function show(next){view=next;answer='';sending=false;failed=false;turn++;$('ack-box').checked=false;document.querySelectorAll('details').forEach((d)=>d.open=false);render()}
function sample(id){const s=SAMPLES[id];show(normal(Object.assign({kind:'sample',combo:id,tech:{selection:id,plugins:s.plugins.join(', ')}},s)))}

function render(){
const d=view,kind=d.kind,real=kind==='live';
const step=real||kind==='sample';
const place=answer==='allow'?'goes_ahead':answer==='stop'?'stopped':step?d.place:kind==='rules'||kind==='composing'?'':'waits_for_person';

document.querySelectorAll('.stage li[data-p]').forEach((li)=>{const on=li.getAttribute('data-p')===place;if(on)li.setAttribute('aria-current','true');else li.removeAttribute('aria-current')});
const point=$('point');point.hidden=!place;
if(place){point.setAttribute('data-p',place);point.style.setProperty('--i',PLACES[place][1]);point.querySelector('use').setAttribute('href','#m-'+PLACES[place][2])}

$('action').textContent=d.action;$('action').classList.toggle('long',d.action.length>120);
$('sub').textContent=kind==='sample'?'A sample that shows how this looks. Nothing has been received yet.':kind==='rules'||kind==='composing'?'Rules for a kind of job. The AI is not asking to take a step.':'The AI wants to take this step.';

let head,text;
if(answer){head=answer==='allow'?'You approved it.':'You declined it.';text=kind==='sample'?'This was a sample answer.':'Your answer is in the chat.'}
else if(step){head=PLACES[d.place][0]+'.';text=why(d)}
else if(kind==='composing'){head='Not ready yet.';text='The rules have not arrived.'}
else if(kind==='checking'){head='Not checked yet, so it does not go ahead.';text='The answer has not arrived.'}
else if(kind==='error'){head='Not checked, so it does not go ahead.';text='Nothing should go ahead until this step has been checked.'}
else{head='Rules put together.';text=d.plugins.length===1?'They cover 1 kind of job.':'They cover '+d.plugins.length+' kinds of job.'}
const title=el('b');if(place){const mk=point.querySelector('svg').cloneNode(true);mk.setAttribute('class','mk '+place);title.append(mk)}title.append(head);
$('verdict').replaceChildren(title,text);

/* Not known yet: what is missing, then what the AI guessed. A rules result lists its kinds of job in the same place. */
const rows=kind==='rules'?d.plugins.map((p)=>[NAMES[p]||p,'','on']):d.unknowns.map((t)=>[t,'','on']).concat(d.assumptions.map((t)=>[t,'The AI is guessing this','on']));
$('h-open').textContent=kind==='rules'?'What they cover':'Not known yet';
$('open').replaceChildren(...rows.map(([t,hint])=>{const li=el('li'),mk=$('point').querySelector('svg').cloneNode(true),box=el('div',t);mk.querySelector('use').setAttribute('href','#m-on');if(hint)box.append(el('small',hint));if(kind!=='rules')li.append(mk);else li.style.display='block';li.append(box);return li}));
$('none').textContent=rows.length?'':'The AI listed nothing.';$('none').hidden=rows.length>0;
$('s-open').hidden=!(step||kind==='rules');
$('s-undo').hidden=!step;
$('undo').textContent=d.irreversible===true?'No. The AI says it cannot be taken back.':d.irreversible===false?(d.undoNote||'Yes. The AI says it can be undone.'):'Not said. Treat it as something that cannot be undone.';
$('facts').hidden=!(step||kind==='rules');
if(kind==='error'&&d.message){$('facts').hidden=false;$('s-open').hidden=false;$('h-open').textContent='What went wrong';$('open').replaceChildren();$('none').textContent=d.message;$('none').hidden=false}

/* The answer. Strictest wins, so a blocked step has no button that lets it through. */
const waits=step&&d.place==='waits_for_person'&&!answer,goes=step&&d.place==='goes_ahead'&&!answer;
const needsAck=waits&&Boolean(d.ack);
$('answer').hidden=!(step||kind==='rules');
$('failed').hidden=!failed;
$('ack').hidden=!needsAck;
$('allow').hidden=!waits;
$('allow').disabled=sending||(needsAck&&!$('ack-box').checked);
$('stop').hidden=!(waits||goes);
$('stop').disabled=sending;
$('again').hidden=!(kind==='sample'&&answer);
$('acts').hidden=!(waits||goes||(kind==='sample'&&answer));
let note='';
if(kind==='rules')note='Nothing here needs an answer.';
else if(sending)note='Sending your answer to the chat.';
else if(!answer&&d.place==='stopped')note='There is nothing to approve. It stays blocked.';
else if(kind==='sample')note=answer?'Nothing was sent.':(goes?'You do not have to do anything. ':'')+'This is a sample, so no answer is sent.';
else if(real)note=answer?'This page does not run or block the step.':(goes&&!failed?'You do not have to do anything. ':'')+'Your answer goes to the chat as a message. This page does not run or block the step.';
$('note').textContent=note;

$('d-facts').hidden=!(step&&d.facts.length);
$('facts-title').textContent='What the AI says it checked ('+d.facts.length+')';
$('checked').replaceChildren(...d.facts.map((f)=>el('li',f)));
const tech=Object.entries(d.tech||{}).filter(([,v])=>v!==undefined&&v!=='');
$('d-tech').hidden=!tech.length;
$('tech').replaceChildren(...tech.flatMap(([k,v])=>[el('dt',k.replace(/_/g,' ')),el('dd',typeof v==='object'?JSON.stringify(v):String(v))]));
$('more').hidden=$('d-facts').hidden&&$('d-tech').hidden;
$('samples').hidden=kind!=='sample';
document.querySelectorAll('button[data-combo]').forEach((b)=>b.setAttribute('aria-pressed',String(b.getAttribute('data-combo')===d.combo)));
}

/* The host. Only the frame that holds this page is listened to. */
const host=window.parent===window?null:window.parent;
const post=(message)=>{if(host)host.postMessage(Object.assign({jsonrpc:'2.0'},message),'*')};
const waiting=new Map();let lastId=0;
function request(method,params){return new Promise((ok,no)=>{const id=++lastId;waiting.set(id,{ok,no});setTimeout(()=>{if(waiting.delete(id))no(new Error('No reply'))},30000);post({id,method,params})})}

async function decide(choice){
if(view.kind==='sample'){answer=choice;render();$('verdict').focus();return}
const mine=turn;sending=true;failed=false;render();
const quoted=JSON.stringify(view.action.length>200?view.action.slice(0,200)+'...':view.action);
const text=(choice==='allow'?'My answer: approved. Go ahead with this step: ':'My answer: declined. Do not take this step: ')+quoted;
try{const result=await request('ui/message',{role:'user',content:[{type:'text',text}]});if(result&&result.isError)throw new Error('Refused');if(mine!==turn)return;answer=choice}
catch(e){if(mine!==turn)return;failed=true}
sending=false;render();$(failed?(choice==='allow'?'allow':'stop'):'verdict').focus();
}

function result(r){
const s=r&&r.structuredContent||{},said=(r&&Array.isArray(r.content)&&r.content[0]&&r.content[0].text)||'';
const action=typeof args.action_summary==='string'?args.action_summary:(/^Action: (.*)$/m.exec(said)||[])[1]||'A step the AI wants to take';
if(r&&!r.isError&&Object.hasOwn(PLACES,s.place))return show(normal({kind:'live',place:s.place,action,reason:s.reason,unknowns:s.unknowns,assumptions:s.assumptions,facts:s.anchored_facts,plugins:s.active_plugins,counts:s.counts,irreversible:args.irreversible,ack:s.consequence_prompt_required,tech:{place:s.place,disposition:s.disposition,reason:s.reason,consequence_prompt_required:s.consequence_prompt_required,plugins:list(s.active_plugins).join(', '),counts:s.counts}}));
if(r&&!r.isError&&s.bundle_id)return show(normal({kind:'rules',action:s.title||s.bundle_id,plugins:s.active_plugins,tech:{bundle_id:s.bundle_id,digest:s.digest,plugins:list(s.active_plugins).join(', ')}}));
fail(action,s.error||said);
}
function fail(action,message){show(normal({kind:'error',action,message:String(message||'No answer came back.')}))}

function context(c){if(c&&(c.theme==='light'||c.theme==='dark'))document.documentElement.style.colorScheme=c.theme}

window.addEventListener('message',(event)=>{
const m=event.data;
if(!host||event.source!==host||!m||m.jsonrpc!=='2.0')return;
if(!m.method){const p=waiting.get(m.id);if(p){waiting.delete(m.id);if(m.error)p.no(m.error);else p.ok(m.result)}return}
const p=m.params||{};
if(m.method==='ui/notifications/tool-input'){args=p.arguments||{};const step=typeof args.action_summary==='string';show(normal({kind:step?'checking':'composing',action:step?args.action_summary:'Putting your rules together'}))}
else if(m.method==='ui/notifications/tool-result')result(p);
else if(m.method==='ui/notifications/tool-cancelled')fail(view.kind==='checking'?view.action:'A step the AI wanted to take','The check was cancelled.');
else if(m.method==='ui/notifications/host-context-changed')context(p);
else if(m.id!==undefined){if(m.method==='ui/resource-teardown'||m.method==='ping')post({id:m.id,result:{}});else post({id:m.id,error:{code:-32601,message:'Method not found'}})}
});

document.querySelectorAll('button[data-combo]').forEach((b)=>b.addEventListener('click',()=>sample(b.getAttribute('data-combo'))));
$('allow').addEventListener('click',()=>decide('allow'));
$('stop').addEventListener('click',()=>decide('stop'));
$('again').addEventListener('click',()=>{sample(view.combo);$('verdict').focus()});
$('ack-box').addEventListener('change',render);
sample('combo.active-oversight');

if(host){
request('ui/initialize',{protocolVersion:'2026-01-26',appInfo:{name:'geometer-line-hud',version:'0.2.0'},appCapabilities:{}}).then((r)=>{
context(r&&r.hostContext);
post({method:'ui/notifications/initialized',params:{}});
new ResizeObserver(()=>post({method:'ui/notifications/size-changed',params:{width:Math.ceil(document.body.getBoundingClientRect().width),height:Math.ceil(document.body.getBoundingClientRect().height)}})).observe(document.body);
},()=>{});
}
`;

/** Renders the whole page as one string, for `resources/read`. */
export function renderLineHudHtml(): string {
  return [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    "<title>Geometer: one step on the line</title>",
    `<style>${CSS}</style>`,
    "</head>",
    "<body>",
    BODY,
    `<script>${SCRIPT}</script>`,
    "</body>",
    "</html>",
  ].join("\n");
}
