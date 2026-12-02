#!/usr/bin/env node
// comment-lint command line: scans the files of a git repository (or one file) and prints every breach of the
// code-comment rules, then a summary.
//
// Usage: node cli.mjs [--json] [--rules r1,r2] <repo-dir-or-file>
// Exit codes: 0 no violation, 1 violations found, 2 usage error or unreadable repository.

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { RULES, lintText, languageOf, loadConfig, policyFor } from './rules.mjs';

const MAX_BYTES = 2 * 1024 * 1024;
const UNSUPPORTED_DOC = new Set(['cpp']);
const NO_DOC_FINDER = new Set(['java', 'rust', 'kotlin', 'swift', 'css', 'scss', 'ps1', 'sh', 'yaml', 'toml', 'ruby', 'r', 'perl', 'cmake', 'make', 'docker', 'markup', 'batch']);

/** Prints a usage error and exits with code 2. */
function usage(message) {
  process.stderr.write(`comment-lint: ${message}\nusage: node cli.mjs [--json] [--rules r1,r2] <repo-dir>\n`);
  process.exit(2);
}

/** Reads the command-line arguments into {json, rules, target}, exiting with code 2 on a malformed call. */
function parseArgs(argv) {
  const opts = { json: false, rules: null, target: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') opts.json = true;
    else if (a === '--rules') {
      const v = argv[++i];
      if (!v) usage('--rules needs a comma-separated list');
      opts.rules = v.split(',').map((s) => s.trim()).filter(Boolean);
      for (const r of opts.rules) if (!RULES.includes(r)) usage(`unknown rule: ${r}`);
    } else if (a.startsWith('--')) usage(`unknown option: ${a}`);
    else if (opts.target === null) opts.target = a;
    else usage('only one directory may be given');
  }
  if (opts.target === null) usage('a repository directory is required');
  return opts;
}

/** Lists the repository files, tracked and untracked but not ignored, as paths relative to `root`. */
function listFiles(root) {
  const r = spawnSync('git', ['-C', root, 'ls-files', '-z', '--cached', '--others', '--exclude-standard'], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (r.error || r.status !== 0) {
    process.stderr.write(`comment-lint: cannot list files of ${root}: ${r.error ? r.error.message : r.stderr.trim()}\n`);
    process.exit(2);
  }
  return [...new Set(r.stdout.split('\0').filter(Boolean))];
}

/** Scans the target and returns the violations and the counters of the summary. */
function scan(opts) {
  const abs = path.resolve(opts.target);
  if (!fs.existsSync(abs)) usage(`no such path: ${opts.target}`);
  const isFile = fs.statSync(abs).isFile();
  const root = isFile ? path.dirname(abs) : abs;
  const rels = isFile ? [path.basename(abs)] : listFiles(root);
  let config = { exclude: [], allow: [] };
  if (!isFile) {
    try {
      config = loadConfig(root);
    } catch (e) {
      process.stderr.write(`comment-lint: ${e.message}\n`);
      process.exit(2);
    }
  }
  const suppressed = new Map(config.allow.map((a) => [a, 0]));
  const violations = [];
  const languages = new Map();
  const unsupported = { cpp: 0, other: 0 };
  let skipped = 0;
  let errors = 0;
  for (const rel of rels) {
    const policy = policyFor(config, rel);
    if (!policy.checked) continue;
    const file = path.join(root, rel);
    let text;
    try {
      if (fs.statSync(file).size > MAX_BYTES) {
        skipped++;
        continue;
      }
      text = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    const lang = languageOf(rel);
    languages.set(lang, (languages.get(lang) || 0) + 1);
    if (UNSUPPORTED_DOC.has(lang)) unsupported.cpp++;
    else if (NO_DOC_FINDER.has(lang)) unsupported.other++;
    try {
      for (const v of lintText(text, rel)) {
        if (policy.allowed.has(v.rule)) {
          const entry = policy.entries.find((a) => a.rule === v.rule);
          suppressed.set(entry, suppressed.get(entry) + 1);
        } else violations.push({ path: rel.replace(/\\/g, '/'), ...v });
      }
    } catch (e) {
      errors++;
      process.stderr.write(`comment-lint: error in ${rel}: ${e.message}\n`);
    }
  }
  const wanted = opts.rules || RULES;
  const allow = config.allow.map((a) => ({ rule: a.rule, paths: a.paths, reason: a.reason, suppressed: suppressed.get(a) }));
  return { violations: violations.filter((v) => wanted.includes(v.rule)), wanted, languages, unsupported, skipped, errors, allow };
}

/** Entry point: scans, prints the report in text or JSON form and sets the exit code. */
function main() {
  const opts = parseArgs(process.argv.slice(2));
  const res = scan(opts);
  const counts = Object.fromEntries(res.wanted.map((r) => [r, res.violations.filter((v) => v.rule === r).length]));
  const files = new Set(res.violations.map((v) => v.path)).size;
  const langs = Object.fromEntries([...res.languages].sort());
  if (opts.json) {
    const summary = { counts, total: res.violations.length, filesWithViolations: files, filesScanned: langs, unsupportedMissingDocCpp: res.unsupported.cpp, skippedLarge: res.skipped, errors: res.errors, allow: res.allow };
    process.stdout.write(JSON.stringify({ violations: res.violations, summary }, null, 2) + '\n');
  } else {
    const lines = res.violations.map((v) => `${v.path}:${v.line}: ${v.rule}: ${v.excerpt}`);
    lines.push('--');
    for (const r of res.wanted) lines.push(`${r}: ${counts[r]}`);
    lines.push(`total: ${res.violations.length} violations in ${files} files`);
    lines.push(`files scanned: ${[...res.languages].sort().map(([k, v]) => `${k}=${v}`).join(' ') || 'none'}`);
    lines.push(`unsupported: missing-doc for C/C++ (${res.unsupported.cpp} files)`);
    lines.push(`no function finder for missing-doc: ${res.unsupported.other} files of other languages`);
    for (const a of res.allow) {
      lines.push(a.suppressed > 0 ? `allow: ${a.rule} ${a.paths.join(',')} suppressed ${a.suppressed} (${a.reason})` : `allow unused: ${a.rule} ${a.paths.join(',')}`);
    }
    if (res.skipped) lines.push(`skipped (over 2 MB): ${res.skipped}`);
    process.stdout.write(lines.join('\n') + '\n');
  }
  process.exitCode = res.errors > 0 && res.violations.length === 0 ? 2 : res.violations.length > 0 ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
