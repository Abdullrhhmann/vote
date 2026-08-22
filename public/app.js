/* ==========================================================================
   VP Election — weighted panel scoring
   #/        judge scorecard      #/admin   returning officer dashboard

   Storage is the /api endpoint. The officer PIN and panel access codes are
   never sent to the browser: the server checks them and returns a token.
   ========================================================================== */

const app = document.getElementById('app');

let cfg=null, pid=null, voterId=null, isAdmin=false, timer=null;
let mine=null;                       // my submitted ballot {g, n, sc, key}
/* `ballots` is the COUNTED set — approved scorecards only. Every tally, the
   criterion breakdown and the CSV read from it, so nothing unapproved can
   leak into a result. `allBallots` is the officer's review queue. */
let ballots=[];                      // [{vid, g, n, sc}]
let allBallots=[];                   // officer only: every card, with .status
let tallies=null;                    // officer only: {received,pending,approved,rejected}
let counts=null;                     // {gid: n} when standings are hidden
let totalIn=0;                       // scorecard count, always known
let officerToken=null, panelToken=null;
let offline=false, fatal=null;

/* ---------- device-local storage (never leaves this browser) ---------- */
const LS = {
  get(k){ try{ const v=localStorage.getItem('vp:'+k); return v===null?null:JSON.parse(v); }catch(e){ return null; } },
  set(k,v){ try{ localStorage.setItem('vp:'+k,JSON.stringify(v)); return true; }catch(e){ return false; } },
  del(k){ try{ localStorage.removeItem('vp:'+k); }catch(e){} },
};

/* ---------- api ---------- */
async function api(body, opts={}){
  const headers={'Content-Type':'application/json'};
  const tok = opts.token || officerToken;
  if(tok) headers.Authorization='Bearer '+tok;
  const r = await fetch('/api',{method:'POST',headers,body:JSON.stringify(body)});
  let data={};
  try{ data=await r.json(); }catch(e){}
  if(!r.ok) throw Object.assign(new Error(data.error||('Request failed ('+r.status+')')),{status:r.status,code:data.code});
  return data;
}
async function apiState(){
  const q = new URLSearchParams({action:'state'});
  if(voterId) q.set('vid',voterId);
  const headers={};
  if(officerToken) headers.Authorization='Bearer '+officerToken;
  const r = await fetch('/api?'+q,{headers});
  let data={};
  try{ data=await r.json(); }catch(e){}
  if(!r.ok) throw Object.assign(new Error(data.error||('Request failed ('+r.status+')')),{status:r.status,code:data.code});
  return data;
}

/* ---------- utils ---------- */
const rid=n=>Array.from(crypto.getRandomValues(new Uint8Array(n))).map(b=>('0'+(b%36).toString(36)).slice(-1)).join('');
const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const isRTL=s=>/[؀-ۿݐ-ݿ]/.test(String(s||''));
const dirOf=s=>isRTL(s)?' dir="rtl"':' dir="ltr"';
const LETTERS='ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const r1=n=>Math.round(n*10)/10;

/* Candidate photo, falling back to the letter badge when there is no image or
   the file is missing. onerror swaps in the letter so a bad filename degrades
   to the normal look instead of a broken-image icon. */
const photoOf = ci => (cfg && cfg.photos && cfg.photos[ci]) || '';
function avatar(ci, size){
  const src = photoOf(ci), letter = LETTERS[ci] || String(ci+1);
  if(!src) return `<span class="ava ${size}"><span>${letter}</span></span>`;
  /* Resolve the parent BEFORE touching the img: calling this.remove() first
     detaches it, and closest() on a detached node returns null. Assigning
     innerHTML replaces the img anyway, so no removal is needed. */
  return `<span class="ava ${size}"><img src="${esc(src)}" alt=""
    onerror="var a=this.closest('.ava'); if(a) a.innerHTML='<span>${letter}</span>'"></span>`;
}
let toastT;
function toast(m){ const t=document.getElementById('toast'); t.textContent=m; t.classList.add('show');
  clearTimeout(toastT); toastT=setTimeout(()=>t.classList.remove('show'),2600); }

/* ---------- default configuration ---------- */
function defaultCfg(){
  return {
    question:'Vice President Election',
    title:'Score every candidate on each criterion. 1 is weak, 10 is outstanding.',
    seats:2,
    candidates:['','','',''],
    photos:['','','',''],
    expected:60,
    pin:'',
    open:false, showResults:false, allowChange:true, askName:true,
    groups:[
      { id:'high', name:'High Board & Faculty Advisor', weight:50, code:'', criteria:[
        {n:'Leadership',w:20},{n:'Vision & Strategic Thinking',w:15},{n:'Execution / Action Plan',w:15},
        {n:'Problem Solving',w:15},{n:'Communication',w:10},{n:'Team Management',w:10},
        {n:'Organizational Understanding',w:10},{n:'Big Idea',w:5}]},
      { id:'board', name:'Board', weight:25, code:'', criteria:[
        {n:'Teamwork',w:15},{n:'Communication',w:20},{n:'Conflict Management',w:15},
        {n:'Vision',w:20},{n:'Team Analysis & Action Plan',w:30}]},
      { id:'members', name:'Members', weight:25, code:'', criteria:[
        {n:'Vision',w:25},{n:'Planning',w:25},{n:'Overall Confidence',w:15},
        {n:'Action Plan Rating',w:25},{n:'Big Idea Rating',w:10}]}
    ]
  };
}
const groupById = id => cfg && cfg.groups.find(g=>g.id===id);

/* ---------- identity ---------- */
function initVoter(){
  let id = LS.get('me:id');
  if(!id || !/^[a-z0-9]{6,32}$/.test(id)){ id = rid(10); LS.set('me:id',id); }
  voterId = id;
}

/* ---------- load ---------- */
async function loadState(){
  const s = await apiState();
  pid = s.pid || null;
  cfg = s.cfg || null;
  allBallots = s.ballots || [];
  tallies = s.tallies || null;
  counts = s.counts || null;
  if(s.officer) isAdmin = true;

  /* My own card is found before filtering, so a judge whose card is still
     pending or rejected still sees it and can revise — moderation is silent. */
  mine = allBallots.find(b=>b.vid===voterId) || null;

  ballots = s.officer
    ? allBallots.filter(b=>b.status==='approved')
    : allBallots.filter(b=>!b.own);

  totalIn = s.officer ? ballots.length
          : (typeof s.total==='number' ? s.total : ballots.length);
}

