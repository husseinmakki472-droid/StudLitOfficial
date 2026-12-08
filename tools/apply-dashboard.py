"""Stage 5 of the redesign: navigation, dashboard and upload.

  - one navigation layer: the workspace sidebar goes; Study, Solve, Paper
    Grader and Leaderboard sit in the top bar; Settings and sign-in/out move
    to an avatar menu (with the theme switch), as in Studley
  - phones get a bottom tab bar instead of the top tabs
  - the upload popup gets a real drop area and plain copy
  - plan text no longer says "unlimited" (Pro is capped per month)
Run from the repo root: python3 tools/apply-dashboard.py
"""
P = 'static/app.html'
s = open(P, encoding='utf8').read()

def rep(a, b, count=1):
    global s
    assert s.count(a) >= 1, 'missing: ' + a[:80]
    s = s.replace(a, b, count)

I = lambda p: ('<svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" '
               'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + p + '</svg>')
IC_STUDY = I('<path d="M2 4h6a4 4 0 0 1 4 4v13a3 3 0 0 0-3-3H2z"/><path d="M22 4h-6a4 4 0 0 0-4 4v13a3 3 0 0 1 3-3h7z"/>')
IC_SOLVE = I('<path d="M12 3 13.9 9.1 20 11l-6.1 1.9L12 19l-1.9-6.1L4 11l6.1-1.9z"/>')
IC_GRADE = I('<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6M8 13h8M8 17h5"/>')
IC_RANK = I('<path d="M6 9H4.5a2.5 2.5 0 0 1 0-5H6M18 9h1.5a2.5 2.5 0 0 0 0-5H18"/><path d="M6 4h12v5a6 6 0 0 1-12 0z"/><path d="M12 15v4M8 21h8"/>')
IC_HOME = I('<path d="m3 10 9-7 9 7v10a2 2 0 0 1-2 2h-4v-7H9v7H5a2 2 0 0 1-2-2z"/>')
IC_GEAR = I('<circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M4.2 4.2l2.1 2.1M17.7 17.7l2.1 2.1M2 12h3M19 12h3M4.2 19.8l2.1-2.1M17.7 6.3l2.1-2.1"/>')
IC_OUT = I('<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9"/>')
IC_SUN = I('<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>')
IC_MOON = I('<path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/>')
IC_UP = I('<path d="M12 15V3"/><path d="m7 8 5-5 5 5"/><path d="M5 15v4a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-4"/>')

# ── 1. Top bar: Workspace → Study, plus Solve ───────────────────────────────
a = s.index('<button class="page-tab" id="tab-workspace"')
b = s.index('</button>', a) + len('</button>')
s = s[:a] + ('<button class="page-tab" id="tab-workspace" onclick="slGo(\'study\')">' + IC_STUDY + 'Study</button>\n'
             '    <button class="page-tab" id="tab-solve" onclick="slGo(\'solve\')">' + IC_SOLVE + 'Solve</button>') + s[b:]

# ── 2. Avatar menu in the top bar (before the Start Studying button) ────────
MENU = ('<div class="sl-acct" id="slAcct">'
        '<button class="sl-acct-btn" id="slAcctBtn" aria-haspopup="menu" aria-expanded="false" onclick="slAcctToggle(event)" title="Account">S</button>'
        '<div class="sl-acct-menu" id="slAcctMenu" role="menu">'
        '<div class="sl-acct-head"><div class="sl-acct-av" id="slAcctAv">S</div><div><b id="slAcctName">Not signed in</b><span id="slAcctPlan">Sign in to save your study sets</span></div></div>'
        '<div class="sl-acct-theme" role="group" aria-label="Theme">'
        '<button data-theme-set="light" onclick="slSetTheme(\'light\')">' + IC_SUN + 'Light</button>'
        '<button data-theme-set="dark" onclick="slSetTheme(\'dark\')">' + IC_MOON + 'Dark</button></div>'
        '<button class="sl-acct-item" role="menuitem" onclick="slAcctClose();openSettings()">' + IC_GEAR + 'Settings</button>'
        '<button class="sl-acct-item" role="menuitem" id="slAcctAuth" onclick="slAcctClose();slAcctAuthClick()">' + IC_OUT + '<span>Sign in</span></button>'
        '</div></div>\n    ')
rep('<button class="btn-cta" onclick="switchTab(\'workspace\')">', MENU + '<button class="btn-cta" onclick="slGo(\'study\')">')

# ── 3. Phone bottom tab bar ─────────────────────────────────────────────────
BAR = ('<nav class="sl-tabbar" aria-label="Main">'
       '<button data-go="home" onclick="slGo(\'home\')">' + IC_HOME + '<span>Home</span></button>'
       '<button data-go="study" onclick="slGo(\'study\')">' + IC_STUDY + '<span>Study</span></button>'
       '<button data-go="solve" onclick="slGo(\'solve\')">' + IC_SOLVE + '<span>Solve</span></button>'
       '<button data-go="writing" onclick="slGo(\'writing\')">' + IC_GRADE + '<span>Grader</span></button>'
       '<button data-go="leaderboard" onclick="slGo(\'leaderboard\')">' + IC_RANK + '<span>Ranks</span></button>'
       '</nav>\n')
i = s.index('<div class="page-view active" id="view-home">')
s = s[:i] + BAR + s[i:]

# ── 4. Upload popup: a drop area and plain copy ─────────────────────────────
rep('<div class="wz-modal-title">Please upload your file</div>', '<div class="wz-modal-title">Upload your lecture</div>')
rep('<div class="wz-modal-sub">We will turn your file into insane study material</div>',
    '<div class="wz-modal-sub">PDFs, PowerPoint slides, notes, photos, audio or video.</div>\n'
    '    <button class="wz-drop" id="wzDrop" onclick="document.getElementById(\'wzFileInputModal\').click()" '
    'ondragover="event.preventDefault();this.classList.add(\'over\')" ondragleave="this.classList.remove(\'over\')" '
    'ondrop="event.preventDefault();this.classList.remove(\'over\');wzHandleModalFiles({files:event.dataTransfer.files,value:\'\'})">'
    '<span class="wz-drop-ic">' + IC_UP + '</span><b>Click to upload, or drag and drop</b>'
    '<span>PDF, PowerPoint, Word, text, images, audio or video</span></button>')
rep('<button class="wz-add-another-btn" onclick="document.getElementById(\'wzFileInputModal\').click()">+ Add Another File</button>',
    '<button class="wz-add-another-btn" id="wzAddAnother" onclick="document.getElementById(\'wzFileInputModal\').click()">+ Add another file</button>')
# Drop area while empty, "add another" once there is a file.
rep("  if (!uploadedFiles.length) { list.innerHTML = ''; wzUpdateModalNext(); return; }",
    "  var dz=document.getElementById('wzDrop'),aa=document.getElementById('wzAddAnother');\n"
    "  if(dz)dz.style.display=uploadedFiles.length?'none':'';if(aa)aa.style.display=uploadedFiles.length?'':'none';\n"
    "  if (!uploadedFiles.length) { list.innerHTML = ''; wzUpdateModalNext(); return; }")

# ── 5. Plan text: Pro is capped per month ───────────────────────────────────
rep("return 'Unlimited decks, quizzes, tutor lessons and plans.';", "return 'Up to 300 study sets a month, every study mode.';")

# ── 6. Keep the avatar menu in step with sign-in ────────────────────────────
rep("  if (planEl) planEl.textContent = signedIn ? slPlanLabel() : 'Not signed in';",
    "  if (planEl) planEl.textContent = signedIn ? slPlanLabel() : 'Not signed in';\n"
    "  try { slAcctRender(signedIn, me); } catch (e) {}")

# Hook the existing page switches so every route keeps the tab bar right.
rep("  var tabEl=document.getElementById('tab-'+t);if(tabEl)tabEl.classList.add('active');",
    "  var tabEl=document.getElementById('tab-'+t);if(tabEl)tabEl.classList.add('active');\n"
    "  try{slTabbarMark({home:'home',workspace:'study',writing:'writing',leaderboard:'leaderboard'}[t]||t);}catch(e){}")
rep("  var btn=document.getElementById('wstab-'+tab);if(btn)btn.classList.add('active');",
    "  var btn=document.getElementById('wstab-'+tab);if(btn)btn.classList.add('active');\n"
    "  try{slTabbarMark(tab==='solve'?'solve':'study');}catch(e){}")

# ── 7. Styles ───────────────────────────────────────────────────────────────
CSS = r'''
/* ── Navigation, dashboard, upload (redesign stage 5) ────────────────────── */
/* One navigation layer: the workspace sidebar is gone (its links are in the
   top bar, settings in the avatar menu). */
.sl-sidebar{display:none!important}
.studley-layout .sl-main{width:100%;max-width:none;margin:0}
.page-tab{display:inline-flex;align-items:center;gap:7px}
.page-tab .ic{opacity:.8}
.sl-acct{position:relative}
.sl-acct-btn{width:36px;height:36px;border-radius:50%;border:1px solid rgba(255,255,255,.14);background:linear-gradient(135deg,#7c5cfc,#a855f7);color:#fff;font:600 14px 'Poppins',sans-serif;cursor:pointer}
.sl-acct-btn:focus-visible{outline:2px solid #FDE047;outline-offset:2px}
.sl-acct-menu{display:none;position:absolute;right:0;top:calc(100% + 10px);width:270px;background:#16151F;border:1px solid rgba(255,255,255,.1);border-radius:20px;padding:8px;box-shadow:0 24px 60px rgba(0,0,0,.5);z-index:300}
.sl-acct.open .sl-acct-menu{display:block}
.sl-acct-head{display:flex;gap:12px;align-items:center;padding:10px 10px 14px;border-bottom:1px solid rgba(255,255,255,.08);margin-bottom:8px}
.sl-acct-av{width:38px;height:38px;border-radius:50%;background:linear-gradient(135deg,#7c5cfc,#a855f7);display:grid;place-items:center;font-weight:600;color:#fff;flex-shrink:0}
.sl-acct-head b{display:block;font-size:14px;color:#fff;font-weight:600;max-width:180px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.sl-acct-head span{font-size:12.5px;color:rgba(240,239,255,.55)}
.sl-acct-theme{display:flex;gap:4px;background:rgba(255,255,255,.05);border-radius:14px;padding:4px;margin:4px 2px 8px}
.sl-acct-theme button{flex:1;display:flex;align-items:center;justify-content:center;gap:6px;border:none;background:none;color:rgba(240,239,255,.6);font:500 13px 'Poppins',sans-serif;padding:8px;border-radius:10px;cursor:pointer}
.sl-acct-theme button.on{background:rgba(255,255,255,.1);color:#fff}
.sl-acct-item{width:100%;display:flex;align-items:center;gap:10px;border:none;background:none;color:#E9E7F5;font:500 14px 'Poppins',sans-serif;padding:11px 12px;border-radius:10px;cursor:pointer;text-align:left}
.sl-acct-item:hover{background:rgba(255,255,255,.06)}
[data-theme="light"] .sl-acct-menu{background:#fff;border-color:rgba(0,0,0,.1)}
[data-theme="light"] .sl-acct-head b,[data-theme="light"] .sl-acct-item{color:#16151F}
[data-theme="light"] .sl-acct-head span,[data-theme="light"] .sl-acct-theme button{color:rgba(22,21,31,.6)}
[data-theme="light"] .sl-acct-theme{background:rgba(0,0,0,.05)}
[data-theme="light"] .sl-acct-theme button.on{background:#fff;color:#16151F;box-shadow:0 1px 3px rgba(0,0,0,.1)}
[data-theme="light"] .sl-acct-item:hover{background:rgba(0,0,0,.05)}
/* The theme switch lives in the avatar menu now. */
.theme-toggle-wrap{display:none!important}
.sl-tabbar{display:none}
@media(max-width:700px){
  .page-tabs{display:none!important}
  .navbar .btn-cta{display:none}
  .sl-tabbar{display:flex;position:fixed;left:0;right:0;bottom:0;z-index:250;background:rgba(14,13,22,.96);backdrop-filter:blur(18px);border-top:1px solid rgba(255,255,255,.08);padding:6px 4px calc(6px + env(safe-area-inset-bottom))}
  .sl-tabbar button{flex:1;display:flex;flex-direction:column;align-items:center;gap:3px;border:none;background:none;color:rgba(240,239,255,.5);font:500 11px 'Poppins',sans-serif;padding:6px 0;cursor:pointer}
  .sl-tabbar button .ic{font-size:21px}
  .sl-tabbar button.on{color:#fff}
  .sl-tabbar button.on .ic{color:#A78BFA}
  body{padding-bottom:calc(64px + env(safe-area-inset-bottom))}
  [data-theme="light"] .sl-tabbar{background:rgba(255,255,255,.96);border-top-color:rgba(0,0,0,.08)}
  [data-theme="light"] .sl-tabbar button{color:rgba(22,21,31,.5)}
  [data-theme="light"] .sl-tabbar button.on{color:#16151F}
}
/* Upload popup drop area */
.wz-drop{width:100%;display:flex;flex-direction:column;align-items:center;gap:6px;margin:18px 0 6px;padding:34px 20px;border:2px dashed rgba(167,139,250,.4);border-radius:20px;background:rgba(124,92,252,.05);color:inherit;font-family:'Poppins',sans-serif;cursor:pointer;transition:background .15s,border-color .15s}
.wz-drop:hover,.wz-drop.over{background:rgba(124,92,252,.1);border-color:#A78BFA}
.wz-drop-ic{font-size:28px;color:#A78BFA;margin-bottom:6px}
.wz-drop b{font-size:15.5px;font-weight:600}
.wz-drop>span:last-child{font-size:13px;opacity:.6}
'''
i = s.index('</style>')
s = s[:i] + CSS + s[i:]

# ── 8. Script: navigation, avatar menu, theme ───────────────────────────────
JS = r'''
<script>
/* Navigation (redesign stage 5). One function per destination, so the top
   bar, the phone tab bar and the buttons inside the app agree on where
   "Study" or "Solve" is and which tab shows as current. */
function slGo(where){
  if(where==='home'||where==='writing'||where==='leaderboard'){switchTab(where);}
  else{switchTab('workspace');switchWsTab(where==='solve'?'solve':'create');}
  document.querySelectorAll('.page-tab').forEach(function(t){t.classList.remove('active');});
  var tabId={home:'tab-home',study:'tab-workspace',solve:'tab-solve',writing:'tab-writing',leaderboard:'tab-leaderboard'}[where];
  var t=tabId&&document.getElementById(tabId);if(t)t.classList.add('active');
  document.querySelectorAll('.sl-tabbar button').forEach(function(b){b.classList.toggle('on',b.getAttribute('data-go')===where);});
}
function slAcctToggle(e){
  e.stopPropagation();
  var box=document.getElementById('slAcct'),open=!box.classList.contains('open');
  box.classList.toggle('open',open);
  document.getElementById('slAcctBtn').setAttribute('aria-expanded',open);
  slThemeMark();
}
function slAcctClose(){var box=document.getElementById('slAcct');if(box){box.classList.remove('open');document.getElementById('slAcctBtn').setAttribute('aria-expanded','false');}}
document.addEventListener('click',function(e){var box=document.getElementById('slAcct');if(box&&!box.contains(e.target))slAcctClose();});
document.addEventListener('keydown',function(e){if(e.key==='Escape')slAcctClose();});
function slCurrentTheme(){return document.documentElement.getAttribute('data-theme')==='light'||document.body.getAttribute('data-theme')==='light'?'light':'dark';}
function slThemeMark(){var cur=slCurrentTheme();document.querySelectorAll('[data-theme-set]').forEach(function(b){b.classList.toggle('on',b.getAttribute('data-theme-set')===cur);});}
/* The existing theme toggle stays the one source of truth; this only presses it. */
function slSetTheme(want){if(slCurrentTheme()!==want){var t=document.getElementById('themeToggle');if(t)t.click();}setTimeout(slThemeMark,30);}
function slAcctRender(signedIn,me){
  var handle=signedIn?((me&&me.email)||'').split('@')[0]||'Student':'';
  var ini=signedIn?(handle.charAt(0).toUpperCase()||'S'):'S';
  var set=function(id,v){var el=document.getElementById(id);if(el)el.textContent=v;};
  set('slAcctBtn',ini);set('slAcctAv',ini);
  set('slAcctName',signedIn?((me&&me.email)||handle):'Not signed in');
  set('slAcctPlan',signedIn?slPlanLabel():'Sign in to save your study sets');
  var a=document.getElementById('slAcctAuth');if(a){var sp=a.querySelector('span');if(sp)sp.textContent=signedIn?'Sign out':'Sign in';a.dataset.signedIn=signedIn?'1':'';}
}
function slAcctAuthClick(){var a=document.getElementById('slAcctAuth');if(a&&a.dataset.signedIn)slSignOut();else slRequireAuth();}
/* Keep the phone tab bar and the Solve tab in step when any other button
   switches page (switchTab / switchWsTab are called from many places). */
function slTabbarMark(where){
  document.querySelectorAll('.sl-tabbar button').forEach(function(b){b.classList.toggle('on',b.getAttribute('data-go')===where);});
  if(where==='solve'){document.querySelectorAll('.page-tab').forEach(function(t){t.classList.remove('active');});var t=document.getElementById('tab-solve');if(t)t.classList.add('active');}
}
document.addEventListener('DOMContentLoaded',function(){
  var a=document.querySelector('.page-tab.active');
  var m={'tab-home':'home','tab-workspace':'study','tab-writing':'writing','tab-leaderboard':'leaderboard'};
  slTabbarMark((a&&m[a.id])||'home');
});
</script>
'''
i = s.rindex('</body>')
s = s[:i] + JS + s[i:]

open(P, 'w', encoding='utf8').write(s)
print('ok')
