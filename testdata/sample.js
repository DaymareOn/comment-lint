// see #12
const inString = "#12 and // not a comment";
const tpl = `// not a comment ${1 + 1} and ${`nested // text`}`;
const re = /#12\/\/x/;
// tidy this up later TODO
// fixed in the next step
// since 2026-12 the cache is warm
// Le fichier est pour les tests
// This is used to add numbers.
// used to be exported

/**
 * Sums the numbers, skipping anything that is not finite.
 */
function documented(values) {
  let total = 0;
  for (const v of values) {
    if (Number.isFinite(v)) total += v;
  }
  return total;
}

function undocumented(values) {
  let total = 0;
  for (const v of values) {
    total += v;
  }
  return total;
}

const getter = { get size() { return 1; } };

// Not documented, but one line.
function tiny(a) { return a + 1; }

describe('isUsableNumber (issue #115)', () => {
  it('accepts 0', () => {
    function inner(a) {
      if (a) return 1;
      return 2;
    }
    inner(0);
  });
  it('flags PR 34 style titles', () => {});
});
