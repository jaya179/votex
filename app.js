const API='/api';
async function api(url,options={}) {
  const response=await fetch(url,{credentials:'include',...options});
  const text=await response.text();
  let data={}; try{data=text?JSON.parse(text):{}}catch{data={message:text}};
  if(!response.ok) throw new Error(data.error||data.message||'Request failed.');
  return data;
}
function esc(value){return String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));}
function showToast(message,type=''){let el=document.getElementById('toast');if(!el){el=document.createElement('div');el.id='toast';el.style.cssText='position:fixed;right:20px;bottom:20px;padding:13px 16px;border-radius:12px;background:#111b38;border:1px solid rgba(255,255,255,.12);z-index:9999;color:#fff';document.body.appendChild(el)}el.textContent=message;el.className=type;setTimeout(()=>el.textContent='',2800)}
async function requireAdmin(){try{const d=await api('/api/admin/me');return d.admin}catch(e){location.href='/admin/login.html';throw new Error('redirect')}}
function renderSidebar(active){
 const links=[
  ['Dashboard','/admin/dashboard.html'],['Admins','/admin/admins.html'],['Elections','/admin/elections.html'],
  ['Candidates','/admin/candidates.html'],['Voters','/admin/voters.html'],['Positions','/admin/positions.html'],
  ['Active Elections','/admin/active-elections.html'],['Results','/admin/results.html'],['Reports','/admin/reports.html'],
  ['Audit Logs','/admin/audit.html'],['Institutions','/admin/institutions.html'],['Settings','/admin/settings.html']
 ];
 document.getElementById('sidebar').innerHTML=`<img src="/assets/votexa-logo.png" class="logo" alt="VOTEXA">${links.map(([n,h])=>`<a class="${n===active?'active':''}" href="${h}">${n}</a>`).join('')}<button class="logout" id="logoutBtn">Logout</button>`;
 document.getElementById('logoutBtn').onclick=async()=>{await api('/api/admin/logout',{method:'POST'});location.href='/admin/login.html'};
}
function openModal(html){const m=document.getElementById('modal');m.innerHTML=`<div class="modal-card">${html}</div>`;m.classList.add('open')}
function closeModal(){document.getElementById('modal').classList.remove('open')}
