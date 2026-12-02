// Tests of comment-lint: the rules module on fixture files and inline snippets, and the command-line scanner on a
// throwaway git repository. Run: node --test comment-lint.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { lintText, newViolations, isScanned, RULES, parseConfig, policyFor, findRepoRoot } from './rules.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(HERE, 'cli.mjs');

/** Lints a snippet as if it were the file `name` and returns `line:rule` strings. */
function hits(text, name) {
  return lintText(text, name).map((v) => `${v.line}:${v.rule}`);
}

/** Lints a snippet and returns only the rule ids, in order. */
function ruleIds(text, name) {
  return lintText(text, name).map((v) => v.rule);
}

/** Lints a fixture file of the testdata folder and returns `line:rule` strings. */
function fixture(name) {
  const text = fs.readFileSync(path.join(HERE, 'testdata', name), 'utf8');
  return hits(text, name);
}

test('fixtures: JavaScript', () => {
  assert.deepEqual(fixture('sample.js'), ['1:issue-ref', '5:todo', '6:history', '7:date', '8:non-english', '10:history', '23:missing-doc', '36:test-name', '44:test-name']);
});

test('fixtures: Go', () => {
  assert.deepEqual(fixture('sample.go'), ['12:missing-doc', '21:issue-ref', '22:test-name', '23:test-name']);
});

test('fixtures: Python', () => {
  assert.deepEqual(fixture('sample.py'), ['1:issue-ref', '3:todo', '16:missing-doc', '27:test-name']);
});

test('fixtures: C#', () => {
  assert.deepEqual(fixture('sample.cs'), ['15:missing-doc', '25:test-name', '30:history']);
});

test('fixtures: C++', () => {
  assert.deepEqual(fixture('sample.cpp'), ['3:issue-ref', '7:test-name', '10:missing-doc', '24:missing-doc']);
});

test('fixtures: CSS, shell, YAML, PowerShell, HTML, batch', () => {
  assert.deepEqual(fixture('sample.css'), ['3:issue-ref']);
  assert.deepEqual(fixture('sample.sh'), ['2:todo', '4:issue-ref']);
  assert.deepEqual(fixture('sample.yml'), ['1:issue-ref', '3:issue-ref', '3:history']);
  assert.deepEqual(fixture('sample.ps1'), ['1:issue-ref']);
  assert.deepEqual(fixture('sample.html'), ['1:issue-ref', '4:history', '9:issue-ref']);
  assert.deepEqual(fixture('sample.bat'), ['2:issue-ref', '3:todo']);
});

test('excerpts are trimmed and at most 120 characters', () => {
  const long = '// see #12 ' + 'x'.repeat(300);
  const [v] = lintText(long, 'a.js');
  assert.equal(v.rule, 'issue-ref');
  assert.ok(v.excerpt.length <= 120);
  assert.equal(lintText('//   see #12   \n', 'a.js')[0].excerpt, 'see #12');
});

test('issue-ref: C-like positives', () => {
  for (const c of ['// see #12', '// (#12)', '// #12/#13', '// issues #5', '// PR 34', '// pull request 34', '// https://github.com/a/b/issues/7', '// https://github.com/a/b/pull/7', '/* see #12 */', '/// summary #3']) {
    assert.deepEqual(ruleIds(c + '\n', 'a.ts'), ['issue-ref'], c);
  }
});

test('issue-ref: C-like negatives', () => {
  for (const c of ['const s = "#12";\n', "const s = '#12';\n", 'const s = `#12`;\n', '// #fff\n', '// #1a2b3c\n', '// #region\n', '// #pragma once\n', '#!/usr/bin/env node\n', 'const r = /#12/;\n']) {
    assert.deepEqual(ruleIds(c, 'a.js'), [], c);
  }
  assert.deepEqual(ruleIds('#include <x>\n#pragma once\n#define A "#12"\n', 'a.h'), []);
  assert.deepEqual(ruleIds('/* #fff */\na { color: #123456; }\n', 'a.css'), []);
});

test('issue-ref: a quoted example is not a citation', () => {
  assert.deepEqual(ruleIds('// a login after "@" and "#12" would link a ticket\n', 'a.go'), []);
  assert.deepEqual(ruleIds('// finds “#657” in a message\n', 'a.go'), []);
  assert.deepEqual(ruleIds('// a quote left open " and a real ref #12\n', 'a.go'), ['issue-ref']);
  assert.deepEqual(ruleIds('// fetches "repos/o/r/issues/5?page=1"\n', 'a.go'), []);
  assert.deepEqual(ruleIds('// see #657 and "#12"\n', 'a.go'), ['issue-ref']);
});