/* ---------- scoring maths ---------- */
/* one judge's score for one candidate, 0-100 */
function scoreOf(group, sc, ci){
  const arr = sc[ci]; if(!arr) return null;
  let total=0, wsum=0;
  group.criteria.forEach((c,k)=>{
    const v = arr[k];
    if(typeof v==='number' && v>=1 && v<=10){ total += (v/10)*c.w; wsum += c.w; }
  });
  return wsum ? (total/wsum)*100 : null;
}
function results(){
  const gs = cfg.groups.map(g=>({...g, judges: ballots.filter(b=>b.g===g.id)}));
  const present = gs.filter(g=>g.judges.length>0);
  const wsum = present.reduce((s,g)=>s+g.weight,0) || 1;   // redistribute absent groups' weight

  const rows = cfg.candidates.map((name,ci)=>{
    const parts = gs.map(g=>{
      const vals = g.judges.map(b=>scoreOf(g,b.sc,ci)).filter(v=>v!==null);
      const avg = vals.length ? vals.reduce((a,b)=>a+b,0)/vals.length : null;
      return {id:g.id, name:g.name, weight:g.weight, n:vals.length, avg,
              eff: avg===null?0:(g.weight/wsum), contrib: avg===null?0:avg*(g.weight/wsum)};
    });
    const final = parts.reduce((s,p)=>s+p.contrib,0);
    return {ci, name, parts, final};
  }).sort((a,b)=> b.final-a.final || a.ci-b.ci);

  const seats = Math.min(cfg.seats||2, rows.length);
  const cut = rows[seats-1] ? rows[seats-1].final : 0;
  const EPS = 0.05;
  /* A tie only matters if it straddles the cut line: more candidates are level
     at the cut than there are remaining seats for them. */
  const atCut = rows.filter(r=>Math.abs(r.final-cut)<EPS && r.final>0);
  const above = rows.filter(r=>r.final>cut+EPS).length;
  const tied = ballots.length>0 && atCut.length>1 && above+atCut.length>seats;
  rows.forEach((r,i)=>{ r.win = ballots.length>0 && i<seats && r.final>0;
                        r.tie = tied && Math.abs(r.final-cut)<EPS && r.final>0; });
  return {rows, groups:gs, missing:gs.filter(g=>!g.judges.length), tied, wsum};
}

/* ==========================================================================
   JUDGE
   ========================================================================== */
let jGroup=null, jName='', jScores={}, jTab=0, codeTry='', pickedGroup=null, submitting=false;

const criteriaDone = (g,ci) => (jScores[ci]||[]).filter(v=>typeof v==='number').length;
const candDone = (g,ci) => criteriaDone(g,ci) === g.criteria.length;
function allDone(g){ return cfg.candidates.every((_,ci)=>candDone(g,ci)); }

async function renderJudge(){
  app.className='wrap';

  if(fatal){
    app.innerHTML = masthead(false) + `<div class="card center">
      <div class="eyebrow">Problem</div>
      <h2 style="margin:10px 0 8px">Can't reach the election</h2>
      <p class="muted">${esc(fatal)}</p></div>`;
    return;
  }

  if(!cfg){
    app.innerHTML = masthead(false) + `<div class="card center">
      <div class="eyebrow">Not open yet</div>
      <h2 style="margin:10px 0 8px">No election running</h2>
      <p class="muted">The returning officer hasn't opened scoring. This page refreshes itself.</p></div>
      <div class="foot"><span class="muted mono">SCORING PANEL</span><a class="link" href="#/admin">Officer →</a></div>`;
    return;
  }

  /* already submitted, locked */
  if(mine && !cfg.allowChange){
    const g=groupById(mine.g);
    app.innerHTML = masthead(cfg.open) + `<div class="card center">
      <div class="eyebrow">${esc(g?g.name:'Panel')}</div>
      <div style="padding:18px 0 6px"><div class="stamp">SCORED</div></div>
      <p class="muted">Your scorecard is submitted and locked. Thank you.</p></div>`
      + (cfg.showResults ? resultsCard(false) : '')
      + `<div class="foot"><span class="muted mono">${totalIn} SCORECARDS</span><a class="link" href="#/admin">Officer →</a></div>`;
    return;
  }

  if(!cfg.open && !mine){
    app.innerHTML = masthead(false) + `<div class="card center">
      <div class="eyebrow">Scoring closed</div>
      <h2 style="margin:10px 0 8px">${esc(cfg.question)}</h2>
      <p class="muted">Scoring isn't open right now.</p></div>`
      + (cfg.showResults ? resultsCard(false) : '')
      + `<div class="foot"><span class="muted mono">CLOSED</span><a class="link" href="#/admin">Officer →</a></div>`;
    return;
  }

  /* step 1 — which panel are you on */
  if(!jGroup){
    if(mine){ jGroup = mine.g; jScores = JSON.parse(JSON.stringify(mine.sc)); jName = mine.n||''; }
    else return renderGroupPick();
  }
  const g = groupById(jGroup);
  if(!g){ jGroup=null; return renderGroupPick(); }

  /* step 2 — scorecard */
  const cands = cfg.candidates;
  const ci = Math.min(jTab, cands.length-1);
  const scores = jScores[ci] || [];
  const doneCount = cands.filter((_,i)=>candDone(g,i)).length;

  app.innerHTML = masthead(cfg.open) + `
    <div class="card">
      <div class="eyebrow">${esc(g.name)} · ${g.weight}% of the result</div>
      <h1 style="margin:11px 0 0"${dirOf(cfg.question)}>${esc(cfg.question)}</h1>
      ${cfg.title?`<p class="muted" style="margin-top:9px"${dirOf(cfg.title)}>${esc(cfg.title)}</p>`:''}
    </div>

    <div class="tabs">${cands.map((c,i)=>`<button class="tab${i===ci?' on':''}" data-tab="${i}">
      ${photoOf(i)?`<img class="tab-ph" src="${esc(photoOf(i))}" alt="" onerror="this.remove()">`:''}${LETTERS[i]} · ${esc(c)} ${candDone(g,i)?'<span class="tick">✓</span>':''}</button>`).join('')}</div>

    <div class="card">
      <div class="cand-head">
        ${avatar(ci,'big')}
        <div class="ch-t">
          <h2${dirOf(cands[ci])}>${esc(cands[ci])}</h2>
          <p class="muted" style="margin-top:5px">${criteriaDone(g,ci)} of ${g.criteria.length} criteria scored</p>
        </div>
      </div>
      <div class="sep"></div>
      ${g.criteria.map((c,k)=>`
        <div class="crit">
          <div class="crit-h">
            <div class="crit-n"${dirOf(c.n)}>${esc(c.n)}</div>
            <div class="crit-w">${c.w}%</div>
          </div>
          <div class="scale">${Array.from({length:10},(_,j)=>{
            const v=j+1, on = scores[k]===v;
            return `<button class="sc${on?' on':''}" data-k="${k}" data-v="${v}">${v}</button>`;
          }).join('')}</div>
          <div class="anchors"><span>1 · weak</span><span>10 · outstanding</span></div>
        </div>`).join('')}
    </div>

    ${cfg.askName?`<div class="card flat"><label class="f" for="jn">Your name (optional)</label>
      <input type="text" id="jn" maxlength="28" placeholder="e.g. Sara" value="${esc(jName)}"></div>`:''}

    <div class="row" style="gap:10px">
      ${ci>0?`<button class="btn ghost" id="prev">← ${esc(cands[ci-1])}</button>`:''}
      ${ci<cands.length-1?`<button class="btn ghost" id="next" style="flex:1">${esc(cands[ci+1])} →</button>`:''}
    </div>
    <div style="margin-top:12px">
      <button class="btn wide" id="submit" ${allDone(g)&&!submitting?'':'disabled'}>
        ${submitting?'Saving…':(mine?'Update my scorecard':'Submit scorecard')}</button>
      <p class="prog">${doneCount} of ${cands.length} candidates complete${allDone(g)?' — ready to submit':''}</p>
    </div>
    ${explainerHTML(explainOpen)}
    ${cfg.showResults?resultsCard(false):''}
    <div class="foot"><a class="link" id="switch">Wrong panel? Switch</a><span class="muted mono">${totalIn} IN</span></div>`;

  wireExplainer(renderJudge);
  app.querySelectorAll('.tab').forEach(b=>b.onclick=()=>{ jTab=+b.dataset.tab; renderJudge(); });
  app.querySelectorAll('.sc').forEach(b=>b.onclick=()=>{
    const k=+b.dataset.k, v=+b.dataset.v;
    const arr=(jScores[ci]||[]).slice(); arr[k] = arr[k]===v ? undefined : v;
    jScores[ci]=arr; renderJudge();
  });
  const p=document.getElementById('prev'); if(p) p.onclick=()=>{ jTab=ci-1; window.scrollTo(0,0); renderJudge(); };
  const n=document.getElementById('next'); if(n) n.onclick=()=>{ jTab=ci+1; window.scrollTo(0,0); renderJudge(); };
  const nm=document.getElementById('jn'); if(nm) nm.oninput=e=>jName=e.target.value;
  document.getElementById('switch').onclick=()=>{
    jGroup=null; pickedGroup=null; panelToken=null; LS.del('me:panel'); renderJudge(); };
  document.getElementById('submit').onclick=async ()=>{
    submitting=true; renderJudge();
    try{
      await api({action:'ballot', vid:voterId, g:jGroup, n:(jName||'').slice(0,28), sc:jScores},
                {token: panelToken || undefined});
      LS.set('me:name', jName||''); LS.set('me:group', jGroup);
      submitting=false;
      toast('Scorecard submitted'); window.scrollTo(0,0);
      await loadState(); renderJudge();
    }catch(e){
      submitting=false;
      if(e.status===401){
        /* Panel unlock lapsed — send them back to re-enter the code, keeping
           the scores they already entered. */
        const g0=groupById(jGroup);
        panelToken=null; LS.del('me:panel');
        if(g0&&g0.hasCode){ pickedGroup=g0; codeTry=''; jGroup=null;
          toast('Please re-enter the panel access code'); return renderGroupPick(); }
      }
      toast(e.message||'Could not save. Check connection and try again.');
      renderJudge();
    }
  };
}

