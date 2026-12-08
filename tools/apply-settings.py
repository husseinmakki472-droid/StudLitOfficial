"""Stage 7 of the redesign: settings with no dead controls.

  - Notifications panel removed: reminders, streak alerts, weekly reports and
    the other toggles were saved but nothing ever sent a notification
  - "Two-Factor Authentication" toggle removed: it was saved but did nothing,
    which told students their account had protection it did not
  - "Delete Account" had no action; it now opens an email to the support
    address in the Terms asking for deletion, and says so
  - default podcast speed is applied (it was saved but never read)
  - a Usage bar in Account, from the usage /me already returns
Run from the repo root: python3 tools/apply-settings.py
"""
import re
P = 'static/app.html'
s = open(P, encoding='utf8').read()

def cut_div(s, start):
    """Remove the <div> element that opens at index `start`."""
    depth, i = 0, start
    for m in re.finditer(r'<div\b|</div>', s[start:]):
        depth += 1 if m.group(0) == '<div' else -1
        if depth == 0:
            return s[:start] + s[start + m.end():]
    raise ValueError('unbalanced')

# 1. Notifications panel + its nav item
a = s.index('<div class="settings-panel" id="sp-notifications">')
s = cut_div(s, a)
a = s.index("onclick=\"switchSettingsPanel('notifications',this)\"")
a = s.rindex('<button', 0, a)
b = s.index('</button>', a) + len('</button>')
s = s[:a] + s[b:]

# 2. Two-factor row
a = s.index('id="twoFactorToggle"')
a = s.rindex('<div class="settings-row">', 0, a)
s = cut_div(s, a)

# 3. Delete account → email request
old = '<button class="btn-settings-danger">Delete Account</button>'
assert old in s
s = s.replace(old, '<a class="btn-settings-danger" style="text-decoration:none;display:inline-block" '
                   'href="mailto:studlitofficial@gmail.com?subject=Delete%20my%20StudLit%20account&amp;body=Please%20delete%20my%20StudLit%20account%20and%20all%20its%20data.%20I%20am%20sending%20this%20from%20the%20email%20I%20sign%20in%20with.">'
                   'Request deletion</a>')
s = s.replace('<div class="settings-row-sub">Permanently remove your account and all data. This cannot be undone.</div>',
              '<div class="settings-row-sub">Email us from the address you sign in with and we will permanently delete your account and all its data. This cannot be undone.</div>')

# 4. Saved podcast speed is applied on load
old = "    if(prefs.podcastScript===false) document.body.classList.add('hide-podcast-script');"
assert old in s
s = s.replace(old, old + "\n    if(prefs.podcastSpeed){var _sp=parseFloat(prefs.podcastSpeed);if(_sp>0)podcastSpeed=_sp;}")

# 5. Usage section at the top of Account
a = s.index('<div class="settings-panel" id="sp-account">')
b = s.index('<div class="settings-panel-sub">', a)
b = s.index('</div>', b) + len('</div>')
USAGE = ('\n    <div class="settings-section" id="settingsUsage" style="display:none">'
         '<div class="settings-section-label">Usage</div>'
         '<div class="settings-usage"><div class="settings-usage-top"><span id="settingsUsageLabel">Study sets this month</span><b id="settingsUsageNum">0 of 0</b></div>'
         '<div class="settings-usage-bar"><i id="settingsUsageBar"></i></div>'
         '<div class="settings-row-sub" id="settingsUsageNote"></div></div></div>')
s = s[:b] + USAGE + s[b:]
old = "  document.getElementById('settingsOverlay').classList.add('open');\n  loadSettingsFromStorage();"
assert old in s
s = s.replace(old, old + "\n  try{slRenderUsage();}catch(e){}")

CSS = r'''
/* ── Settings (redesign stage 7) ─────────────────────────────────────────── */
.settings-usage{padding:14px 0 4px}
.settings-usage-top{display:flex;justify-content:space-between;align-items:baseline;font-size:14px}
.settings-usage-top b{font-weight:600}
.settings-usage-bar{height:8px;border-radius:999px;background:rgba(255,255,255,.08);margin:10px 0 8px;overflow:hidden}
.settings-usage-bar i{display:block;height:100%;width:0;border-radius:999px;background:#7C5CFC;transition:width .4s}
.settings-usage-bar i.high{background:#F59E0B}
[data-theme="light"] .settings-usage-bar{background:rgba(0,0,0,.08)}
'''
i = s.index('</style>')
s = s[:i] + CSS + s[i:]

JS = r'''
<script>
/* Usage bar in Settings → Account (redesign stage 7), from /me's usage. */
function slRenderUsage(){
  var me=(typeof slAuth!=='undefined'&&slAuth.me)||null,box=document.getElementById('settingsUsage');
  if(!box)return;
  var u=me&&me.signedIn&&me.usage;
  if(!u||!u.limit){box.style.display='none';return;}
  box.style.display='';
  var pro=!!me.isPro;
  var pct=Math.min(100,Math.round(100*(u.used||0)/u.limit));
  document.getElementById('settingsUsageLabel').textContent=pro?'Study sets this month':'Free study sets used';
  document.getElementById('settingsUsageNum').textContent=(u.used||0)+' of '+u.limit;
  var bar=document.getElementById('settingsUsageBar');bar.style.width=pct+'%';bar.classList.toggle('high',pct>=80);
  document.getElementById('settingsUsageNote').textContent=pro?'Resets at the start of each month.':'Start a free trial of Pro for more.';
}
</script>
'''
i = s.rindex('</body>')
s = s[:i] + JS + s[i:]
open(P, 'w', encoding='utf8').write(s)
print('ok')
