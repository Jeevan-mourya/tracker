#!/usr/bin/env node
/**
 * Zero-Dependency TypeScript Compiler API Static Compliance Audit
 *
 * Parses TypeScript (.ts/.tsx) and CommonJS (.cjs via ts.ScriptKind.JS) source trees
 * deterministically offline to enforce:
 *   1. Zero @ts-ignore / @ts-expect-error directives across src/ and electron/
 *   2. Zero explicit `any` types across src/config/, src/math/, src/utils/, src/video/
 *   3. Zero unsafe `as unknown as` / `as any` assertions across src/config/, src/math/, src/utils/
 *   4. Zero missing explicit return types on exported functions in src/config/, src/math/, src/utils/
 *   5. Zero empty/silent catch blocks across src/config/, src/math/, src/utils/, electron/
 *   6. Zero banned unsafe constructs (eval, new Function, innerHTML, dangerouslySetInnerHTML,
 *      XMLHttpRequest, WebSocket, external http(s):// fetch) across src/ and electron/
 *   7. Zero Math.random() calls across all of src/ and electron/
 */

import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import ts from 'typescript';

const ROOT_DIR = process.cwd();

const CORE_STRICT_DIRS = [
  path.join(ROOT_DIR, 'src', 'config'),
  path.join(ROOT_DIR, 'src', 'math'),
  path.join(ROOT_DIR, 'src', 'utils'),
];

const VIDEO_DIR = path.join(ROOT_DIR, 'src', 'video');
const ELECTRON_DIR = path.join(ROOT_DIR, 'electron');
const ALL_SRC_DIR = path.join(ROOT_DIR, 'src');

function walkFiles(dirPath, extensions) {
  const results = [];
  if (!fs.existsSync(dirPath)) return results;
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name.startsWith('.')) {
      continue;
    }
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFiles(fullPath, extensions));
    } else if (extensions.some((ext) => entry.name.endsWith(ext))) {
      results.push(fullPath);
    }
  }
  return results.sort();
}

function getScriptKind(filePath) {
  if (filePath.endsWith('.tsx')) return ts.ScriptKind.TSX;
  if (filePath.endsWith('.ts')) return ts.ScriptKind.TS;
  if (filePath.endsWith('.cjs') || filePath.endsWith('.mjs') || filePath.endsWith('.js')) {
    return ts.ScriptKind.JS;
  }
  return ts.ScriptKind.Unknown;
}

function rel(filePath) {
  return path.relative(ROOT_DIR, filePath).replace(/\\/g, '/');
}

function getLineCol(sf, pos) {
  const lc = sf.getLineAndCharacterOfPosition(pos);
  return `${lc.line + 1}:${lc.character + 1}`;
}

function isInDir(filePath, targetDir) {
  const normalized = path.resolve(filePath);
  const base = path.resolve(targetDir) + path.sep;
  return normalized.startsWith(base);
}