function renderGroupPick(){
  app.className='wrap';
  const needCode = pickedGroup && pickedGroup.hasCode;
  app.innerHTML = masthead(cfg.open) + `
    <div class="card">
      <div class="eyebrow">Step 1 of 2</div>
      <h1 style="margin:11px 0 8px">Which panel are you on?</h1>
      <p class="muted">Each panel scores different criteria and carries different weight.</p>
      <div style="margin-top:18px">
        ${cfg.groups.map(g=>`<button class="grp" data-g="${esc(g.id)}">
          <span class="w">${g.weight}%</span>
          <span><span class="g-n"${dirOf(g.name)}>${esc(g.name)}</span>
          <span class="g-d">${g.criteria.length} criteria${g.hasCode?' · code required':''}</span></span>
        </button>`).join('')}
      </div>
      ${needCode?`<div class="sep"></div>
        <label class="f" for="code">Access code for ${esc(pickedGroup.name)}</label>
        <input type="password" id="code" maxlength="12" value="${esc(codeTry)}">
        <div style="margin-top:12px"><button class="btn wide" id="go">Continue</button></div>`:''}
    </div>
    ${explainerHTML(explainOpen)}
    ${cfg.showResults?resultsCard(false):''}
    <div class="foot"><span class="muted mono">SCORING PANEL</span><a class="link" href="#/admin">Officer →</a></div>`;

  wireExplainer(renderGroupPick);
  app.querySelectorAll('.grp').forEach(b=>b.onclick=async ()=>{
    const g=groupById(b.dataset.g);
    if(!g) return;
    if(g.hasCode){ pickedGroup=g; codeTry=''; return renderGroupPick(); }
    /* No code on this panel — still get a token so the server can vouch. */
    try{
      const r=await api({action:'panel-unlock', gid:g.id});
      panelToken=r.token; LS.set('me:panel',{pid,gid:g.id,token:r.token});
    }catch(e){}
    jGroup=g.id; jTab=0; jScores={}; renderJudge();
  });
  const c=document.getElementById('code');
  if(c){ c.focus(); c.oninput=e=>codeTry=e.target.value;
    c.onkeydown=e=>{ if(e.key==='Enter') document.getElementById('go').click(); };
    document.getElementById('go').onclick=async ()=>{
      const btn=document.getElementById('go'); btn.disabled=true;
      try{
        const r=await api({action:'panel-unlock', gid:pickedGroup.id, code:codeTry});
        panelToken=r.token;
        LS.set('me:panel',{pid,gid:pickedGroup.id,token:r.token});
        jGroup=pickedGroup.id; jTab=0; jScores={}; pickedGroup=null; codeTry='';
        renderJudge();
      }catch(e){
        btn.disabled=false;
        toast(e.message||'Wrong code for that panel');
      }
    };
  }
}

/* ==========================================================================
   "HOW IS THIS SCORED?" — the maths, in plain language

   Numbers are pulled from the live config rather than hardcoded, so the
   worked example always matches the real rubric. If the officer changes a
   weight, this explains the new one.
   ========================================================================== */
let explainOpen = false;