test('issue-ref: hash family', () => {
  assert.deepEqual(hits('x = 1  # see #12\n', 'a.py'), ['1:issue-ref']);
  assert.deepEqual(hits('x = "#12"\ny = \'# see #12\'\n', 'a.py'), []);
  assert.deepEqual(hits('def f():\n    """Explains issue #4."""\n    return 1\n', 'a.py'), ['2:issue-ref']);
  assert.deepEqual(hits('x = """issue #4"""\n', 'a.py'), []);
  assert.deepEqual(hits('echo "${#v}" $# x#12\n', 'a.sh'), []);
  assert.deepEqual(hits('# see #12\n', 'a.sh'), ['1:issue-ref']);
  assert.deepEqual(hits('a: b # see #12\nc: "d # e"\n', 'a.yaml'), ['1:issue-ref']);
});

test('issue-ref: markup and batch', () => {
  assert.deepEqual(hits('<a href="#12">x</a>\n<!-- see #12 -->\n', 'a.xml'), ['2:issue-ref']);
  assert.deepEqual(hits('<p style="color:#123456">x</p>\n', 'a.html'), []);
  assert.deepEqual(hits('REM see #12\nrem ok\necho REM #12\n', 'a.bat'), ['1:issue-ref']);
  assert.deepEqual(hits(':: PR 34\n', 'a.cmd'), ['1:issue-ref']);
});

test('lexer: a template literal holding slashes is not a comment', () => {
  assert.deepEqual(hits('const s = `// not a comment ${a} // still not`;\n', 'a.js'), []);
  assert.deepEqual(hits('const s = `a ${ /* see #12 */ b } c`;\n', 'a.js'), ['1:issue-ref']);
  assert.deepEqual(hits('const s = `a ${`b // c`} d`;\n', 'a.js'), []);
});

test('lexer: regex literals and division', () => {
  assert.deepEqual(hits('const r = /"/; // see #12\n', 'a.js'), ['1:issue-ref']);
  assert.deepEqual(hits('const r = /[/"]x/g; // see #12\n', 'a.js'), ['1:issue-ref']);
  assert.deepEqual(hits('const q = a / b; // see #12\n', 'a.js'), ['1:issue-ref']);
  assert.deepEqual(hits('const r = (x) => /\'/.test(x); // see #12\n', 'a.js'), ['1:issue-ref']);
});

test('lexer: other string forms', () => {
  assert.deepEqual(hits('s := `// not a comment`\n// see #12\n', 'a.go'), ['2:issue-ref']);
  assert.deepEqual(hits('var s = @"// not ""a"" comment";\n// see #12\n', 'a.cs'), ['2:issue-ref']);
  assert.deepEqual(hits('var s = $"// {x}";\n// see #12\n', 'a.cs'), ['2:issue-ref']);
  assert.deepEqual(hits('var s = """\n// not a comment\n""";\n', 'a.cs'), []);
  assert.deepEqual(hits('const char* s = R"x(// not ) a comment)x";\n// see #12\n', 'a.cpp'), ['2:issue-ref']);
  assert.deepEqual(hits("int x = 1'000; // see #12\n", 'a.cpp'), ['1:issue-ref']);
  assert.deepEqual(hits("fn f<'a>(x: &'a str) {} // see #12\n", 'a.rs'), ['1:issue-ref']);
  assert.deepEqual(hits('a { background: url(http://x.test/a.png); }\n/* see #12 */\n', 'a.css'), ['2:issue-ref']);
  assert.deepEqual(hits('a { background: url(http://x.test/a.png); } // see #12\n', 'a.scss'), ['1:issue-ref']);
});

test('lexer: script and style inside HTML', () => {
  const html = '<script>\nvar s = "<!-- no -->"; // see #12\n</script>\n<style>\n/* see #13 */\n</style>\n';
  assert.deepEqual(hits(html, 'a.html'), ['2:issue-ref', '5:issue-ref']);
});