function hasExportModifier(node) {
  const mods = ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined;
  return Boolean(mods && mods.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
}

function auditFile(filePath, violations) {
  const sourceText = fs.readFileSync(filePath, 'utf8');
  const scriptKind = getScriptKind(filePath);
  const sf = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, true, scriptKind);
  const relativePath = rel(filePath);

  const isCoreStrict = CORE_STRICT_DIRS.some((d) => isInDir(filePath, d));
  const isVideo = isInDir(filePath, VIDEO_DIR);
  const isElectron = isInDir(filePath, ELECTRON_DIR);
  const isTsFile = filePath.endsWith('.ts') || filePath.endsWith('.tsx');

  // 1. Check @ts-ignore / @ts-expect-error in full source text (comment directives)
  const directiveRegex = /@ts-(ignore|expect-error)\b/g;
  let dirMatch;
  while ((dirMatch = directiveRegex.exec(sourceText)) !== null) {
    violations.push({
      rule: 'no-ts-suppression',
      file: relativePath,
      loc: getLineCol(sf, dirMatch.index),
      detail: `Forbidden directive "${dirMatch[0]}"`,
    });
  }

  function visit(node) {
    // 2. Explicit `any` keyword in Core Strict + src/video/
    if (isTsFile && (isCoreStrict || isVideo) && node.kind === ts.SyntaxKind.AnyKeyword) {
      violations.push({
        rule: 'no-explicit-any',
        file: relativePath,
        loc: getLineCol(sf, node.getStart(sf)),
        detail: 'Explicit `any` type is prohibited in hardened core/video modules',
      });
    }

    // 3. Unsafe `as unknown as` double assertions in Core Strict
    if (isTsFile && isCoreStrict && ts.isAsExpression(node)) {
      if (
        ts.isAsExpression(node.expression) &&
        node.expression.type.kind === ts.SyntaxKind.UnknownKeyword
      ) {
        violations.push({
          rule: 'no-double-unknown-cast',
          file: relativePath,
          loc: getLineCol(sf, node.getStart(sf)),
          detail: 'Unsafe `as unknown as` type assertion is prohibited in hardened core modules',
        });
      }
    }

    // 4. Explicit return types on exported functions in Core Strict
    if (
      isTsFile &&
      isCoreStrict &&
      ts.isFunctionDeclaration(node) &&
      hasExportModifier(node) &&
      node.body &&
      !node.type
    ) {
      const fnName = node.name ? node.name.getText(sf) : '<anonymous>';
      violations.push({
        rule: 'explicit-module-boundary-return-type',
        file: relativePath,
        loc: getLineCol(sf, node.getStart(sf)),
        detail: `Exported function "${fnName}" is missing an explicit return type`,
      });
    }

    // 5. Empty / silent catch blocks in Core Strict + Electron
    if ((isCoreStrict || isElectron) && ts.isCatchClause(node)) {
      if (node.block.statements.length === 0) {
        violations.push({
          rule: 'no-empty-catch',
          file: relativePath,
          loc: getLineCol(sf, node.getStart(sf)),
          detail: 'Silent/empty catch block swallows errors without structured diagnostic handling',
        });
      }
    }

    // 6. Banned constructs across all src/ and electron/
    if (ts.isCallExpression(node)) {
      const expr = node.expression;
      // eval(...)
      if (ts.isIdentifier(expr) && expr.text === 'eval') {
        violations.push({
          rule: 'no-banned-construct',
          file: relativePath,
          loc: getLineCol(sf, node.getStart(sf)),
          detail: 'Forbidden dynamic eval() call',
        });
      }
      // Math.random()
      if (
        ts.isPropertyAccessExpression(expr) &&
        ts.isIdentifier(expr.expression) &&
        expr.expression.text === 'Math' &&
        expr.name.text === 'random'
      ) {
        violations.push({
          rule: 'no-math-random',
          file: relativePath,
          loc: getLineCol(sf, node.getStart(sf)),
          detail: 'Non-deterministic Math.random() call is prohibited across src/ and electron/',
        });
      }
      // External http(s):// fetch(...)
      if (ts.isIdentifier(expr) && expr.text === 'fetch' && node.arguments.length > 0) {
        const arg0 = node.arguments[0];
        if (
          (ts.isStringLiteral(arg0) || ts.isNoSubstitutionTemplateLiteral(arg0)) &&
          /^https?:\/\//i.test(arg0.text)
        ) {
          violations.push({
            rule: 'no-external-fetch',
            file: relativePath,
            loc: getLineCol(sf, node.getStart(sf)),
            detail: `External network fetch("${arg0.text}") violates air-gapped policy`,
          });
        }
      }
    }

    if (ts.isNewExpression(node) && ts.isIdentifier(node.expression)) {
      const ctorName = node.expression.text;
      if (ctorName === 'Function' || ctorName === 'XMLHttpRequest' || ctorName === 'WebSocket') {
        violations.push({
          rule: 'no-banned-construct',
          file: relativePath,
          loc: getLineCol(sf, node.getStart(sf)),
          detail: `Forbidden constructor "new ${ctorName}()"`,
        });
      }
    }

    if (
      ts.isPropertyAccessExpression(node) &&
      (node.name.text === 'innerHTML' || node.name.text === 'outerHTML')
    ) {
      violations.push({
        rule: 'no-banned-construct',
        file: relativePath,
        loc: getLineCol(sf, node.getStart(sf)),
        detail: `Forbidden raw HTML injection property ".${node.name.text}"`,
      });
    }

    if (ts.isJsxAttribute(node) && node.name.getText(sf) === 'dangerouslySetInnerHTML') {
      violations.push({
        rule: 'no-banned-construct',
        file: relativePath,
        loc: getLineCol(sf, node.getStart(sf)),
        detail: 'Forbidden JSX attribute "dangerouslySetInnerHTML"',
      });
    }

    ts.forEachChild(node, visit);
  }

  visit(sf);
}

const filesToAudit = [
  ...walkFiles(ALL_SRC_DIR, ['.ts', '.tsx']),
  ...walkFiles(ELECTRON_DIR, ['.cjs', '.mjs', '.js']),
];

const violations = [];
for (const filePath of filesToAudit) {
  auditFile(filePath, violations);
}

if (violations.length > 0) {
  console.error(`\n[STATIC COMPLIANCE AUDIT FAILED] ${violations.length} violation(s) found:\n`);
  for (const v of violations) {
    console.error(`  - [${v.rule}] ${v.file}:${v.loc} — ${v.detail}`);
  }
  console.error('');
  process.exit(1);
}

console.log(
  `[STATIC COMPLIANCE AUDIT PASSED] Audited ${filesToAudit.length} files (src/** + electron/*.cjs): 0 violations.`
);
