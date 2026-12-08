"""Stage 6 of the redesign: the study set screen, flashcards, quiz, notes.

Layout and presentation only; the study logic (spaced repetition, ratings,
keyboard shortcuts, filters, quiz scoring, note editing) is unchanged.
  - study set screen: the mode sidebar becomes a tab row across the top at
    every width; content, the resize handle and the chat/content panel sit
    below it (the right-hand resize keeps working)
  - flashcards: a larger centred card; the rating buttons appear only once
    the card is flipped and say what they mean; Previous / count / Next
    move under the card
  - quiz and notes: a readable column and larger answer targets
Run from the repo root: python3 tools/apply-study-views.py
"""
P = 'static/app.html'
s = open(P, encoding='utf8').read()

def rep(a, b):
    global s
    assert a in s, 'missing: ' + a[:90]
    s = s.replace(a, b, 1)

# ── Flashcards: nav under the card, clearer rating labels ───────────────────
line_start = s.index("return`${resultHeader('flashcards'")
line_end = s.index('\n', line_start)
L = s[line_start:line_end]
a = L.index('<div class="fc-nav">')
b = L.index('<div class="flashcard" id="flashcard"')
nav = L[a:b]
L = L[:a] + L[b:]
L = L.replace('${addForm}</div>`;', nav + '${addForm}</div>`;')
L = L.replace('onclick="fcConfidence(\'hard\')">Hard</button>', 'onclick="fcConfidence(\'hard\')">Still learning</button>')
L = L.replace('onclick="fcConfidence(\'review\')">Review</button>', 'onclick="fcConfidence(\'review\')">Getting there</button>')
L = L.replace('onclick="fcConfidence(\'easy\')">Easy</button>', 'onclick="fcConfidence(\'easy\')">Knew it</button>')
L = L.replace('<kbd class="fc-kbd">1</kbd> Hard <kbd class="fc-kbd">2</kbd> Review <kbd class="fc-kbd">3</kbd> Easy',
              '<kbd class="fc-kbd">space</kbd> flip <kbd class="fc-kbd">1</kbd> <kbd class="fc-kbd">2</kbd> <kbd class="fc-kbd">3</kbd> rate <kbd class="fc-kbd">←</kbd> <kbd class="fc-kbd">→</kbd> move')
assert 'Still learning' in L and L.count('class="fc-nav"') == 1
s = s[:line_start] + L + s[line_end:]

CSS = r'''
/* ── Study set screen, flashcards, quiz, notes (redesign stage 6) ────────── */
/* Tab row across the top; content + resize handle + side panel below. */
.wz-result-3panel{display:grid!important;grid-template-columns:minmax(0,1fr) auto auto;grid-template-rows:auto minmax(0,1fr)}
.wz-panel-sidebar{grid-column:1/-1;grid-row:1;width:auto!important;flex-direction:row!important;flex-wrap:nowrap;align-items:center;gap:4px!important;padding:8px 14px!important;overflow-x:auto;overflow-y:hidden;scrollbar-width:none;border-right:none!important;border-bottom:1px solid rgba(255,255,255,.07)}
.wz-panel-sidebar::-webkit-scrollbar{display:none}
.wz-panel-sidebar .wz-sidebar-item{flex-shrink:0;white-space:nowrap;padding:8px 14px!important;border-radius:10px}
.wz-panel-sidebar .wz-sidebar-divider,.wz-panel-sidebar .wz-timer-block,.wz-panel-sidebar .wz-sidebar-profile,.wz-panel-sidebar .wz-sidebar-circle{display:none!important}
.wz-panel-sidebar .wz-sidebar-add{flex-shrink:0;white-space:nowrap;padding:8px 12px}
#resizeLeft{display:none!important}
.wz-panel-main{grid-column:1;grid-row:2;min-width:0}
#resizeRight{grid-column:2;grid-row:2}
.wz-panel-right{grid-column:3;grid-row:2}
[data-theme="light"] .wz-panel-sidebar{border-bottom-color:rgba(0,0,0,.08)}
@media(max-width:700px){.wz-result-3panel{display:flex!important;flex-direction:column}#resizeRight{display:none!important}}

/* Flashcards */
#fcContainer{max-width:720px;margin:0 auto}
.fc-mastery-bar{justify-content:center}
.fc-filter-bar{justify-content:center;opacity:.85}
.flashcard{height:clamp(260px,44vh,380px);margin:18px 0 20px}
.fc-face{border-radius:20px;padding:30px 34px;display:flex;flex-direction:column}
.fc-text{font-family:'Poppins',sans-serif;font-size:clamp(18px,2.2vw,24px);font-weight:600;line-height:1.45;text-align:center;margin:auto 0}
#fcBackText{font-size:clamp(16px,1.9vw,20px)!important;font-weight:500!important}
.fc-hint,.fc-source{text-align:center}
.fc-conf{gap:10px;margin:0 0 6px}
.fc-conf-btn{flex:1;padding:15px 10px;border-radius:14px;font:600 15px 'Poppins',sans-serif}
#flashcard:not(.flipped)~.fc-conf,#flashcard:not(.flipped)~.fc-next-due{display:none}
.fc-keyhints{text-align:center;margin:10px 0 4px;opacity:.6}
.fc-nav{justify-content:center;gap:18px;margin:18px 0 8px}
.fc-count{font-weight:600}
.fc-arrow{width:44px;height:44px;border-radius:14px;display:grid;place-items:center}

/* Quiz */
#quizBody{max-width:760px;margin:0 auto}
.quiz-question{font-size:clamp(18px,2vw,22px);line-height:1.45;font-weight:600}
.quiz-option{padding:16px 18px;font-size:15px;border-radius:14px}
.quiz-next-btn{border-radius:14px;padding:14px 24px;font-weight:600}

/* Notes */
#notesEditorBody{max-width:780px;margin:0 auto}
.notes-editable-content{font-size:16px;line-height:1.75}
.notes-editable-heading{letter-spacing:-.02em}
'''
i = s.index('</style>')
s = s[:i] + CSS + s[i:]
open(P, 'w', encoding='utf8').write(s)
print('ok')
