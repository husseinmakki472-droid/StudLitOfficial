"""Stage 4 of the redesign: the new landing page.

Replaces the old hero (#view-home) and the old feature cards in
#view-home-extra with tools/landing.html; keeps pricing and the footer,
adds the FAQ and closing call to action after pricing, the styles, and the
small script for the example tabs and the scroll-triggered highlight.
Run from the repo root: python3 tools/apply-landing.py
"""
import re

P = 'static/app.html'
s = open(P, encoding='utf8').read()
landing = open('tools/landing.html', encoding='utf8').read()

# 1. Hero → new landing
a = s.index('<div class="page-view active" id="view-home">')
b = s.index('</div>', s.index('</section>', a)) + len('</div>')
s = s[:a] + '<div class="page-view active" id="view-home">\n' + landing + '</div>' + s[b:]

# 2. Old feature cards out
a = s.index('<section class="features-section" id="features">')
b = s.index('</section>', a) + len('</section>')
s = s[:a] + s[b:]

# 3. Pricing: a claim the product no longer makes (Pro is capped per month)
s = s.replace('<li>Unlimited flashcard decks &amp; quizzes</li>', '<li>Hundreds of study sets a month</li>')

# 4. FAQ + closing CTA between pricing and footer
FAQ = '''<section class="lp lp-sec lp-faq" aria-labelledby="lpFaqH">
  <h2 class="lp-hd lp-h2s" id="lpFaqH">Questions</h2>
  <div class="lp-qs">
    <details class="lp-q"><summary>Is StudLit free?</summary><p>You can try it free, no card needed. Pro starts with a 3-day free trial, then costs $14.99 CAD a month or $99.99 CAD a year. You can cancel any time.</p></details>
    <details class="lp-q"><summary>What can I upload?</summary><p>PDFs, PowerPoint slides, typed or handwritten notes, photos, YouTube links and web pages.</p></details>
    <details class="lp-q"><summary>Does it make things up?</summary><p>Notes, quizzes and flashcards come only from your file, and each item is checked against the slide it cites before you see it. The tutor can add general background, and when it does, it is labelled as not from your file.</p></details>
    <details class="lp-q"><summary>How long does it take?</summary><p>Most lectures are ready in a few minutes. Long decks with lots of diagrams take a little longer.</p></details>
    <details class="lp-q"><summary>Does it work on my phone?</summary><p>Yes. Open StudLit in your phone’s browser and sign in.</p></details>
  </div>
</section>
<section class="lp lp-end"><h2 class="lp-hd">Your next exam is on your slides<i>.</i></h2><button class="lp-btn" onclick="switchTab('workspace')">Upload a lecture</button></section>
'''
a = s.index('<footer>', s.index('id="view-home-extra"'))
s = s[:a] + FAQ + s[a:]