function explainerHTML(open){
  const gs = cfg.groups;
  /* Pick the panel with the fewest criteria for the worked example — fewer
     numbers to follow. */
  const g = gs.slice().sort((a,b)=>a.criteria.length-b.criteria.length)[0];
  const two = g.criteria.slice().sort((a,b)=>b.w-a.w).slice(0,2);
  const demo = two.map((c,i)=>({ n:c.n, w:c.w, v:i===0?10:5 }));
  const pts = demo.map(d=>({...d, got: (d.v/10)*d.w }));
  const shown = pts.reduce((s,p)=>s+p.got,0);
  const shownW = pts.reduce((s,p)=>s+p.w,0);

  const blend = gs.map((x,i)=>({ name:x.name, w:x.weight, avg:[85,70,90][i] ?? 80 }));
  const totalW = blend.reduce((s,b)=>s+b.w,0) || 100;
  const finalScore = blend.reduce((s,b)=>s+b.avg*(b.w/totalW),0);

  return `<div class="card explain${open?' open':''}" id="explain">
    <button class="ex-head" id="ex-toggle" aria-expanded="${open?'true':'false'}">
      <span class="ex-q">?</span>
      <span class="ex-t">How is this scored?<span>the maths, in plain words</span></span>
      <span class="ex-caret">${open?'▲':'▼'}</span>
    </button>
    ${!open?'':`
    <div class="ex-body">
      <div class="ex-hero">
        <img src="/brand/team.webp" alt="" loading="lazy" width="568" height="460">
        <p><b>Short version:</b> you give marks out of 10. We turn them into a
          score out of 100. Bigger criteria count for more. Then the three
          panels get mixed together like a recipe. Top ${cfg.seats} win.</p>
      </div>

      <div class="ex-step">
        <span class="ex-num">1</span>
        <div>
          <h3>Your 10 becomes points</h3>
          <p class="muted">Every criterion is worth a slice of 100. Score 10 and you
            hand over the whole slice. Score 5 and you hand over half of it.</p>
          <div class="ex-math">
            ${pts.map(p=>`<div class="ex-row">
              <span class="ex-lbl">${esc(p.n)}</span>
              <span class="ex-op">worth ${r1(p.w)}</span>
              <span class="ex-op">you gave <b>${p.v}</b>/10</span>
              <span class="ex-eq">= ${r1(p.got)} pts</span>
            </div>`).join('')}
            <div class="ex-row ex-total">
              <span class="ex-lbl">Those two together</span>
              <span class="ex-eq">${r1(shown)} out of ${r1(shownW)}</span>
            </div>
          </div>
          <p class="muted" style="margin-top:9px">Do that for all
            ${g.criteria.length} criteria on the <b>${esc(g.name)}</b> panel and you
            land on a score out of 100 for that candidate.</p>
        </div>
      </div>

      <div class="ex-step">
        <span class="ex-num">2</span>
        <div>
          <h3>Your panel gets averaged</h3>
          <p class="muted">You are not alone. Everyone on your panel scores the same
            candidate, and we take the plain average. One harsh judge cannot sink
            anybody, and one generous judge cannot carry them.</p>
        </div>
      </div>

      <div class="ex-step">
        <span class="ex-num">3</span>
        <div>
          <h3>The panels get mixed by weight</h3>
          <p class="muted">Not every panel counts the same. Here is the recipe:</p>
          <div class="ex-math">
            ${blend.map((b,i)=>`<div class="ex-row">
              <span class="ex-chip s${i+1}"></span>
              <span class="ex-lbl">${esc(b.name)}</span>
              <span class="ex-op">${r1(b.w)}% of the result</span>
              <span class="ex-eq">say it averages ${b.avg}</span>
            </div>`).join('')}
            <div class="ex-row ex-total">
              <span class="ex-lbl">Final score</span>
              <span class="ex-eq">${blend.map(b=>`${b.avg}×${r1(b.w/totalW*100)/100}`).join(' + ')} = <b>${r1(finalScore)}</b></span>
            </div>
          </div>
        </div>
      </div>

      <div class="ex-step">
        <span class="ex-num">4</span>
        <div>
          <h3>Highest ${cfg.seats} win</h3>
          <p class="muted">The top ${cfg.seats} scores take the ${cfg.seats===1?'seat':'seats'}.
            If it is a dead heat at the cut-off, nobody gets invented as the winner —
            it says <b>Tied</b> and the officer runs a tiebreak.</p>
        </div>
      </div>

      <div class="note" style="margin-top:4px">
        <b>Why do the numbers move during the night?</b> If a panel has not scored
        yet, we do not count zeros against anyone — that would be unfair to a
        candidate nobody has seen. We share the missing panel's slice among the
        panels that <i>have</i> voted, so the standings shift as more scorecards
        arrive. They settle once everyone is in.
      </div>

      <p class="muted ex-foot">Blank criteria are simply not counted, so a partly
        filled card can never drag a candidate down — but you cannot submit until
        every one is filled, so it never comes up.</p>
    </div>`}
  </div>`;
}

function wireExplainer(rerender){
  const t = document.getElementById('ex-toggle');
  if(t) t.onclick = ()=>{ explainOpen = !explainOpen; rerender(); };
}