test('date: positives and negatives', () => {
  assert.deepEqual(ruleIds('// 2026-12-01\n', 'a.js'), ['date']);
  assert.deepEqual(ruleIds('// since 2026-12 it works\n', 'a.js'), ['date']);
  assert.deepEqual(ruleIds('# 2031-01-31\n', 'a.py'), ['date']);
  assert.deepEqual(ruleIds('<!-- 2026-12-01 -->\n', 'a.xml'), ['date']);
  assert.deepEqual(ruleIds('// 1999-12-01\n', 'a.js'), []);
  assert.deepEqual(ruleIds('// 2026-13-01\n', 'a.js'), []);
  assert.deepEqual(ruleIds('const d = "2026-12-01";\n', 'a.js'), []);
});

test('history: positives and negatives', () => {
  const phrases = ['used to live inline', 'Reads the file. This flag used to be global', 'Reads the file. used to wrap it','main() used to wrap a call', 'used to be exported', 'previously a map', 'formerly the main entry', 'originally written for x', 'pre-#7 behaviour', 'before #7 this', 'since #7 this', 'post-#7 code', 'was renamed', 'was changed to x', 'was removed', 'the old code', 'the old version', 'fixed in v2', 'regression of the cache'];
  for (const p of phrases) assert.ok(ruleIds('// ' + p + '\n', 'a.js').includes('history'), p);
  for (const p of ['a lock no longer held is released', 'this is used to compute totals', 'it can be used to filter', 'fixed width columns', 'the old, odd, ordering', 'Used to confirm the target', 'Reads the checks file. Used to choose an existing check','clear any previously written copy', 'a number, used to size a need', 'a number (used to size a need)', 'the course is fixed in advance', 'when nothing was removed it stays', 'a record whose post was changed fails', 'the directory was removed and the restore failed']) {
    assert.ok(!ruleIds('// ' + p + '\n', 'a.js').includes('history'), p);
  }
});

test('todo: positives and negatives', () => {
  assert.deepEqual(ruleIds('// TODO: a\n', 'a.js'), ['todo']);
  assert.deepEqual(ruleIds('// FIXME later\n', 'a.js'), ['todo']);
  assert.deepEqual(ruleIds('// todo: rename\n', 'a.js'), ['todo']);
  assert.deepEqual(ruleIds('// Todo: rename\n', 'a.js'), ['todo']);
  assert.deepEqual(ruleIds('// TODO later\n', 'a.js'), ['todo']);
  assert.deepEqual(ruleIds('// A "todo" task should not be visible\n', 'a.js'), []);
  assert.deepEqual(ruleIds('// fixme later and todo list\n', 'a.js'), []);
  assert.deepEqual(ruleIds('# XXX\n', 'a.py'), ['todo']);
  assert.deepEqual(ruleIds('<!-- TODO -->\n', 'a.html'), ['todo']);
  assert.deepEqual(ruleIds('REM TODO\n', 'a.bat'), ['todo']);
  assert.deepEqual(ruleIds('// xxx\n', 'a.js'), []);
  assert.deepEqual(ruleIds('// todos and fixmes\n', 'a.js'), []);
  assert.deepEqual(ruleIds('const todo = "TODO";\n', 'a.js'), []);
});

test('non-english: two function words of one language, two accents, or a non-Latin word', () => {
  assert.deepEqual(ruleIds('// Le fichier est ici\n', 'a.js'), ['non-english']);
  assert.deepEqual(ruleIds('# des tests pour la suite\n', 'a.py'), ['non-english']);
  assert.deepEqual(ruleIds('// Résumé\n', 'a.js'), ['non-english']);
  assert.deepEqual(ruleIds('<!-- Une cellule qui sert -->\n', 'a.xml'), ['non-english']);
  assert.deepEqual(ruleIds('// los datos para cada fila\n', 'a.js'), ['non-english']);
  assert.deepEqual(ruleIds('// Der Wert wird nicht gespeichert\n', 'a.go'), ['non-english']);
  assert.deepEqual(ruleIds('# het bestand wordt gelezen\n', 'a.py'), ['non-english']);
  assert.deepEqual(ruleIds('// Größe\n', 'a.js'), ['non-english']);
  assert.deepEqual(ruleIds('// Проверка входных данных\n', 'a.js'), ['non-english']);
  assert.deepEqual(ruleIds('// 入力を検証する\n', 'a.js'), ['non-english']);
  assert.deepEqual(ruleIds('// Configuración de la conexión a la base\n', 'a.js'), ['non-english']);
});

