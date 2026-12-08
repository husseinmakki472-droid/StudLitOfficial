"""One-off migration of static/app.html to the StudLit design system.

  - Poppins everywhere (was Plus Jakarta Sans, hard-coded in ~160 places)
  - border-radius values collapsed onto 4 steps: 10 / 14 / 20 / 999
  - emoji used as UI icons replaced with one line-icon set:
      * markup:  the emoji is swapped for an inline <svg class="ic">
      * scripts: data keeps its emoji (it is saved in study sets); render
                 sites go through slIco(), which maps an emoji to its icon
      * labels written with .textContent lose the emoji (an <svg> there
        would print as text)
  Rank medals (🥇🥈🥉) and plain symbols (✓ ✕ ★ ↺ ⚠ …) are left alone.

Run from the repo root: python3 tools/design-system.py
"""
import re, json

P = 'static/app.html'
s = open(P, encoding='utf8').read()

# ── Icons (Lucide-style, 24px grid, stroke) ─────────────────────────────────
ICON = {
    'list':     '<path d="M9 6h11M9 12h11M9 18h11"/><path d="m3 6 1 1 2-2M3 12l1 1 2-2M3 18l1 1 2-2"/>',
    'clip':     '<rect x="8" y="2" width="8" height="4" rx="1"/><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"/><path d="M9 12h6M9 16h4"/>',
    'file':     '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6M8 13h8M8 17h5"/>',
    'target':   '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="5"/><circle cx="12" cy="12" r="1"/>',
    'cap':      '<path d="M22 10 12 5 2 10l10 5 10-5z"/><path d="M6 12v5c3 2 9 2 12 0v-5"/>',
    'chart':    '<path d="M3 3v18h18"/><path d="M8 16v-5M13 16V8M18 16v-9"/>',
    'zap':      '<path d="M13 2 3 14h9l-1 8 10-12h-9z"/>',
    'book':     '<path d="M2 4h6a4 4 0 0 1 4 4v13a3 3 0 0 0-3-3H2z"/><path d="M22 4h-6a4 4 0 0 0-4 4v13a3 3 0 0 1 3-3h7z"/>',
    'notebook': '<rect x="4" y="2" width="16" height="20" rx="2"/><path d="M8 2v20M12 7h4M12 11h4"/>',
    'pencil':   '<path d="M17 3a2.8 2.8 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5z"/>',
    'search':   '<circle cx="11" cy="11" r="7"/><path d="m21 21-4.3-4.3"/>',
    'mic':      '<rect x="9" y="2" width="6" height="12" rx="3"/><path d="M19 10a7 7 0 0 1-14 0M12 17v5"/>',
    'key':      '<circle cx="7.5" cy="15.5" r="4.5"/><path d="m10.7 12.3 9.8-9.8M17 6l3 3M15 8l2 2"/>',
    'trophy':   '<path d="M6 9H4.5a2.5 2.5 0 0 1 0-5H6M18 9h1.5a2.5 2.5 0 0 0 0-5H18"/><path d="M6 4h12v5a6 6 0 0 1-12 0z"/><path d="M12 15v4M8 21h8"/>',
    'folder':   '<path d="M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-8l-2-3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2z"/>',
    'folderopen': '<path d="m6 14 1.5-3A2 2 0 0 1 9.2 10H20a2 2 0 0 1 1.9 2.5l-1.5 6A2 2 0 0 1 18.5 20H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4l2 3h8a2 2 0 0 1 2 2v2"/>',
    'star':     '<path d="m12 2 3.1 6.3 6.9 1-5 4.9 1.2 6.8L12 17.8 5.8 21l1.2-6.8-5-4.9 6.9-1z"/>',
    'link':     '<path d="M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7"/><path d="M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7"/>',
    'save':     '<path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"/><path d="M17 21v-8H7v8M7 3v5h8"/>',
    'trash':    '<path d="M3 6h18M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6M10 11v6M14 11v6"/>',
    'sprout':   '<path d="M7 20h10M12 20v-8"/><path d="M12 12c0-4-3-6-7-6 0 4 3 6 7 6zM12 10c0-3 2-5 6-5 0 3-2 5-6 5z"/>',
    'medal':    '<circle cx="12" cy="15" r="6"/><path d="M8.2 10.2 5 2h4l3 6M15.8 10.2 19 2h-4l-3 6"/>',
    'bulb':     '<path d="M9 18h6M10 22h4"/><path d="M12 2a7 7 0 0 0-4 12.7c.6.5 1 1.3 1 2.3h6c0-1 .4-1.8 1-2.3A7 7 0 0 0 12 2z"/>',
    'flame':    '<path d="M8.5 14.5A2.5 2.5 0 0 0 11 12c0-1.4-.5-2-1-3-1-2.1-.2-4 2-6 .5 2.5 2 4.9 4 6.5 2 1.6 3 3.5 3 5.5a7 7 0 1 1-14 0c0-1.2.4-2.3 1-3.3.3 1.6 1.3 2.8 2.5 2.8z"/>',
    'check':    '<circle cx="12" cy="12" r="10"/><path d="m8 12 3 3 5-6"/>',
    'film':     '<rect x="2" y="3" width="20" height="18" rx="2"/><path d="M7 3v18M17 3v18M2 8h5M2 16h5M17 8h5M17 16h5M2 12h20"/>',
    'image':    '<rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-5-5L5 21"/>',
    'chat':     '<path d="M21 12a8 8 0 0 1-11.8 7L3 21l2-6.2A8 8 0 1 1 21 12z"/>',
    'gem':      '<path d="M6 3h12l4 6-10 12L2 9z"/><path d="M2 9h20M12 21 8 9l4-6 4 6z"/>',
    'upload':   '<path d="M12 15V3"/><path d="m7 8 5-5 5 5"/><path d="M5 15v4a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-4"/>',
    'camera':   '<path d="M3 8a2 2 0 0 1 2-2h2l2-3h6l2 3h2a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><circle cx="12" cy="13" r="4"/>',
    'dice':     '<rect x="3" y="3" width="18" height="18" rx="3"/><path d="M8 8h.01M16 8h.01M12 12h.01M8 16h.01M16 16h.01"/>',
    'smile':    '<circle cx="12" cy="12" r="10"/><path d="M8 14s1.5 2 4 2 4-2 4-2M9 9h.01M15 9h.01"/>',
    'news':     '<path d="M4 22h16a2 2 0 0 0 2-2V4a2 2 0 0 0-2-2H8a2 2 0 0 0-2 2v16a2 2 0 0 1-2 2zm0 0a2 2 0 0 1-2-2v-9h4"/><path d="M10 6h8M10 10h8M10 14h5"/>',
    'clock':    '<circle cx="12" cy="12" r="10"/><path d="M12 6v6l4 2"/>',
    'trend':    '<path d="m22 7-8.5 8.5-5-5L2 17"/><path d="M16 7h6v6"/>',
    'user':     '<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/>',
    'palette':  '<circle cx="13.5" cy="6.5" r="1"/><circle cx="17.5" cy="10.5" r="1"/><circle cx="8.5" cy="7.5" r="1"/><circle cx="6.5" cy="12.5" r="1"/><path d="M12 2a10 10 0 0 0 0 20c1 0 1.7-.8 1.7-1.7 0-.4-.2-.8-.4-1.1-.3-.3-.4-.7-.4-1.1 0-.9.8-1.7 1.7-1.7H17a5 5 0 0 0 5-5C22 6 17.5 2 12 2z"/>',
    'bell':     '<path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9M10.3 21a1.9 1.9 0 0 0 3.4 0"/>',
    'lock':     '<rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>',
    'calendar': '<rect x="3" y="4" width="18" height="18" rx="2"/><path d="M16 2v4M8 2v4M3 10h18"/>',
    'pin':      '<path d="M12 17v5M9 10.8V4h6v6.8l3 3.2v2H6v-2z"/>',
    'frown':    '<circle cx="12" cy="12" r="10"/><path d="M16 16s-1.5-2-4-2-4 2-4 2M9 9h.01M15 9h.01"/>',
    'help':     '<circle cx="12" cy="12" r="10"/><path d="M9.1 9a3 3 0 0 1 5.8 1c0 2-3 3-3 3M12 17h.01"/>',
    'globe':    '<circle cx="12" cy="12" r="10"/><path d="M2 12h20M12 2a15 15 0 0 1 0 20 15 15 0 0 1 0-20z"/>',
    'eye':      '<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>',
    'eyeoff':   '<path d="M9.9 4.2A10 10 0 0 1 12 4c6.5 0 10 7 10 7a17 17 0 0 1-2.2 3.1M6.6 6.6A17 17 0 0 0 2 12s3.5 7 10 7a9.7 9.7 0 0 0 5.4-1.6M2 2l20 20"/><path d="M14.1 14.1a3 3 0 0 1-4.2-4.2"/>',
    'sparkle':  '<path d="M12 3 13.9 9.1 20 11l-6.1 1.9L12 19l-1.9-6.1L4 11l6.1-1.9z"/><path d="M19 3v4M21 5h-4"/>',
    'thumb':    '<path d="M7 10v12M15 5.9 14 10h5.8a2 2 0 0 1 2 2.3l-1.4 8A2 2 0 0 1 18.4 22H7V10l4.3-8A3 3 0 0 1 15 5.9z"/>',
    'paperclip':'<path d="m21.4 11-8.6 8.6a6 6 0 0 1-8.5-8.5l8.6-8.6a4 4 0 0 1 5.7 5.7l-8.6 8.6a2 2 0 0 1-2.8-2.8l7.9-7.9"/>',
    'gear':     '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/>',
    'cards':    '<rect x="3" y="6" width="14" height="15" rx="2"/><path d="M7 3h12a2 2 0 0 1 2 2v13"/>',
    'play':     '<path d="m6 3 14 9-14 9z"/>',
}
EMOJI = {
    '📝':'list','📋':'clip','📄':'file','🎯':'target','🧑‍🏫':'cap','📊':'chart','⚡':'zap','📚':'book',
    '📓':'notebook','✏️':'pencil','✏':'pencil','🔍':'search','🎙️':'mic','🎙':'mic','🔑':'key','🎓':'cap',
    '🏆':'trophy','📁':'folder','📂':'folderopen','⭐':'star','🔗':'link','💾':'save','🗑':'trash','🗑️':'trash',
    '🌱':'sprout','🎖':'medal','🎖️':'medal','🧠':'bulb','🔥':'flame','✅':'check','🎬':'film','🖼️':'image','🖼':'image',
    '💬':'chat','📖':'book','💎':'gem','⬆️':'upload','⬆':'upload','📷':'camera','🎲':'dice','😄':'smile',
    '📰':'news','🕐':'clock','🕒':'clock','📈':'trend','👤':'user','🎨':'palette','🔔':'bell','🔐':'lock','🔒':'lock',
    '📅':'calendar','📌':'pin','😰':'frown','🤔':'help','💡':'bulb','🌍':'globe','👁':'eye','👁️':'eye','🙈':'eyeoff',
    '🎉':'sparkle','👍':'thumb','📎':'paperclip','🐦':'link','💫':'sparkle','⚙️':'gear','⚙':'gear','🃏':'cards','🔊':'mic',
}
def svg(name):
    return ('<svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" '
            'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + ICON[name] + '</svg>')

keys = sorted(EMOJI, key=len, reverse=True)
EMO_RE = re.compile('|'.join(re.escape(k) for k in keys))

# ── 1. Fonts ─────────────────────────────────────────────────────────────────
s = s.replace(
    'https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:ital,wght@0,400;0,500;0,600;0,700;0,800;1,400;1,500&display=swap',
    'https://fonts.googleapis.com/css2?family=Poppins:ital,wght@0,400;0,500;0,600;0,700;0,800;1,400;1,500&display=swap')
s = s.replace("'Plus Jakarta Sans'", "'Poppins'").replace('"Plus Jakarta Sans"', '"Poppins"')

# ── 2. Corner radius: 4 steps ───────────────────────────────────────────────
def rad(m):
    v = float(m.group(1))
    if v <= 4: return m.group(0)            # hairline details (bars, tiny chips) keep theirs
    if v >= 100: return m.group(0)          # 999px pills
    step = 10 if v <= 11 else 14 if v <= 15 else 20
    return 'border-radius:%dpx' % step
s = re.sub(r'border-radius:\s*([0-9.]+)px(?=\s*[;}!"\'])', rad, s)

# ── 3. Icons ─────────────────────────────────────────────────────────────────
parts = re.split(r'(<script[^>]*>[\s\S]*?</script>|<style[^>]*>[\s\S]*?</style>)', s)
DATA_LINE = re.compile(r"(icon\s*[:=]\s*['\"`]|Icons?\s*=\s*\{|ICONS\s*=\s*\{|return\s*'|lbMedal|['\"]🥇)")
TEXT_LINE = re.compile(r"\.textContent\s*=|title\s*=\s*['\"`]|alert\(|confirm\(|placeholder")
stats = {'markup': 0, 'script_icon': 0, 'script_text': 0, 'data_kept': 0}
out = []
for p in parts:
    if p.startswith('<style'):
        out.append(p); continue
    if not p.startswith('<script'):
        def mk(m):
            stats['markup'] += 1
            return svg(EMOJI[m.group(0)])
        # Not inside attribute values (title="…", placeholder="…"): those are text.
        def seg(chunk):
            return re.sub(r'(<[^>]*>)|([^<]+)', lambda m: m.group(1) if m.group(1) else EMO_RE.sub(mk, m.group(2)), chunk)
        out.append(seg(p)); continue
    lines = p.split('\n')
    for i, l in enumerate(lines):
        if not EMO_RE.search(l): continue
        if DATA_LINE.search(l):
            stats['data_kept'] += len(EMO_RE.findall(l)); continue
        if TEXT_LINE.search(l):
            n = len(EMO_RE.findall(l)); stats['script_text'] += n
            lines[i] = re.sub('(' + EMO_RE.pattern + r')️?\s?', '', l)
            continue
        def sc(m):
            stats['script_icon'] += 1
            return svg(EMOJI[m.group(0)])
        lines[i] = EMO_RE.sub(sc, l)
    out.append('\n'.join(lines))
s = ''.join(out)

# Render sites for emoji kept as data: map at display time.
RENDER = [
    ('<span class="upload-file-icon">${f.icon}</span>', '<span class="upload-file-icon">${slIco(f.icon)}</span>'),
    ("'<div class=\"lb-ulevel\">'+lvl.icon+' '+lvl.name", "'<div class=\"lb-ulevel\">'+slIco(lvl.icon)+' '+lvl.name"),
    ("if(hlv) hlv.textContent=lvCur.icon+' '+lvCur.name;", "if(hlv) hlv.innerHTML=slIco(lvCur.icon)+' '+escHtml(lvCur.name);"),
    ("if(lnEl) lnEl.textContent=level.icon+' '+level.name;", "if(lnEl) lnEl.innerHTML=slIco(level.icon)+' '+escHtml(level.name);"),
    ("'<div class=\"lb-badge-icon\">'+(earned?b.icon:'🔒')+'</div>'", "'<div class=\"lb-badge-icon\">'+slIco(earned?b.icon:'🔒')+'</div>'"),
    ('<div class="wz-modal-file-icon">${f.icon}</div>', '<div class="wz-modal-file-icon">${slIco(f.icon)}</div>'),
    ("${escHtml(f.icon||'📄'", "${slIco(f.icon||'📄'"),
    ("${f.icon||'📄'} ${escHtml(", "${slIco(f.icon||'📄')} ${escHtml("),
    ("<div class=\"wz-sidebar-icon\">${WZ_MODE_ICONS[m]||'📄'}</div>", "<div class=\"wz-sidebar-icon\">${slIco(WZ_MODE_ICONS[m]||'📄')}</div>"),
    ("<div class=\"add-method-card-icon\">${WZ_MODE_ICONS[m]||'📄'}</div>", "<div class=\"add-method-card-icon\">${slIco(WZ_MODE_ICONS[m]||'📄')}</div>"),
    ("`<span class=\"sl-set-mode-pill\">${modeIcons[m]||'📄'} ${modeNames[m]||m}</span>`", "`<span class=\"sl-set-mode-pill\">${slIco(modeIcons[m]||'📄')} ${modeNames[m]||m}</span>`"),
    (".map(m => modeIcons[m]||'📄').join(' ')", ".map(m => slIco(modeIcons[m]||'📄')).join(' ')"),
]
missing = []
for a, b in RENDER:
    if a in s: s = s.replace(a, b)
    else: missing.append(a[:60])

# The helper itself, first thing in the first script.
helper = ('\n// Emoji kept in data (file icons, mode icons, badges) are drawn as line icons.\n'
          'const SL_ICO=' + json.dumps({k: svg(v) for k, v in EMOJI.items()}, ensure_ascii=False) + ';\n'
          'function slIco(e){return SL_ICO[e]||SL_ICO[String(e||"").replace(/\\uFE0F/g,"")]||(e==null?"":String(e));}\n')
s = re.sub(r'(<script(?![^>]*src)[^>]*>)', lambda m: m.group(1) + helper, s, count=1)

open(P, 'w', encoding='utf8').write(s)
print(json.dumps(stats), 'render-sites-missing:', missing)