/* ---------- results rendering ---------- */
function resultsCard(admin){
  const R = results();
  const max = Math.max(1,...R.rows.map(r=>r.final));
  const gcls = {0:'s1',1:'s2',2:'s3'};
  return `<div class="card${admin?'':' flat'}">
    <div class="eyebrow">Standings</div>
    <h2 style="margin:9px 0 4px">${totalIn} scorecard${totalIn===1?'':'s'} in</h2>
    <div class="sep"></div>
    ${R.missing.length?`<div class="note warn" style="margin-bottom:14px"><b>No scores yet from:</b>
      ${R.missing.map(g=>esc(g.name)).join(', ')}. Their weight is redistributed across the panels that have voted, so these numbers will move.</div>`:''}
    ${R.tied?`<div class="note warn" style="margin-bottom:14px"><b>Too close to call for the last seat.</b> Scores are level within 0.1 — you'll need a tiebreak.</div>`:''}
    <div class="legend">${cfg.groups.map((g,i)=>`<span><b class="${gcls[i]||'s3'}"></b>${esc(g.name)} ${g.weight}%</span>`).join('')}</div>
    <div class="res">${R.rows.map(r=>`
      <div class="res-row">
        <div class="res-head">
          <div class="res-name-wrap">${avatar(r.ci,'sm')}
            <div class="res-name"${dirOf(r.name)}>${esc(r.name)}${r.win?`<span class="badge${r.tie?' tie':''}">${r.tie?'Tied':'Elected'}</span>`:''}</div>
          </div>
          <div class="res-num">${r1(r.final)}<span>/ 100</span></div>
        </div>
        <div class="bar">${r.parts.map((p,i)=>`<i class="${gcls[i]||'s3'}" style="width:${max?(p.contrib/max*100):0}%"></i>`).join('')}</div>
        ${admin?`<div class="gsplit">${r.parts.map(p=>`<span>${esc(p.name.split(' ')[0])}: <b>${p.avg===null?'—':r1(p.avg)}</b> <span style="opacity:.6">(${p.n})</span></span>`).join('')}</div>`:''}
      </div>`).join('')}</div>
  </div>`;
}

/* There is no nav bar. The brand mark and the open/closed status ride along the
   top of whatever the first card on the page is, so nothing sits above the
   content eating height.

   Call sites still write `masthead(x) + ...` into app.innerHTML, so this
   returns '' and finishes the job in a microtask — which runs after that
   assignment has landed and the first card exists. */
function brandStrip(live){
  return `<div class="cardtop">
    <img class="ct-mark" src="/brand/mark.png" alt="Enactus ACU" width="26" height="26">
    <span class="ct-name">Enactus ACU</span>
    <span class="live">${offline
      ?'<span class="dot off"></span>Reconnecting'
      :`<span class="dot${live?'':' off'}"></span>${live?'Scoring open':'Closed'}`}</span>
  </div>`;
}

function masthead(live){
  queueMicrotask(()=>{
    const card = app.querySelector('.card');
    if(!card || card.querySelector('.cardtop')) return;
    card.insertAdjacentHTML('afterbegin', brandStrip(live));
  });
  return '';
}

/* ==========================================================================
   OFFICER DASHBOARD
   ========================================================================== */
let draft=null, setupStep=0, pinTry='';
let revFilter='pending', revOpen=new Set(), revBusy=false;

/* ---------- scorecard review ----------
   Every submitted card, with what the judge actually gave, and a decision.
   Nothing counts until it is approved. */
function reviewCard(){
  const T = tallies || {received:0,pending:0,approved:0,rejected:0};
  const order = {pending:0, approved:1, rejected:2};
  const rows = allBallots.slice().sort((a,b)=>
    (order[a.status]-order[b.status]) || (b.rev||0)-(a.rev||0));
  const shown = revFilter==='all' ? rows : rows.filter(b=>b.status===revFilter);

  const tab = (k,label,n)=>`<button class="rv-tab${revFilter===k?' on':''}" data-rf="${k}">
    ${label}${n!==null?` <b>${n}</b>`:''}</button>`;

  return `<div class="card" id="review">
    <div class="row" style="justify-content:space-between;align-items:flex-start;gap:12px">
      <div>
        <div class="eyebrow">Scorecard review</div>
        <p class="muted" style="margin-top:4px">Approve a card and it starts counting.
          Reject it and it stops. Judges are not told either way.</p>
      </div>
      ${T.pending?`<button class="btn sm" id="rv-all">Approve all ${T.pending} pending</button>`:''}
    </div>

    <div class="rv-tabs">
      ${tab('pending','Pending',T.pending)}
      ${tab('approved','Approved',T.approved)}
      ${tab('rejected','Rejected',T.rejected)}
      ${tab('all','All',T.received)}
    </div>

    ${!shown.length?`<p class="muted center" style="padding:22px 0">
      ${revFilter==='pending'?'Nothing waiting — you are all caught up.':'None in this list.'}</p>`
    :`<div class="rv-list">${shown.map(b=>{
      const g = groupById(b.g);
      const open = revOpen.has(b.vid);
      return `<div class="rv-row ${b.status}">
        <div class="rv-head">
          <span class="rv-dot" title="${b.status}"></span>
          <span class="rv-who">
            <b>${b.n?esc(b.n):'<i>anonymous</i>'}</b>
            <span>${esc(g?g.name:'unknown panel')}</span>
          </span>
          <span class="rv-st">${b.status}</span>
          <button class="rv-exp" data-exp="${esc(b.vid)}">${open?'Hide scores':'See scores'}</button>
        </div>
        ${open?`<div class="rv-scores">
          <div class="scroll"><table class="mx"><thead><tr><th>Criterion</th>
            ${cfg.candidates.map(c=>`<th style="text-align:end">${esc(c)}</th>`).join('')}</tr></thead>
            <tbody>${(g?g.criteria:[]).map((c,k)=>`<tr><td>${esc(c.n)}</td>
              ${cfg.candidates.map((_,ci)=>{
                const v=(b.sc[ci]||[])[k];
                return `<td class="n">${typeof v==='number'?v:'—'}</td>`;
              }).join('')}</tr>`).join('')}
              <tr class="rv-sum"><td><b>Weighted score</b></td>
              ${cfg.candidates.map((_,ci)=>{
                const s = g?scoreOf(g,b.sc,ci):null;
                return `<td class="n"><b>${s===null?'—':r1(s)}</b></td>`;
              }).join('')}</tr>
            </tbody></table></div>
        </div>`:''}
        <div class="rv-act">
          ${b.status!=='approved'?`<button class="btn sm" data-mod="approved" data-vid="${esc(b.vid)}">Approve</button>`:''}
          ${b.status!=='rejected'?`<button class="btn ghost sm" data-mod="rejected" data-vid="${esc(b.vid)}">Reject</button>`:''}
          ${b.status!=='pending'?`<button class="btn ghost sm" data-mod="pending" data-vid="${esc(b.vid)}">Undo</button>`:''}
        </div>
      </div>`;
    }).join('')}</div>`}
  </div>`;
}

function wireReview(){
  app.querySelectorAll('[data-rf]').forEach(b=>b.onclick=()=>{
    revFilter=b.dataset.rf; renderAdmin();
    const el=document.getElementById('review'); if(el) el.scrollIntoView({block:'start'});
  });
  app.querySelectorAll('[data-exp]').forEach(b=>b.onclick=()=>{
    const v=b.dataset.exp;
    revOpen.has(v) ? revOpen.delete(v) : revOpen.add(v);
    renderAdmin();
  });
  app.querySelectorAll('[data-mod]').forEach(b=>b.onclick=async()=>{
    if(revBusy) return; revBusy=true;
    const prev=b.textContent; b.textContent='…';
    try{
      await api({action:'moderate', vid:b.dataset.vid, status:b.dataset.mod});
      await tick();
    }catch(e){
      b.textContent=prev;
      toast(e.message||'Could not save that decision');
      if(e.status===401){ isAdmin=false; officerToken=null; LS.del('me:token'); renderAdmin(); }
    }finally{ revBusy=false; }
  });
  const all=document.getElementById('rv-all');
  if(all) all.onclick=async()=>{
    const n=(tallies||{}).pending||0;
    if(!confirm(`Approve all ${n} pending scorecard${n===1?'':'s'}? They will start counting immediately.`)) return;
    all.disabled=true; all.textContent='Approving…';
    try{
      const r=await api({action:'moderate-bulk', status:'approved', scope:'pending'});
      toast(`${r.changed} scorecard${r.changed===1?'':'s'} approved`);
      await tick();
    }catch(e){ all.disabled=false; toast(e.message||'Could not approve'); }
  };
  const jump=document.getElementById('jump-review');
  if(jump) jump.onclick=()=>{
    revFilter='pending'; renderAdmin();
    const el=document.getElementById('review');
    if(el) el.scrollIntoView({behavior:'smooth', block:'start'});
  };
}

async function renderAdmin(){
  app.className='wrap wide';
  if(fatal){
    app.innerHTML = masthead(false) + `<div class="card center">
      <div class="eyebrow">Problem</div><h2 style="margin:10px 0 8px">Can't reach the election</h2>
      <p class="muted">${esc(fatal)}</p></div>`;
    return;
  }
  if(!cfg) return renderSetup();
  if(!isAdmin) return renderPin();

  const R = results();
  const cnt = cfg.groups.map(g=>({g, n: ballots.filter(b=>b.g===g.id).length}));
  const named = ballots.filter(b=>b.n);
  const T = tallies || {received:allBallots.length, pending:0, approved:ballots.length, rejected:0};

  app.innerHTML = masthead(cfg.open) + `
    <div class="eyebrow">Returning officer</div>
    <h1 style="margin:11px 0 18px"${dirOf(cfg.question)}>${esc(cfg.question)}</h1>

    <div class="stats">
      <div class="stat"><b>${T.received}</b><span>Scorecards in</span></div>
      <div class="stat${T.pending?' warn':''}"><b>${T.pending}</b><span>Awaiting your review</span></div>
      <div class="stat"><b>${T.approved}</b><span>Counting</span></div>
      <div class="stat"><b>${cfg.seats}</b><span>Seats to fill</span></div>
    </div>

    ${T.pending?`<div class="note warn" style="margin-bottom:16px">
      <b>${T.pending} scorecard${T.pending===1?'':'s'} ${T.pending===1?'is':'are'} waiting for you.</b>
      Nothing counts toward the standings until you approve it, so the numbers
      below are built from ${T.approved} card${T.approved===1?'':'s'} only.
      <a class="link" id="jump-review" style="margin-inline-start:6px">Review now ↓</a>
    </div>`:''}

    <div class="card flat" style="padding:14px 16px">
      <div class="row" style="gap:8px">${cnt.map(c=>`<span class="chip"><b>${c.n}</b> ${esc(c.g.name)} · ${c.g.weight}%</span>`).join('')}</div>
    </div>

    ${resultsCard(true)}

    <div class="card">
      <div class="row" style="justify-content:space-between;align-items:center">
        <div><div class="eyebrow">Criterion breakdown</div>
          <p class="muted" style="margin-top:4px">Average 1–10 score per criterion, by panel</p></div>
        <button class="btn ghost sm" id="refresh">Refresh now</button>
      </div>
      <div class="sep"></div>
      ${cfg.groups.map(g=>{
        const js = ballots.filter(b=>b.g===g.id);
        if(!js.length) return `<p class="muted" style="margin-bottom:14px"><b>${esc(g.name)}</b> — no scorecards yet</p>`;
        return `<div style="margin-bottom:20px">
          <h3 class="mono" style="font-size:11px;letter-spacing:.12em;text-transform:uppercase;color:var(--riso);margin-bottom:9px">${esc(g.name)} · ${js.length} judge${js.length===1?'':'s'}</h3>
          <div class="scroll"><table class="mx"><thead><tr><th>Criterion</th><th style="text-align:end">Wt</th>
            ${cfg.candidates.map(c=>`<th style="text-align:end">${esc(c)}</th>`).join('')}</tr></thead><tbody>
            ${g.criteria.map((c,k)=>`<tr><td>${esc(c.n)}</td><td class="n">${c.w}%</td>
              ${cfg.candidates.map((_,ci)=>{
                const vals=js.map(b=>(b.sc[ci]||[])[k]).filter(v=>typeof v==='number');
                return `<td class="n">${vals.length?r1(vals.reduce((a,b)=>a+b,0)/vals.length):'—'}</td>`;
              }).join('')}</tr>`).join('')}
          </tbody></table></div></div>`;
      }).join('')}
    </div>

    ${reviewCard()}

    <div class="card">
      <div class="eyebrow">Controls</div>
      <div style="margin-top:10px">
        ${togHTML('open','Scoring open','Judges can submit and revise',cfg.open)}
        ${togHTML('showResults','Show standings to judges','Otherwise only you see them',cfg.showResults)}
        ${togHTML('allowChange','Allow revising a scorecard','Otherwise it locks after submitting',cfg.allowChange)}
        ${togHTML('askName','Ask for judge name','Optional field on the scorecard',cfg.askName)}
      </div>
    </div>

    <div class="card">
      <div class="eyebrow">Judges ${named.length?`(${named.length} named)`:''}</div>
      ${named.length?`<div class="voters">${named.map(b=>{const g=groupById(b.g);
        return `<span class="chip"><b>${esc(b.n)}</b> · ${esc(g?g.name.split(' ')[0]:'?')}</span>`;}).join('')}</div>`
        :`<p class="muted" style="margin-top:8px">No names collected yet.</p>`}
      <div class="sep"></div>
      <div class="row">
        <button class="btn ghost sm" id="csv">Export CSV</button>
        <button class="btn ghost sm" id="edit">Edit setup</button>
        <button class="btn ghost sm" id="share">Copy judge link</button>
        <button class="btn danger sm" id="reset">Clear all scorecards</button>
      </div>
      <div id="csvbox" style="margin-top:14px"></div>
    </div>

    ${explainerHTML(explainOpen)}

    <div class="foot"><a class="link" href="#/">← Scorecard</a><span class="muted mono">POLL ${esc(String(pid).toUpperCase())}</span></div>`;

  wireExplainer(renderAdmin);
  wireReview();
  document.getElementById('refresh').onclick=tick;
  app.querySelectorAll('.sw').forEach(sw=>sw.onclick=async()=>{
    const k=sw.dataset.k, next=!cfg[k];
    sw.classList.toggle('on',next);            // optimistic, so the switch feels instant
    try{
      const r=await api({action:'toggle', key:k, value:next});
      cfg=r.cfg; renderAdmin();
    }catch(e){
      sw.classList.toggle('on',!next);
      toast(e.message||'Could not save that setting');
      if(e.status===401){ isAdmin=false; officerToken=null; LS.del('me:token'); renderAdmin(); }
    }
  });
  document.getElementById('edit').onclick=()=>{
    draft=JSON.parse(JSON.stringify(cfg));
    draft.pin='';                              // the real PIN never came to the browser
    draft.groups.forEach(g=>{ g.code=''; });
    setupStep=1; renderSetup();
  };
  document.getElementById('share').onclick=async()=>{
    const url=location.origin+location.pathname+'#/';
    try{ await navigator.clipboard.writeText(url); toast('Judge link copied'); }
    catch(e){ toast(url); }
  };
  document.getElementById('reset').onclick=async()=>{
    if(!confirm('Delete every scorecard? This cannot be undone.')) return;
    try{
      const r=await api({action:'clear-ballots'});
      toast(`${r.cleared} scorecard${r.cleared===1?'':'s'} cleared`);
      await tick();
    }catch(e){ toast(e.message||'Could not clear'); }
  };
  document.getElementById('csv').onclick=()=>{
    const R=results();
    const rows=[['FINAL'],['candidate','weighted_score_100', ...cfg.groups.map(g=>g.name+' avg'), 'elected']];
    R.rows.forEach(r=>rows.push([r.name, r1(r.final), ...r.parts.map(p=>p.avg===null?'':r1(p.avg)), r.win?'YES':'']));
    rows.push([],['RAW SCORES'],['judge','panel','candidate','criterion','weight','score_1_10']);
    ballots.forEach(b=>{ const g=groupById(b.g); if(!g) return;
      cfg.candidates.forEach((c,ci)=>g.criteria.forEach((cr,k)=>{
        const v=(b.sc[ci]||[])[k];
        if(typeof v==='number') rows.push([b.n||'anonymous',g.name,c,cr.n,cr.w,v]);
      }));
    });
    const csv=rows.map(r=>r.map(c=>`"${String(c??'').replace(/"/g,'""')}"`).join(',')).join('\n');
    document.getElementById('csvbox').innerHTML=`<label class="f">CSV — select all and copy</label><textarea id="csvt" readonly style="min-height:150px">${esc(csv)}</textarea>`;
    const t=document.getElementById('csvt'); t.focus(); t.select();
    if(navigator.clipboard) navigator.clipboard.writeText(csv).then(()=>toast('CSV copied'),()=>{});
  };
}