test('non-english: English comments with a loan word, a symbol or a code word stay clean', () => {
  assert.deepEqual(ruleIds('// la\n', 'a.js'), []);
  assert.deepEqual(ruleIds('// Café\n', 'a.js'), []);
  assert.deepEqual(ruleIds('// the la la la song\n', 'a.js'), []);
  assert.deepEqual(ruleIds('// Δt is the step, in seconds\n', 'a.js'), []);
  assert.deepEqual(ruleIds('// el is the DOM element; es modules only\n', 'a.js'), []);
  assert.deepEqual(ruleIds('// as is, do it per second, non-null\n', 'a.js'), []);
  assert.deepEqual(ruleIds('// 3 × 4 ÷ 2\n', 'a.js'), []);
  assert.deepEqual(ruleIds("// Avoids \\b\\w which doesn't match Unicode letters like É, Ø, etc.\n", 'a.ts'), []);
  assert.deepEqual(ruleIds('// Title case for cased scripts; non-cased scripts (中文, العربية) are kept as they are.\n', 'a.cs'), []);
  assert.deepEqual(ruleIds('// "français" → "Français"; non-cased scripts (中文, العربية, …) are left unchanged.\n', 'a.cs'), []);
  assert.deepEqual(ruleIds('const s = "le fichier est ici";\n', 'a.js'), []);
  assert.deepEqual(ruleIds('// the tester sees "Échec : terminated" and “Êtes-vous” instead\n', 'a.js'), []);
});

test('non-english: a sentence split over adjacent lines is one comment', () => {
  assert.deepEqual(hits('// la liste\n// des fichiers\nconst a = 1;\n', 'a.js'), ['1:non-english']);
});

test('test-name: JavaScript titles', () => {
  assert.deepEqual(hits("describe('isUsableNumber (issue #115)', () => {});\n", 'a.test.js'), ['1:test-name']);
  assert.deepEqual(hits("it('accepts 0', () => {});\n", 'a.test.js'), []);
  assert.deepEqual(hits("test.only('Issue115 works', () => {});\n", 'a.test.js'), ['1:test-name']);
  assert.deepEqual(hits("it('works since 2026-12-01', () => {});\n", 'a.test.js'), ['1:date']);
  assert.deepEqual(hits("it('keeps what it used to do', () => {});\n", 'a.test.js'), ['1:history']);
  assert.deepEqual(hits('it(`covers pull request 5`, () => {});\n', 'a.test.js'), ['1:test-name']);
  assert.deepEqual(hits("/\\bx/.test('issue #12');\nconst s = \"it('issue #12')\";\n", 'a.js'), []);
});

test('test-name: Go, Python, C#, C++', () => {
  assert.deepEqual(hits('func TestIssue12(t *testing.T) {}\nfunc TestPlain(t *testing.T) {}\n', 'a_test.go'), ['1:test-name']);
  assert.deepEqual(hits('func TestPlain(t *testing.T) {\n\tt.Run("case issue #3", nil)\n\tt.Run("case plain", nil)\n}\n', 'a_test.go'), ['2:test-name']);
  assert.deepEqual(hits('def test_issue_12_x():\n    pass\n\ndef test_plain():\n    pass\n', 'test_a.py'), ['1:test-name']);
  assert.deepEqual(hits('class A {\n  [Fact]\n  public void Issue12_Works() {}\n  [Theory]\n  public void Plain() {}\n}\n', 'A.cs'), ['3:test-name']);
  assert.deepEqual(hits('TEST(Suite, Issue12Works) {}\nTEST_F(Fixture, Plain) {}\n', 'a.cc'), ['1:test-name']);
});

test('missing-doc: JavaScript', () => {
  const six = 'function f(a) {\n  const b = a + 1;\n  const c = b + 1;\n  const d = c + 1;\n  const e = d + 1;\n  return e;\n}\n';
  assert.deepEqual(hits(six, 'a.js'), ['1:missing-doc']);
  assert.deepEqual(hits('/** Adds four. */\n' + six, 'a.js'), []);
  assert.deepEqual(hits('// Adds four.\n' + six, 'a.js'), []);
  assert.deepEqual(hits('/** Adds four. */\n\n' + six, 'a.js'), ['3:missing-doc']);
  assert.deepEqual(hits('/** Adds four. */\nexport ' + six, 'a.js'), []);
  assert.deepEqual(hits('const o = {\n  get size() { return 1; },\n};\n', 'a.js'), []);
  assert.deepEqual(hits('function tiny(a) { return a + 1; }\n', 'a.js'), []);
  assert.deepEqual(hits('function branchy(a) { if (a) return 1; return 2; }\n', 'a.js'), ['1:missing-doc']);
  assert.deepEqual(hits('foo(); // trailing\nfunction branchy(a) { if (a) return 1; return 2; }\n', 'a.js'), ['2:missing-doc']);
});

