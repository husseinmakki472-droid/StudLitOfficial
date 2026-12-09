// Empty-result detection used to decide when a run failed and gets refunded.
const assert = require('assert');
const { hasContent } = require('../netlify/functions/study-background.js');
assert.strictEqual(hasContent('quiz', { questions: [] }), false);
assert.strictEqual(hasContent('quiz', { questions: [{}] }), true);
assert.strictEqual(hasContent('flashcards', null), false);
assert.strictEqual(hasContent('notes', { sections: [{}] }), true);
assert.strictEqual(hasContent('summary', { overview: 'x' }), true);
assert.strictEqual(hasContent('summary', {}), false);
const { isFatalAiError } = require('../netlify/functions/lib/grounded.js');
assert.strictEqual(isFatalAiError(429, { error: { code: 'insufficient_quota' } }), true);
assert.strictEqual(isFatalAiError(429, { error: { code: 'rate_limit_exceeded' } }), false);
assert.strictEqual(isFatalAiError(401, {}), true);
console.log('failure-state: all passed');