# 5. Styles (appended to the first <style> block)
CSS = r'''
/* ── Landing page (redesign stage 4) ─────────────────────────────────────── */
.lp{--lv:#7C5CFC;--lv2:#A78BFA;--lhl:rgba(253,224,71,.55);--lok:#34D399;--lmute:#A9A6C2;--lline:rgba(255,255,255,.09);--lcard:#13121F;position:relative;z-index:1;color:#fff;font-family:'Poppins',sans-serif}
.lp *{box-sizing:border-box}
.lp-hd{font-family:'Poppins',sans-serif;font-weight:700;letter-spacing:-.035em;line-height:1.05;margin:0;color:#fff}
.lp-hd i{font-style:normal;color:var(--lv)}
.lp-hero{position:relative;text-align:center;padding:88px 24px 0;overflow:hidden}
.lp-ambient{position:absolute;inset:0;z-index:-1;pointer-events:none;overflow:hidden;-webkit-mask-image:linear-gradient(180deg,#000,#000 55%,transparent 95%);mask-image:linear-gradient(180deg,#000,#000 55%,transparent 95%)}
.lp-ambient p{margin:0;white-space:nowrap;font-size:22px;line-height:2.25;color:rgba(255,255,255,.028);font-weight:600}
.lp-ambient p:nth-child(even){padding-left:140px}
.lp-ambient span{color:rgba(255,255,255,.05);background-image:linear-gradient(rgba(253,224,71,.085),rgba(253,224,71,.085));background-repeat:no-repeat;background-size:0 70%;background-position:0 65%;animation:lpAmb 14s infinite}
@keyframes lpAmb{0%,4%{background-size:0 70%}10%,30%{background-size:100% 70%}36%,100%{background-size:0 70%;background-position:100% 65%}}
.lp-paused .lp-ambient span{animation-play-state:paused}
.lp-hero::after{content:"";position:absolute;left:50%;bottom:-260px;width:1200px;height:520px;transform:translateX(-50%);background:radial-gradient(closest-side,rgba(124,92,252,.34),transparent);z-index:-1}
.lp-proof{display:inline-flex;align-items:center;gap:8px;font-size:14px;font-weight:500;color:var(--lmute);margin-bottom:24px}
.lp-proof .ic{color:var(--lok)}
.lp-hero h1{font-size:clamp(44px,8vw,100px);max-width:12ch;margin:0 auto 22px}
.lp-sub{font-size:clamp(16px,1.7vw,19px);line-height:1.6;color:var(--lmute);max-width:560px;margin:0 auto 34px}
.lp-btn{background:var(--lv);color:#fff;border:none;border-radius:14px;padding:16px 30px;font:600 16.5px 'Poppins',sans-serif;cursor:pointer;box-shadow:0 12px 36px rgba(124,92,252,.42);transition:transform .15s,background .15s}
.lp-btn:hover{background:#6B4BEB;transform:translateY(-2px)}
.lp-btn:focus-visible,.lp-tab:focus-visible,.lp-q summary:focus-visible,.lp-drop:focus-visible{outline:2px solid #FDE047;outline-offset:3px}
.lp-small{margin:14px 0 0;font-size:13.5px;color:rgba(169,166,194,.75)}
.lp-show{max-width:1080px;margin:60px auto 0;text-align:left}
.lp-frame{background:var(--lcard);border:1px solid var(--lline);border-radius:20px;box-shadow:0 40px 120px rgba(0,0,0,.55)}
.lp-tabs{display:flex;gap:4px;padding:10px;border-bottom:1px solid var(--lline);overflow-x:auto;scrollbar-width:none}
.lp-tabs::-webkit-scrollbar{display:none}
.lp-tab{display:flex;align-items:center;gap:8px;padding:10px 15px;border-radius:10px;border:none;background:none;color:var(--lmute);font:500 14.5px 'Poppins',sans-serif;cursor:pointer;white-space:nowrap}
.lp-tab.on{background:rgba(255,255,255,.08);color:#fff}
.lp-stage{min-height:360px;padding:34px;display:grid;place-items:center}
.lp-pane{display:none;width:100%;justify-items:center}.lp-pane.on{display:grid}
.lp-drop{width:min(520px,100%);border:2px dashed rgba(167,139,250,.4);border-radius:20px;padding:36px 24px;text-align:center;cursor:pointer;background:rgba(124,92,252,.05);color:#fff;font-family:'Poppins',sans-serif;display:flex;flex-direction:column;align-items:center}
.lp-drop b{display:block;font-size:19px;font-weight:600;margin:12px 0 4px}.lp-drop>span{color:var(--lmute);font-size:14.5px}
.lp-chips{display:flex;flex-wrap:wrap;justify-content:center;gap:8px;margin-top:20px}
.lp-chip{font-size:13px;font-weight:500;color:#fff;background:rgba(255,255,255,.07);border:1px solid var(--lline);border-radius:999px;padding:6px 12px}
.lp-demo{width:min(640px,100%)}
.lp-demo h4{font-size:21px;font-weight:600;margin:0 0 12px;line-height:1.35;color:#fff}
.lp-demo p{color:var(--lmute);font-size:15.5px;line-height:1.65;margin:0 0 10px}.lp-demo p b{color:#fff;font-weight:600}
.lp-from{display:inline-flex;gap:6px;align-items:center;font-size:13px;color:var(--lmute);margin-bottom:12px}.lp-from .ic{color:var(--lok)}
.lp-o{display:flex;gap:12px;padding:12px 14px;border:1px solid var(--lline);border-radius:10px;margin-top:8px;font-size:15px;color:var(--lmute)}
.lp-o b{color:#fff}.lp-o.ok{border-color:rgba(52,211,153,.55);background:rgba(52,211,153,.07);color:#fff}.lp-o.ok em{margin-left:auto;font-style:normal;font-weight:600;color:var(--lok);font-size:13px}
.lp-flip{border-radius:20px;padding:30px;text-align:center;background:linear-gradient(135deg,rgba(124,92,252,.25),rgba(124,92,252,.06));border:1px solid rgba(167,139,250,.35)}
.lp-flip .lp-from{justify-content:center}
.lp-demo .lp-flip-q{color:#fff;font-size:18px;font-weight:600}
.lp-big{font-size:52px;font-weight:700;letter-spacing:-.03em;margin:8px 0 4px;color:#fff}
.lp-sec{max-width:1080px;margin:0 auto;padding:120px 24px 0}
.lp-sec>.lp-hd{font-size:clamp(32px,5vw,58px);max-width:16ch}
.lp-h2s{font-size:clamp(30px,4.2vw,50px)!important}
.lp-lead{font-size:18px;line-height:1.6;color:var(--lmute);max-width:58ch;margin:16px 0 40px}
.lp-methods{display:grid;grid-template-columns:280px 1fr;gap:28px;align-items:center}
.lp-file{background:var(--lcard);border:1px solid var(--lline);border-radius:20px;padding:22px}
.lp-file-ic{width:46px;height:54px;border-radius:10px;background:linear-gradient(160deg,#f97316,#c2410c);display:flex;align-items:flex-end;justify-content:center;font-size:10px;font-weight:700;padding-bottom:7px;margin-bottom:14px}
.lp-file b{display:block;font-size:16px;font-weight:600}.lp-file span{font-size:13.5px;color:var(--lmute)}
.lp-mgrid{display:grid;grid-template-columns:repeat(4,1fr);gap:12px}
.lp-m{background:var(--lcard);border:1px solid var(--lline);border-radius:20px;padding:18px}
.lp-m .ic{color:var(--lv2);font-size:20px}.lp-m b{display:block;margin:12px 0 4px;font-size:15px;font-weight:600}.lp-m span{font-size:13.5px;color:var(--lmute);line-height:1.45}
.lp-proofsec{display:grid;grid-template-columns:1fr 1fr;gap:56px;align-items:center}
.lp-slide{background:#F4F2FB;color:#1B1830;border-radius:14px;aspect-ratio:16/10;padding:7%;box-shadow:0 30px 80px rgba(0,0,0,.45);position:relative}
.lp-slide h3{font-size:28px;font-weight:700;color:#2D2A6E;margin:0 0 16px}
.lp-slide p{font-size:16px;line-height:1.6;margin:0;max-width:30ch}
.lp-mark{background-image:linear-gradient(var(--lhl),var(--lhl));background-repeat:no-repeat;background-size:0 88%;background-position:0 60%;transition:background-size 1s cubic-bezier(.65,0,.35,1) .2s}
.lp-in .lp-mark{background-size:100% 88%}
.lp-pg{position:absolute;right:18px;bottom:14px;font-size:12px;color:#8C89A3}
.lp-card{margin:-56px 0 0 auto;width:78%;position:relative;background:#17152A;border:1px solid rgba(255,255,255,.14);border-radius:20px;padding:20px;box-shadow:0 24px 60px rgba(0,0,0,.55);opacity:0;transform:translateY(14px);transition:opacity .5s 1.1s,transform .5s 1.1s}
.lp-in .lp-card{opacity:1;transform:none}
.lp-card b{font-size:16px;font-weight:600;line-height:1.4;display:block}.lp-card p{margin:10px 0 0;color:var(--lmute);font-size:14.5px}
.lp-card small{display:flex;gap:7px;align-items:center;margin-top:14px;padding-top:12px;border-top:1px solid var(--lline);color:var(--lmute);font-size:13px}.lp-card small .ic{color:var(--lok)}
.lp-list{list-style:none;padding:0;margin:0;display:grid;gap:18px}
.lp-list li{display:flex;gap:14px}.lp-list .ic{color:var(--lok);font-size:20px;margin-top:2px}
.lp-list b{display:block;font-size:17px;font-weight:600;margin-bottom:3px}.lp-list span{color:var(--lmute);font-size:15px;line-height:1.55}
.lp-meter{margin-top:26px;padding:18px;border-radius:14px;border:1px solid rgba(52,211,153,.3);background:rgba(52,211,153,.05)}
.lp-meter div{display:flex;justify-content:space-between;font-size:14px;font-weight:600}.lp-meter i{display:block;height:7px;border-radius:999px;margin-top:10px;background:linear-gradient(90deg,var(--lok) 97%,rgba(255,255,255,.1) 97%)}
.lp-fgrid{display:grid;grid-template-columns:repeat(2,1fr);gap:16px}
.lp-f{background:var(--lcard);border:1px solid var(--lline);border-radius:20px;padding:26px;overflow:hidden}
.lp-f h3{font-size:20px;font-weight:600;margin:0 0 6px;color:#fff}.lp-f>p{color:var(--lmute);font-size:15px;line-height:1.55;margin:0 0 20px}
.lp-ui{background:#0D0C17;border:1px solid var(--lline);border-radius:14px;padding:16px;font-size:14px}
.lp-grade{display:flex;align-items:center;gap:16px}
.lp-ring{width:62px;height:62px;border-radius:50%;display:grid;place-items:center;font-weight:700;font-size:19px;background:conic-gradient(var(--lv) 0 84%,rgba(255,255,255,.08) 84%);position:relative}
.lp-ring::before{content:"";position:absolute;inset:7px;border-radius:50%;background:#0D0C17}.lp-ring span{position:relative}
.lp-row{display:flex;justify-content:space-between;color:var(--lmute);margin-top:6px}.lp-row b{color:#fff;font-weight:600}
.lp-wave{display:flex;align-items:center;gap:3px;height:34px;margin:10px 0}.lp-wave i{width:4px;border-radius:999px;background:var(--lv2);opacity:.85}
.lp-timer{display:flex;align-items:center;justify-content:space-between}.lp-timer b{font-size:34px;font-weight:700}.lp-timer span{color:var(--lmute)}
.lp-xp{height:7px;border-radius:999px;background:rgba(255,255,255,.08);margin-top:10px}.lp-xp i{display:block;height:100%;width:62%;border-radius:999px;background:var(--lv)}
.lp-chat p{margin:0 0 8px;padding:10px 12px;border-radius:14px;max-width:85%;line-height:1.45}.lp-chat .me{background:var(--lv);margin-left:auto}.lp-chat .ai{background:rgba(255,255,255,.07);color:#E9E7F5}
.lp-faq{max-width:800px}.lp-qs{margin-top:24px}
.lp-q{border-bottom:1px solid var(--lline)}.lp-q summary{list-style:none;cursor:pointer;padding:22px 0;font-size:18px;font-weight:600;display:flex;justify-content:space-between;gap:16px;color:#fff}
.lp-q summary::-webkit-details-marker{display:none}.lp-q summary::after{content:"+";color:var(--lv2);font-size:24px;line-height:1}.lp-q[open] summary::after{content:"\2212"}
.lp-q p{margin:0 0 22px;color:var(--lmute);font-size:15.5px;line-height:1.65}
.lp-end{text-align:center;padding:130px 24px 110px}
.lp-end .lp-hd{font-size:clamp(38px,6.4vw,80px);margin-bottom:30px}
@media(max-width:900px){.lp-hero{padding-top:52px}.lp-stage{padding:22px 16px;min-height:300px}.lp-methods,.lp-proofsec{grid-template-columns:1fr}.lp-mgrid{grid-template-columns:1fr 1fr}.lp-fgrid{grid-template-columns:1fr}.lp-sec{padding-top:90px}.lp-ambient p{font-size:16px}.lp-card{width:90%}}
@media(prefers-reduced-motion:reduce){.lp-ambient span{animation:none}.lp-mark,.lp-card{transition:none}}
/* Light theme: the landing keeps its dark stage, like the app's hero did. */
[data-theme="light"] .lp{color:#fff;background:#0B0A14}
[data-theme="light"] .lp-sec{max-width:none;padding-left:max(24px,calc((100% - 1032px)/2));padding-right:max(24px,calc((100% - 1032px)/2))}
'''
i = s.index('</style>')
s = s[:i] + CSS + s[i:]