test('missing-doc: JavaScript function forms', () => {
  const body = '{\n  if (a) return 1;\n  return 2;\n}';
  assert.deepEqual(hits(`const f = (a) => ${body};\n`, 'a.js'), ['1:missing-doc']);
  assert.deepEqual(hits(`/** Doc. */\nconst f = (a) => ${body};\n`, 'a.js'), []);
  assert.deepEqual(hits(`export const f = async function (a) ${body};\n`, 'a.js'), ['1:missing-doc']);
  assert.deepEqual(hits(`class A {\n  m(a) ${body}\n  /** Doc. */\n  n(a) ${body}\n}\n`, 'a.js'), ['2:missing-doc']);
  assert.deepEqual(hits(`module.exports = {\n  m(a) ${body},\n  n: (a) => ${body},\n};\n`, 'a.js'), ['2:missing-doc', '6:missing-doc']);
  assert.deepEqual(hits(`describe('x', () => {\n  function helper(a) ${body}\n  it('y', () => { helper(1); });\n});\n`, 'a.test.js'), []);
  assert.deepEqual(hits(`const f = x => x.map((y) => y + 1);\n`, 'a.js'), []);
});

test('missing-doc: Go, Python, C#', () => {
  assert.deepEqual(hits('func F(a int) int {\n\tif a > 1 {\n\t\treturn 1\n\t}\n\treturn 2\n}\n', 'a.go'), ['1:missing-doc']);
  assert.deepEqual(hits('// F does it.\nfunc F(a int) int {\n\tif a > 1 {\n\t\treturn 1\n\t}\n\treturn 2\n}\n', 'a.go'), []);
  assert.deepEqual(hits('func (r *R) M() interface{} {\n\tif r == nil {\n\t\treturn nil\n\t}\n\treturn r\n}\n', 'a.go'), ['1:missing-doc']);
  assert.deepEqual(hits('func TestX(t *testing.T) {\n\tif true {\n\t}\n}\n', 'a_test.go'), []);
  assert.deepEqual(hits('def f(a):\n    if a:\n        return 1\n    return 2\n', 'a.py'), ['1:missing-doc']);
  assert.deepEqual(hits('def f(a):\n    """Does it."""\n    if a:\n        return 1\n    return 2\n', 'a.py'), []);
  assert.deepEqual(hits('class A:\n    def m(self, a):\n        for x in a:\n            pass\n', 'a.py'), ['2:missing-doc']);
  assert.deepEqual(hits('def f(a):\n    return a\n', 'a.py'), []);
  assert.deepEqual(hits('def test_f():\n    if True:\n        pass\n', 'a.py'), []);
  assert.deepEqual(hits('class A {\n  public int M(int a)\n  {\n    if (a > 1) return 1;\n    return 2;\n  }\n}\n', 'A.cs'), ['2:missing-doc']);
  assert.deepEqual(hits('class A {\n  /// <summary>Does it.</summary>\n  [Obsolete]\n  public int M(int a)\n  {\n    if (a > 1) return 1;\n    return 2;\n  }\n}\n', 'A.cs'), []);
  assert.deepEqual(hits('class A {\n  public A(int a) : base(a)\n  {\n    if (a > 1) { }\n  }\n}\n', 'A.cs'), ['2:missing-doc']);
});