function togHTML(k,l,d,on){
  return `<div class="tog"><div><div class="t-l">${l}</div><div class="t-d">${d}</div></div>
    <button class="sw${on?' on':''}" data-k="${k}" role="switch" aria-checked="${!!on}" aria-label="${l}"><i></i></button></div>`;
}

async function renderPin(){
  app.innerHTML = masthead(cfg.open) + `
    <div class="card" style="max-width:420px;margin:8vh auto 0">
      <div class="eyebrow">Officer access</div>
      <h2 style="margin:10px 0 6px">Enter the PIN</h2>
      <p class="muted" style="margin-bottom:16px">Set when the election was created.</p>
      <input type="password" id="pin" inputmode="numeric" maxlength="8" placeholder="••••">
      <div style="margin-top:14px"><button class="btn wide" id="go">Open dashboard</button></div>
      <p class="muted center" style="margin-top:14px"><a class="link" href="#/">← Back to scorecard</a></p></div>`;
  const el=document.getElementById('pin'); el.focus();
  el.oninput=e=>pinTry=e.target.value;
  el.onkeydown=e=>{ if(e.key==='Enter') document.getElementById('go').click(); };
  document.getElementById('go').onclick=async()=>{
    const btn=document.getElementById('go'); btn.disabled=true; btn.textContent='Checking…';
    try{
      const r=await api({action:'officer-login', pin:pinTry});
      officerToken=r.token; isAdmin=true; pinTry='';
      LS.set('me:token',{pid,token:r.token});
      await tick();
    }catch(e){
      btn.disabled=false; btn.textContent='Open dashboard';
      toast(e.message||'Wrong PIN');
    }
  };
}

