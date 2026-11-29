function apiBase() {
  const port = window.location.port;
  if (port === '3000' || port === '') return '';
  return `${window.location.protocol}//${window.location.hostname}:3000`;
}
async function api(url, options={}) {
  const fullUrl = url.startsWith('http') ? url : `${apiBase()}${url}`;
  const res = await fetch(fullUrl, { credentials: 'include', ...options });
  const data = await res.json().catch(()=>({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}
function showToast(message, type='info') {
  const el = document.getElementById('toast'); if (!el) return;
  el.textContent = message; el.dataset.type=type; el.classList.add('show');
  clearTimeout(window.__toast); window.__toast=setTimeout(()=>el.classList.remove('show'),3500);
}
function esc(value=''){return String(value).replace(/[&<>'"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));}
function initials(name=''){return name.split(/\s+/).filter(Boolean).slice(0,2).map(x=>x[0]).join('').toUpperCase();}
function renderSidebar(active='Dashboard') {
  const side=document.getElementById('sidebar'); if(!side) return;
  side.innerHTML=`<div class="brand"><div class="brand-mark">✓</div><div><div class="brand-title">VOTEXA</div><div class="brand-sub">Online Voting System</div></div></div>
  <nav class="nav">
  <a href="dashboard.html" class="${active==='Dashboard'?'active':''}"><span class="icon">⌂</span><span>Dashboard</span></a>
  <a href="positions.html" class="${active==='My Election'?'active':''}"><span class="icon">▣</span><span>My Election</span></a>
  <a href="candidates.html" class="${active==='Candidates'?'active':''}"><span class="icon">♙</span><span>Candidates</span></a>
  <a href="my-vote.html" class="${active==='My Vote'?'active':''}"><span class="icon">✓</span><span>My Vote</span></a>
  <a href="profile.html" class="${active==='Profile'?'active':''}"><span class="icon">◉</span><span>Profile</span></a>
  <a href="support.html" class="${active==='Support'?'active':''}"><span class="icon">?</span><span>Support</span></a>
  <div class="nav-divider"></div>
  <button id="logoutBtn"><span class="icon">↪</span><span>Logout</span></button></nav>
  <div class="side-quote"><div class="quote-title">Your Vote, Your Voice</div><p>Every vote counts. Every voice matters.</p></div>`;
  document.getElementById('logoutBtn').onclick=async()=>{await api('/api/voter/logout',{method:'POST'});location.href='login.html';};
}
async function requireLogin() {
  try { const d=await api('/api/voter/me'); return d.voter; } catch { location.href='login.html'; throw new Error('redirect'); }
}
function renderHeader(voter, title, subtitle=''){
  const el=document.getElementById('topbar'); if(!el)return;
  el.innerHTML=`<div><h1>${esc(title)}</h1><p>${esc(subtitle)}</p></div><div class="top-actions"><span class="pill">${esc(voter.voter_id)}</span><span class="pill">${esc(voter.status)}</span><div class="avatar">${esc(initials(voter.full_name))}</div></div>`;
}
async function loadActiveElection(){ const d=await api('/api/voter/elections/active'); if(!d.election) throw new Error('No active election.'); return d.election; }
window.api=api;window.showToast=showToast;window.esc=esc;window.initials=initials;window.renderSidebar=renderSidebar;window.requireLogin=requireLogin;window.renderHeader=renderHeader;window.loadActiveElection=loadActiveElection;