test('missing-doc: C and C++', () => {
  const body = '{\n  if (a) return 1;\n  return 2;\n}\n';
  const indented = body.replace(/\n(?=.)/g, '\n  ');
  assert.deepEqual(hits('int f(int a) ' + body, 'a.cpp'), ['1:missing-doc']);
  assert.deepEqual(hits('/// Does it.\nint f(int a) ' + body, 'a.cpp'), []);
  assert.deepEqual(hits('/** Does it. */\nint f(int a) ' + body, 'a.cpp'), []);
  assert.deepEqual(hits('// Does it.\nstatic inline int f(int a) ' + body, 'a.c'), []);
  assert.deepEqual(hits('int x;\n\n// Does it.\n\nint f(int a) ' + body, 'a.cpp'), ['5:missing-doc']);
  assert.deepEqual(hits('class A {\n public:\n  int get() const { return n; }\n  int n;\n};\n', 'a.hpp'), []);
  assert.deepEqual(hits('class A {\n public:\n  int m(int a) ' + indented + '};\n', 'a.hpp'), ['3:missing-doc']);
  assert.deepEqual(hits('class A {\n  /// Does it.\n  int m(int a) ' + indented + '};\n', 'a.hpp'), []);
  assert.deepEqual(hits('A::A(int a) : n(a) ' + body, 'a.cpp'), []);
  assert.deepEqual(hits('int Foo::bar(int a) ' + body, 'a.cpp'), []);
  assert.deepEqual(hits('int Foo::bar(int a) ' + body + 'TEST(S, N) ' + body + 'int g(int a) ' + body, 'a.cpp'), ['9:missing-doc']);
  assert.deepEqual(hits('/// Does it.\ntemplate <typename T>\nT f(T a) ' + body, 'a.hpp'), []);
  assert.deepEqual(hits('template <typename T>\n/// Does it.\nT f(T a) ' + body, 'a.hpp'), []);
  assert.deepEqual(hits('template <typename T>\nT f(T a) ' + body, 'a.hpp'), ['2:missing-doc']);
  assert.deepEqual(hits('TEST(Suite, Name) ' + body, 'a_test.cpp'), []);
  assert.deepEqual(hits('TEST_F(Fixture, Name) ' + body, 'a_test.cpp'), []);
  assert.deepEqual(hits('int f(int);\nint g(int a) const;\nint h(int a) = delete;\n', 'a.h'), []);
  assert.deepEqual(hits('namespace a {\nint v;\n}\nextern "C" {\nint w(int);\n}\n', 'a.h'), []);
  assert.deepEqual(hits('namespace a {\nint f(int a) ' + body + '}\n', 'a.cpp'), ['2:missing-doc']);
  assert.deepEqual(hits('extern "C" {\nint f(int a) ' + body + '}\n', 'a.h'), ['2:missing-doc']);
  assert.deepEqual(hits('auto f = [](int a) ' + body.replace('}\n', '};\n'), 'a.cpp'), []);
  assert.deepEqual(hits('int v[] = {\n  1,\n  2,\n  3,\n};\nenum E {\n  A,\n  B,\n  C,\n};\n', 'a.cpp'), []);
  assert.deepEqual(hits('#define M(a) do { \\\n  if (a) f(); \\\n  g(); \\\n  h(); } while (0)\nint x;\n', 'a.h'), []);
  assert.deepEqual(hits('struct S {\n  S(int a) : n{a}, m{a} ' + indented + '  int n, m;\n};\n', 'a.h'), ['2:missing-doc']);
});

test('newViolations: moving a faulty comment reports nothing, adding one does', () => {
  const old = '// see #12\nconst a = 1;\nconst b = 2;\n';
  assert.deepEqual(newViolations(old, 'const a = 1;\n// see #12\nconst b = 2;\n', 'a.js'), []);
  assert.deepEqual(newViolations(old, old + '// see #13\n', 'a.js').map((v) => v.excerpt), ['see #13']);
  assert.equal(newViolations(old, old + '// see #12\n', 'a.js').length, 1);
  assert.equal(newViolations('', old, 'a.js').length, 1);
  assert.deepEqual(newViolations(old, 'const a = 1;\n', 'a.js'), []);
});

test('isScanned: the languages the linter reads', () => {
  for (const f of ['a.js', 'a.mjs', 'a.ts', 'a.tsx', 'a.go', 'a.cs', 'a.cpp', 'a.h', 'a.py', 'a.sh', 'a.ps1', 'a.yml', 'a.toml', 'a.rb', 'Makefile', 'Dockerfile', 'a.html', 'a.csproj', 'a.bat', 'C:\\x\\a.css']) {
    assert.equal(isScanned(f), true, f);
  }
  for (const f of ['a.md', 'a.json', 'a.txt', 'a.bin', 'a.min.js', 'LICENSE']) assert.equal(isScanned(f), false, f);
});