/* ---------- setup ---------- */
/* Mirrors normalizePhoto() on the server so the preview shows exactly what will
   be saved: a bare filename is treated as living in public/candidates/. */
function phSrc(p){
  const s=String(p||'').trim();
  if(!s) return '';
  if(/^https:\/\//i.test(s) || s.startsWith('/')) return s;
  return '/candidates/'+s.replace(/^candidates\//i,'');
}
const critText = cs => cs.map(c=>`${c.n} | ${c.w}`).join('\n');
function parseCrit(txt){
  return txt.split('\n').map(l=>l.trim()).filter(Boolean).map(l=>{
    const i=l.lastIndexOf('|');
    if(i<0) return {n:l, w:0};
    return {n:l.slice(0,i).trim(), w:parseFloat(l.slice(i+1).replace(/[^\d.]/g,''))||0};
  }).filter(c=>c.n);
}

const weightNoteHTML = sum => Math.abs(sum-100)>0.5
  ? `<div class="note warn">Panel weights total ${r1(sum)}%, not 100. They'll be normalised automatically, but check them.</div>`
  : `<div class="note ok">Panel weights total 100%.</div>`;

function refreshWeightNote(){
  const el=document.getElementById('wnote');
  if(!el || !draft) return;
  el.innerHTML = weightNoteHTML(draft.groups.reduce((s,g)=>s+(+g.weight||0),0));
}
function refreshCritLabel(gi){
  const el=document.getElementById('critlab-'+gi);
  if(!el || !draft) return;
  const cs=(draft.groups[gi].criteria||[]).reduce((s,c)=>s+(+c.w||0),0);
  el.textContent = `Criteria — total ${r1(cs)}${Math.abs(cs-100)>0.5?' (will be normalised)':''}`;
}

async function renderSetup(){
  if(!draft) draft = defaultCfg();
  const editing = setupStep===1;
  const gwSum = draft.groups.reduce((s,g)=>s+(+g.weight||0),0);

  app.innerHTML = masthead(false) + `
    <div class="card" style="max-width:700px;margin:0 auto">
      <div class="eyebrow">${editing?'Edit setup':'New election'}</div>
      <h1 style="margin:11px 0 6px">${editing?'Update the election':'Set up the election'}</h1>
      <p class="muted" style="margin-bottom:20px">Your rubrics are pre-filled. Add the candidate names, set a PIN, done.</p>

      <label class="f" for="q">Title</label>
      <input type="text" id="q" maxlength="120" value="${esc(draft.question)}">
      <div style="height:16px"></div>
      <label class="f" for="ti">Instructions to judges</label>
      <input type="text" id="ti" maxlength="160" value="${esc(draft.title)}">

      <div class="sep"></div>
      <label class="f">Candidates &amp; photos</label>
      <p class="muted" style="margin:-3px 0 12px">Put the images in
        <span class="mono">public/candidates/</span> and type the filename here.
        Leave blank to show the letter instead.</p>
      <div id="clist">${draft.candidates.map((c,i)=>{
        const ph=(draft.photos&&draft.photos[i])||'';
        return `<div class="cand-box">
          <div class="cand-edit"><span class="idx">${LETTERS[i]||i+1}</span>
            <input type="text" data-i="${i}" maxlength="60" placeholder="Candidate ${LETTERS[i]||i+1} full name" value="${esc(c)}">
            <button class="x" data-del="${i}" aria-label="Remove">✕</button></div>
          <div class="cand-photo">
            <input type="text" data-ph="${i}" maxlength="300" placeholder="e.g. ${(c||'name').trim().toLowerCase().split(/\s+/)[0]||'amina'}.jpg" value="${esc(ph)}">
            <span class="ava xs" id="pv-${i}">${ph
              ?`<img src="${esc(phSrc(ph))}" alt="" onerror="var a=this.closest('.ava'); if(a) a.innerHTML='<span>!</span>'">`
              :`<span>${LETTERS[i]||i+1}</span>`}</span>
          </div>
          <div class="ph-note" id="phn-${i}"></div>
        </div>`;
      }).join('')}</div>
      <button class="btn ghost sm" id="addc">+ Add candidate</button>

      <div class="sep"></div>
      <label class="f">Panels, weights &amp; criteria</label>
      <p class="muted" style="margin:-3px 0 12px">One criterion per line, as <span class="mono">Name | weight</span>. Weights inside a panel are normalised, so they don't have to hit exactly 100.</p>
      ${draft.groups.map((g,gi)=>{
        const cs=(g.criteria||[]).reduce((s,c)=>s+(+c.w||0),0);
        return `<div class="gbox">
          <div class="gh">
            <div class="nm"><label class="f">Panel name</label>
              <input type="text" data-gn="${gi}" maxlength="60" value="${esc(g.name)}"></div>
            <div class="wt"><label class="f">Weight %</label>
              <input type="text" data-gw="${gi}" inputmode="numeric" maxlength="3" value="${esc(g.weight)}"></div>
          </div>
          <label class="f">Access code ${editing?'(blank = leave unchanged)':'(optional — blank means anyone can pick this panel)'}</label>
          <input type="text" data-gc="${gi}" maxlength="12" placeholder="${editing&&g.hasCode?'•••• (set)':'e.g. 7788'}" value="${esc(g.code||'')}">
          <div style="height:12px"></div>
          <label class="f" id="critlab-${gi}">Criteria — total ${r1(cs)}${Math.abs(cs-100)>0.5?' (will be normalised)':''}</label>
          <textarea data-gx="${gi}">${esc(critText(g.criteria||[]))}</textarea>
        </div>`;
      }).join('')}
      <div id="wnote">${weightNoteHTML(gwSum)}</div>

      <div class="sep"></div>
      <div class="row">
        <div style="flex:1;min-width:140px"><label class="f" for="pin2">Officer PIN${editing?' (blank = unchanged)':''}</label>
          <input type="text" id="pin2" inputmode="numeric" maxlength="8" placeholder="${editing?'•••• (set)':'4 digits'}" value="${esc(draft.pin)}"></div>
        <div style="flex:1;min-width:120px"><label class="f" for="seats">Seats</label>
          <input type="text" id="seats" inputmode="numeric" maxlength="2" value="${esc(draft.seats)}"></div>
        <div style="flex:1;min-width:120px"><label class="f" for="exp">Judges expected</label>
          <input type="text" id="exp" inputmode="numeric" maxlength="4" value="${esc(draft.expected)}"></div>
      </div>

      <div style="height:18px"></div>
      <button class="btn wide" id="save">${editing?'Save changes':'Create election'}</button>
      ${editing?`<p class="center" style="margin-top:14px"><a class="link" id="cancel">Cancel</a></p>`:''}
      ${editing&&totalIn?`<div class="note warn" style="margin-top:16px">${totalIn} scorecard${totalIn===1?'':'s'} already submitted. Changing criteria or candidate order will scramble them — clear scorecards first if you edit those.</div>`:''}
    </div>`;

  const on=(id,fn)=>{const e=document.getElementById(id); if(e) e.oninput=fn;};
  on('q',e=>draft.question=e.target.value);
  on('ti',e=>draft.title=e.target.value);
  on('pin2',e=>draft.pin=e.target.value.replace(/\D/g,''));
  on('seats',e=>draft.seats=parseInt(e.target.value.replace(/\D/g,''),10)||2);
  on('exp',e=>draft.expected=parseInt(e.target.value.replace(/\D/g,''),10)||60);
  if(!Array.isArray(draft.photos)) draft.photos=[];
  app.querySelectorAll('#clist input[data-i]').forEach(i=>i.oninput=e=>draft.candidates[+e.target.dataset.i]=e.target.value);
  /* Photo box: update the draft and re-point the preview in place, so a typo is
     visible immediately without re-rendering (which would lose focus). */
  app.querySelectorAll('#clist input[data-ph]').forEach(i=>i.oninput=e=>{
    const k=+e.target.dataset.ph, val=e.target.value.trim();
    draft.photos[k]=val;
    const pv=document.getElementById('pv-'+k), note=document.getElementById('phn-'+k);
    if(!pv) return;
    if(!val){ pv.innerHTML=`<span>${LETTERS[k]||k+1}</span>`; if(note){note.textContent='';note.className='ph-note';} return; }
    const img=new Image();
    img.onload=()=>{ pv.innerHTML=''; pv.appendChild(img);
      if(note){ note.textContent='found'; note.className='ph-note good'; } };
    img.onerror=()=>{ pv.innerHTML='<span>!</span>';
      if(note){ note.textContent=`not found at ${phSrc(val)}`; note.className='ph-note bad'; } };
    img.alt=''; img.src=phSrc(val);
  });
  app.querySelectorAll('[data-del]').forEach(b=>b.onclick=()=>{
    if(draft.candidates.length<=2) return toast('Keep at least two candidates');
    const k=+b.dataset.del;
    draft.candidates.splice(k,1);
    draft.photos.splice(k,1);          // keep photos aligned with their candidate
    renderSetup(); });
  document.getElementById('addc').onclick=()=>{
    if(draft.candidates.length>=12) return toast('12 candidates is the max');
    draft.candidates.push(''); draft.photos.push(''); renderSetup(); };
  app.querySelectorAll('[data-gn]').forEach(i=>i.oninput=e=>draft.groups[+e.target.dataset.gn].name=e.target.value);
  /* Weight and criteria edits update their own labels in place. A full
     re-render here would discard whatever else is half-typed in the form. */
  app.querySelectorAll('[data-gw]').forEach(i=>i.oninput=e=>{
    draft.groups[+e.target.dataset.gw].weight=parseFloat(e.target.value.replace(/[^\d.]/g,''))||0;
    refreshWeightNote(); });
  app.querySelectorAll('[data-gc]').forEach(i=>i.oninput=e=>draft.groups[+e.target.dataset.gc].code=e.target.value.trim());
  app.querySelectorAll('[data-gx]').forEach(t=>t.oninput=e=>{
    const gi=+e.target.dataset.gx;
    draft.groups[gi].criteria=parseCrit(e.target.value);
    refreshCritLabel(gi); });

  const cancel=document.getElementById('cancel');
  if(cancel) cancel.onclick=()=>{ draft=null; setupStep=0; renderAdmin(); };

  document.getElementById('save').onclick=async()=>{
    /* Pair each name with its photo BEFORE dropping blanks, otherwise the
       filtered arrays drift and photos land on the wrong candidate. */
    const kept=draft.candidates
      .map((c,i)=>({name:String(c).trim(), photo:(draft.photos||[])[i]||''}))
      .filter(c=>c.name);
    const cands=kept.map(c=>c.name);
    const phts=kept.map(c=>c.photo);
    if(!draft.question.trim()) return toast('Add a title');
    if(cands.length<2) return toast('Add at least two candidates');
    if(draft.seats<1||draft.seats>=cands.length) return toast(`Seats must be between 1 and ${cands.length-1}`);
    /* On an edit, blank keeps the existing PIN (the real one never reached us). */
    if(!(editing && draft.pin==='') && !/^\d{4,8}$/.test(draft.pin))
      return toast('PIN must be 4–8 digits');
    for(const g of draft.groups){
      if(!g.criteria||!g.criteria.length) return toast(`${g.name} has no criteria`);
      if(g.criteria.some(c=>!(c.w>0))) return toast(`Every criterion in ${g.name} needs a weight`);
    }
    const btn=document.getElementById('save'); btn.disabled=true; btn.textContent='Saving…';
    try{
      const r=await api({
        action: editing?'update':'create',
        cfg: {...draft, candidates:cands, photos:phts},
      });
      pid=r.pid; cfg=r.cfg;
      if(r.token){ officerToken=r.token; LS.set('me:token',{pid,token:r.token}); }
      isAdmin=true; draft=null; setupStep=0;
      toast(editing?'Setup updated':'Election created — now open scoring');
      await tick();
    }catch(e){
      btn.disabled=false; btn.textContent=editing?'Save changes':'Create election';
      toast(e.message||'Could not save. Try again.');
    }
  };
}

/* ==========================================================================
   ROUTER
   ========================================================================== */
const route=()=>location.hash.startsWith('#/admin')?'admin':'judge';

async function tick(){
  try{
    await loadState();
    offline=false; fatal=null;
  }catch(e){
    if(e.code==='NO_DB'){ fatal=e.message; }
    else { offline=true; }
    if(!cfg && fatal){ return route()==='admin'?renderAdmin():renderJudge(); }
    if(offline && cfg) { /* keep showing the last good state */ }
  }
  if(route()==='admin' && (draft||setupStep)) return;      // don't stomp a form in progress
  if(route()==='judge' && jGroup && !mine) return;          // don't stomp a scorecard in progress
  if(route()==='judge' && submitting) return;
  route()==='admin' ? renderAdmin() : renderJudge();
}
function loop(){
  clearInterval(timer);
  timer=setInterval(()=>{ if(!document.hidden) tick(); }, route()==='admin'?5000:15000);
}
window.addEventListener('hashchange',()=>{ draft=null; setupStep=0; tick(); loop(); });
document.addEventListener('visibilitychange',()=>{ if(!document.hidden) tick(); });

(async function start(){
  app.innerHTML=`<div class="card center" style="margin-top:12vh"><div class="eyebrow">Loading</div>
    <h2 style="margin-top:10px">Opening the scoring panel…</h2></div>`;
  initVoter();
  const saved=LS.get('me:token');
  const n=LS.get('me:name'); if(n) jName=n;
  await tick();
  /* Restore a panel unlock so a returning judge can revise without re-entering
     the code. Tokens are scoped to this election, so check the pid. */
  const sp=LS.get('me:panel');
  if(sp && sp.pid===pid && sp.token) panelToken=sp.token;
  /* Restore officer access only if the token is for this same election. */
  if(saved && saved.pid===pid && saved.token){
    officerToken=saved.token;
    try{ await loadState(); if(isAdmin && route()==='admin') renderAdmin(); }catch(e){}
  }
  loop();
})();
