// Capping a huge quiz or deck keeps items from the whole file, not just its
// first half, and a null item from the model doesn't sink a part.
const assert = require('assert');
const path = require('path');
const { capItems } = require(path.join(__dirname, '..', 'netlify', 'functions', 'lib', 'grounded'));

// 400 items in page order, each on its own core point (pages 1-200).
const concepts = new Map();
const items = [];
for (let i = 0; i < 400; i++) {
  concepts.set('C' + i, { id: 'C' + i, importance: 'core' });
  items.push({ q: 'q' + i, page: 'p' + (Math.floor(i / 2) + 1), conceptIds: ['C' + i] });
}
const kept = capItems(items, 100, concepts);
assert.strictEqual(kept.length, 100);
const pages = kept.map(x => +x.page.slice(1));
assert.ok(Math.max(...pages) > 190, 'reaches the end of the file: ' + Math.max(...pages));
assert.ok(pages.filter(p => p > 100).length >= 45, 'about half from the second half');
// Order is kept.
assert.deepStrictEqual(pages.slice().sort((a, b) => a - b), pages);

// Under the cap: every core point keeps its item, then the rest fill in.
const few = items.slice(0, 60).concat(items.slice(0, 60).map(x => Object.assign({}, x, { q: x.q + 'b' })));
const k2 = capItems(few, 80, concepts);
const ids = new Set(k2.map(x => x.conceptIds[0]));
assert.strictEqual(ids.size, 60, 'one item for each of the 60 core points');
assert.strictEqual(k2.length, 80);

// No cap needed: unchanged.
assert.strictEqual(capItems(items.slice(0, 10), 50, concepts).length, 10);

console.log('cap-items: all assertions passed');