test('every rule id is a documented rule', () => {
  assert.deepEqual(RULES, ['issue-ref', 'date', 'history', 'todo', 'non-english', 'test-name', 'missing-doc']);
});

/** Runs the command-line scanner and returns its status and output. */
function runCli(args) {
  const r = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8' });
  return { status: r.status, out: r.stdout, err: r.stderr };
}

/** Creates a throwaway git repository holding the given files and returns its path. */
function makeRepo(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'comment-lint-'));
  spawnSync('git', ['-C', dir, 'init', '-q']);
  for (const [name, body] of Object.entries(files)) {
    const full = path.join(dir, name);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body);
  }
  return dir;
}

test('cli: reports violations with exit 1 and a summary', () => {
  const dir = makeRepo({ 'a.js': '// see #12\n', 'sub/b.py': '# TODO x\n', 'c.md': 'see #12\n', 'node_modules/x/d.js': '// see #12\n', 'e.min.js': '// see #12\n', 'testdata/f.js': '// see #12\n', 'docs/g.js': '// see #12\n' });
  fs.writeFileSync(path.join(dir, '.comment-lint.json'), JSON.stringify({ exclude: ['docs/**'] }));
  const r = runCli([dir]);
  assert.equal(r.status, 1);
  assert.match(r.out, /^a\.js:1: issue-ref: see #12$/m);
  assert.match(r.out, /^sub\/b\.py:1: todo: TODO x$/m);
  assert.doesNotMatch(r.out, /node_modules|e\.min|testdata|docs\//);
  assert.match(r.out, /^issue-ref: 1$/m);
  assert.match(r.out, /^todo: 1$/m);
  assert.match(r.out, /^files scanned: js=1 py=1$/m);
  assert.match(r.out, /^no function finder for missing-doc: 0 files of other languages$/m);
});

test('cli: --rules filters, --json prints data, a clean repository exits 0', () => {
  const dir = makeRepo({ 'a.js': '// see #12\n// TODO x\n' });
  const only = runCli(['--rules', 'todo', dir]);
  assert.equal(only.status, 1);
  assert.doesNotMatch(only.out, /issue-ref: see/);
  const json = JSON.parse(runCli(['--json', dir]).out);
  assert.equal(json.violations.length, 2);
  assert.equal(json.summary.counts['issue-ref'], 1);
  const clean = makeRepo({ 'a.js': '// fine\n' });
  assert.equal(runCli([clean]).status, 0);
});

test('cli: C and C++ files are checked for missing-doc, not listed as unsupported', () => {
  const dir = makeRepo({ 'a.cpp': 'int f(int a) {\n  if (a) return 1;\n  return 2;\n}\n', 'b.h': 'int y;\n' });
  const r = runCli([dir]);
  assert.match(r.out, /^a\.cpp:1: missing-doc: int f\(int a\) \{$/m);
  assert.doesNotMatch(r.out, /unsupported/);
  assert.equal(JSON.parse(runCli(['--json', dir]).out).summary.unsupportedMissingDocCpp, undefined);
});

test('cli: usage errors and unreadable repositories exit 2', () => {
  assert.equal(runCli([]).status, 2);
  assert.equal(runCli(['--bogus', HERE]).status, 2);
  assert.equal(runCli(['--rules', 'nope', HERE]).status, 2);
  assert.equal(runCli([path.join(os.tmpdir(), 'comment-lint-missing-dir')]).status, 2);
  const notRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'comment-lint-plain-'));
  assert.equal(runCli([notRepo]).status, 2);
});

/** Writes a `.comment-lint.json` in a repository folder from a JavaScript value. */
function writeConfig(dir, cfg) {
  fs.writeFileSync(path.join(dir, '.comment-lint.json'), JSON.stringify(cfg));
}

test('config: parseConfig accepts a valid file and rejects each malformed entry by name', () => {
  const ok = { exclude: ['docs/**'], allow: [{ rule: 'date', paths: ['a/*.go'], reason: 'fixture data' }] };
  assert.equal(parseConfig(JSON.stringify(ok)).allow.length, 1);
  const bad = [
    [{ allow: [{ rule: 'nope', paths: ['a'], reason: 'r' }] }, /allow\[0\]: unknown rule/],
    [{ allow: [{ rule: 'date', paths: ['a'], reason: '  ' }] }, /allow\[0\]: reason/],
    [{ allow: [{ rule: 'date', paths: [], reason: 'r' }] }, /allow\[0\]\.paths/],
    [{ allow: [{ rule: 'date', paths: ['a'], reason: 'r', extra: 1 }] }, /allow\[0\]: unknown key "extra"/],
    [{ allow: [{ rule: 'date', paths: ['a'], reason: 'r' }, { rule: 'todo' }] }, /allow\[1\]/],
    [{ exclude: [] }, /exclude/],
    [{ other: 1 }, /unknown key "other"/],
  ];
  for (const [cfg, re] of bad) assert.throws(() => parseConfig(JSON.stringify(cfg)), re);
  assert.throws(() => parseConfig('{nope'), /not valid JSON/);
});

test('policy: one predicate for checked files and allowed rules', () => {
  const cfg = parseConfig(JSON.stringify({ exclude: ['docs'], allow: [{ rule: 'date', paths: ['internal/*_test.go'], reason: 'fixture data' }] }));
  assert.equal(policyFor(cfg, 'src/a.js').checked, true);
  assert.equal(policyFor(cfg, 'node_modules/x/a.js').checked, false);
  assert.equal(policyFor(cfg, 'src/vendor/a.js').checked, false);
  assert.equal(policyFor(cfg, 'docs/a.js').checked, false);
  assert.equal(policyFor(cfg, 'README.md').checked, false);
  const p = policyFor(cfg, 'internal/price_test.go');
  assert.deepEqual([...p.allowed], ['date']);
  assert.equal(policyFor(cfg, 'internal/sub/price_test.go').allowed.size, 0);
});

test('config: findRepoRoot walks up to the folder holding .git', () => {
  const dir = makeRepo({ 'a/b/c.js': 'x\n' });
  assert.equal(path.resolve(findRepoRoot(path.join(dir, 'a', 'b', 'c.js'))), path.resolve(dir));
  const plain = fs.mkdtempSync(path.join(os.tmpdir(), 'comment-lint-norepo-'));
  fs.writeFileSync(path.join(plain, 'a.js'), 'x\n');
  assert.equal(findRepoRoot(path.join(plain, 'a.js')), null);
});

test('cli: allow entries suppress their hits and the summary counts them', () => {
  const dir = makeRepo({ 'int/a_test.go': '// valid until 2026-06-30\n// see #12\n', 'int/b.go': '// valid until 2026-06-30\n' });
  writeConfig(dir, { allow: [{ rule: 'date', paths: ['int/*_test.go'], reason: 'fixture data' }, { rule: 'todo', paths: ['nothing/**'], reason: 'unused entry' }] });
  const r = runCli([dir]);
  assert.equal(r.status, 1);
  assert.doesNotMatch(r.out, /^int\/a_test\.go:1:/m);
  assert.match(r.out, /^int\/a_test\.go:2: issue-ref/m);
  assert.match(r.out, /^int\/b\.go:1: date/m);
  assert.match(r.out, /^allow: date int\/\*_test\.go suppressed 1 \(fixture data\)$/m);
  assert.match(r.out, /^allow unused: todo nothing\/\*\*$/m);
});

test('cli: a malformed allow entry is a usage error naming the entry', () => {
  const cases = [
    [{ allow: [{ rule: 'nope', paths: ['a'], reason: 'r' }] }, /allow\[0\]: unknown rule/],
    [{ allow: [{ rule: 'date', paths: ['a'], reason: '' }] }, /allow\[0\]: reason/],
    [{ allow: [{ rule: 'date', paths: [], reason: 'r' }] }, /allow\[0\]\.paths/],
    [{ allow: [{ rule: 'date', paths: ['a'], reason: 'r', why: 'x' }] }, /allow\[0\]: unknown key "why"/],
  ];
  for (const [cfg, re] of cases) {
    const dir = makeRepo({ 'a.js': '// fine\n' });
    writeConfig(dir, cfg);
    const r = runCli([dir]);
    assert.equal(r.status, 2);
    assert.match(r.err, re);
  }
});

test('README: the rules table lists exactly the rule ids the module checks', () => {
  const readme = fs.readFileSync(path.join(HERE, 'README.md'), 'utf8');
  const listed = [...readme.matchAll(/^\| `([a-z-]+)` \|/gm)].map((m) => m[1]);
  assert.deepEqual(listed, RULES);
});
