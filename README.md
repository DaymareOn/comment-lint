# comment-lint

comment-lint reads the comments and test names of a repository and reports the ones that break a small set of
rules a program can check. It has no dependencies and needs Node.js 20 or later.

## Rules

| Rule id | Reported when a comment or test name |
|---|---|
| `issue-ref` | cites an issue or pull request: `#12`, `issue 12`, `PR 34`, a GitHub `/issues/<n>` or `/pull/<n>` link |
| `date` | contains a calendar date such as `2026-05-01` or `2026-05` |
| `history` | tells the code's past: « used to », « previously », « was replaced », « fixed in », « the old code »… |
| `todo` | holds deferred work: `TODO`, `FIXME`, `XXX` in upper case, or `todo:` / `fixme:` in any case |
| `non-english` | is not written in English: two function words of one other language (French, Spanish, German, Italian, Portuguese, Dutch), two accented letters, or a word in a non-Latin script |
| `test-name` | is a test title or test function name that cites a ticket, a date or the code's past |
| `missing-doc` | is missing: a function with logic (a branch, a loop, or four lines or more) has no docstring |

Strings are never read as comments: each language has its own small lexer that skips string literals, template
literals and regular expressions.

`missing-doc` covers JavaScript, TypeScript, Go, Python, C# and C/C++. In C and C++ it checks function
definitions at file or namespace scope and member functions defined inside their class body; a member defined
outside its class (`Ret Class::method() {`) is skipped, because its doc lives on the declaration in the header.

## Run

```sh
node cli.mjs [--json] [--rules issue-ref,date] <repository-folder-or-file>
```

From another repository's CI, pinned to a commit:

```sh
npx --yes github:DaymareOn/comment-lint#<commit> .
```

It scans the files `git ls-files` lists. It skips folders of dependencies, build output and test fixtures; the
list is `SKIPPED_SEGMENTS` in `rules.mjs`. It prints one line per violation (`path:line: rule: excerpt`), then a
count per rule and the number of files scanned per language.

| Exit code | Meaning |
|---|---|
| 0 | no violation |
| 1 | violations found |
| 2 | usage error, unreadable repository or invalid `.comment-lint.json` |

## Configuration

An optional `.comment-lint.json` at the repository root excludes paths and allows a rule on paths where the
matched text is data, not a comment about the code's past:

```json
{
  "exclude": ["generated/**"],
  "allow": [
    { "rule": "date", "paths": ["internal/tariff/*_test.go"], "reason": "tariff validity dates are domain data" }
  ]
}
```

Each `allow` entry needs a rule id, at least one path glob and a non-empty reason. The summary prints how many
violations each entry suppressed, and lists the entries that suppressed nothing.

## Library

`rules.mjs` exports the checks for editor hooks and other tools:

- `lintText(text, filePath)` returns `[{ line, rule, excerpt }]`;
- `newViolations(oldText, newText, filePath)` returns only the violations an edit adds; moving an existing
  comment adds none. It compares what each text reports, so a violation the old text hid counts as added: an
  edit that removes a merge-conflict marker, or gives a function its first branch, makes the functions behind it
  checkable, and their missing docstrings are reported;
- `isScanned(filePath)` tells whether a file type is read at all;
- `loadConfig(repoRoot)` and `policyFor(config, relativePath)` apply `.comment-lint.json` the same way the
  command line does.

## Test

```sh
node --test comment-lint.test.mjs
```

## License

MIT, see `LICENSE`.
