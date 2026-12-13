// Slide-aware chat: "on slide 4" reaches slide 4, whatever the file's length.
// The functions live in static/app.html, so they are lifted out and run here.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const src = fs.readFileSync(path.join(__dirname, '../static/app.html'), 'utf8');
const code = src.slice(src.indexOf('window._slViewing=null;'), src.indexOf('function slTrackViewing'));
const sandbox = { window: {}, wzChatContext: '' };
new Function('sb', 'with(sb){' + code.replace(/function (\w+)/g, 'sb.$1=function $1') + '}')(sandbox);
const { slChatSlideRefs, slChatFocus } = sandbox;

assert.deepStrictEqual(slChatSlideRefs('on slide 4 help me'), [{ kind: 'Slide', n: 4 }]);
assert.deepStrictEqual(slChatSlideRefs('Slides 3-5').map(r => r.n), [3, 4, 5]);
assert.deepStrictEqual(slChatSlideRefs('page 12, p. 7 and pg 2').map(r => r.n), [12, 7, 2]);
assert.strictEqual(slChatSlideRefs('slides 1 to 40').length, 6);
assert.deepStrictEqual(slChatSlideRefs('what is the allee effect'), []);

sandbox.wzChatContext = Array.from({ length: 18 }, (_, i) =>
  '[Slide ' + (i + 1) + ']\nTitle ' + (i + 1) + (i === 7 ? '\nFrom the slide image: fastest growth at K/2 = 250' : '')).join('\n\n');
let f = slChatFocus('On slide 8: why there?', []);
assert.ok(f.focus.includes('K/2 = 250') && !f.focus.includes('Title 9'));
assert.ok(/slide 8, which they named/.test(f.focusLabel));
f = slChatFocus('explain slide 40', []);
assert.ok(/slide 40 not found \(the file has 18 slides\)/.test(f.focusLabel));
assert.strictEqual(slChatFocus('what is the allee effect', []).focus, '');
f = slChatFocus('and the second bullet?', [{ role: 'user', content: 'slide 3 please' }, { role: 'assistant', content: 'x' }, { role: 'user', content: 'and the second bullet?' }]);
assert.ok(f.focus.startsWith('[Slide 3]'));

// A PDF's [Page n] answers "slide 2" too.
sandbox.wzChatContext = '[Page 1]\nIntro\n\n[Page 2]\nLogistic growth';
assert.ok(slChatFocus('help with slide 2', []).focus.includes('Logistic growth'));
// "explain this" after moving to a slide: that slide, marked fresh; before moving: not fresh.
sandbox.wzChatContext = '[Slide 8]\nK = 500\n\n[Slide 9]\nThree phases';
const el = { isConnected: true, getClientRects: () => [1] };
sandbox.window._slLastChatAt = 1000;
sandbox.window._slViewing = { kind: 'Slide', n: 9, el, t: Date.now() };
f = slChatFocus('explain this', []);
assert.ok(f.focus.includes('Three phases') && f.fresh === true);
sandbox.window._slLastChatAt = Date.now() + 1;
assert.strictEqual(slChatFocus('explain this', []).fresh, false);
assert.strictEqual(slChatFocus('on slide 8', []).fresh, false);
console.log('chat-slides: all passed');