# 6. Script: example tabs + scroll-triggered highlight, ambient pause off-screen
JS = r'''
<script>
/* Landing page (redesign stage 4): example tabs, and the slide highlight that
   plays when it scrolls into view. The ambient highlights pause off-screen. */
function lpTab(btn){
  var k=btn.getAttribute('data-lp'),root=btn.closest('.lp-frame');
  root.querySelectorAll('.lp-tab').forEach(function(t){var on=t===btn;t.classList.toggle('on',on);t.setAttribute('aria-selected',on);});
  root.querySelectorAll('.lp-pane').forEach(function(p){p.classList.toggle('on',p.getAttribute('data-lp')===k);});
}
(function(){
  if(!('IntersectionObserver' in window)){var pr=document.getElementById('lpProof');if(pr)pr.classList.add('lp-in');return;}
  var io=new IntersectionObserver(function(es){es.forEach(function(e){
    if(e.target.id==='lpProof'&&e.isIntersecting){e.target.classList.add('lp-in');}
    if(e.target.classList.contains('lp-hero')){var lp=e.target.closest('.lp');if(lp)lp.classList.toggle('lp-paused',!e.isIntersecting);}
  });},{threshold:.3});
  var pr=document.getElementById('lpProof'),he=document.querySelector('.lp-hero');
  if(pr)io.observe(pr);if(he)io.observe(he);
})();
</script>
'''
i = s.rindex('</body>')
s = s[:i] + JS + s[i:]

open(P, 'w', encoding='utf8').write(s)
print('ok', len(s))
