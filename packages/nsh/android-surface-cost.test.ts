import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { expect, test } from 'vitest';

const root = path.dirname(fileURLToPath(import.meta.url));
// Shared iOS materials. Every Android caller replaces them with a solid surface from glass-surface.ts.
const iosMaterials: Record<string, number> = { 'composer-surface.ts': 2, 'projects-presentation.ts': 2 };

function productionSources(directory = root): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    if (entry.name.startsWith('.') || ['node_modules', 'tests', 'scripts', 'assets', 'ios', 'android'].includes(entry.name)) return [];
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) return productionSources(file);
    return /\.tsx?$/.test(entry.name) && !/(?:\.test|-fixture|-test-app|\.d)\.tsx?$/.test(entry.name) ? [path.relative(root, file)] : [];
  });
}

/** Evaluates whether `expr` is statically guaranteed true/false when running on Android. */
function androidTruthiness(expr: ts.Expression, source: ts.SourceFile): boolean | undefined {
  while (ts.isParenthesizedExpression(expr)) expr = expr.expression;
  if (ts.isPrefixUnaryExpression(expr) && expr.operator === ts.SyntaxKind.ExclamationToken) {
    const inner = androidTruthiness(expr.operand, source);
    return inner === undefined ? undefined : !inner;
  }
  if (ts.isBinaryExpression(expr)) {
    const op = expr.operatorToken.kind;
    if (op === ts.SyntaxKind.AmpersandAmpersandToken) {
      const left = androidTruthiness(expr.left, source);
      const right = androidTruthiness(expr.right, source);
      if (left === false || right === false) return false;
      if (left === true && right === true) return true;
      return undefined;
    }
    if (op === ts.SyntaxKind.BarBarToken) {
      const left = androidTruthiness(expr.left, source);
      const right = androidTruthiness(expr.right, source);
      if (left === true || right === true) return true;
      if (left === false && right === false) return false;
      return undefined;
    }
    const text = expr.getText(source).replace(/\s+/g, '');
    if (/^(?:platform\.os|os)(?:===|==)['"]android['"]$|^['"]android['"](?:===|==)(?:platform\.os|os)$/i.test(text)) return true;
    if (/^(?:platform\.os|os)(?:!==|!=)['"]android['"]$|^['"]android['"](?:!==|!=)(?:platform\.os|os)$/i.test(text)) return false;
    return undefined;
  }
  if (ts.isIdentifier(expr) && /^(?:is)?android$/i.test(expr.text)) return true;
  return undefined;
}

/** Returns true when `branch` of `conditional` is unreachable on Android. */
function excludesAndroid(conditional: ts.ConditionalExpression, branch: ts.Node, source: ts.SourceFile): boolean {
  const onAndroid = androidTruthiness(conditional.condition, source);
  if (onAndroid === false) return branch === conditional.whenTrue;
  if (onAndroid === true) return branch === conditional.whenFalse;
  return false;
}

/** Blur effects that Android would draw: no platform condition around them and no solid surface spread after them. */
function unguardedBlurs(file: string, code: string) {
  const source = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true, file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const found: string[] = [];
  const hasBlur = (node: ts.Node) => /\b(?:blur|drop-shadow)\(/.test(node.getText(source));
  const guarded = (node: ts.Node) => {
    if (ts.isPropertyAssignment(node) && ts.isObjectLiteralExpression(node.parent)) {
      const later = node.parent.properties.slice(node.parent.properties.indexOf(node) + 1);
      if (later.some(property => ts.isSpreadAssignment(property) && /^android\w+Surface\(/.test(property.expression.getText(source)))) return true;
    }
    for (let child = node, parent = node.parent; parent; child = parent, parent = parent.parent) {
      if (ts.isConditionalExpression(parent) && child !== parent.condition && excludesAndroid(parent, child, source)) return true;
    }
    return false;
  };
  const visit = (node: ts.Node) => {
    const style = ts.isPropertyAssignment(node) && ['backdropFilter', 'filter'].includes(node.name.getText(source))
      && hasBlur(node.initializer);
    if (style) {
      // The condition may sit inside the value itself: `filter: platform.os !== 'android' && … ? … : undefined`.
      const value = node.initializer;
      const inline = ts.isConditionalExpression(value)
        && (!hasBlur(value.whenTrue) || excludesAndroid(value, value.whenTrue, source))
        && (!hasBlur(value.whenFalse) || excludesAndroid(value, value.whenFalse, source));
      if (!inline && !guarded(node)) found.push(node.getText(source));
    }
    if ((ts.isStringLiteralLike(node) || ts.isTemplateHead(node)) && /(?:^|\s)(?:backdrop-blur|blur|drop-shadow)(?:-|\s|$)/.test(node.text)
      && ts.findAncestor(node, ts.isJsxAttribute)?.name.getText(source).toLowerCase().endsWith('class')) found.push(node.text);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

test('no Android surface draws a backdrop blur or a blurred filter shadow', () => {
  const found = Object.fromEntries(productionSources().flatMap(file => {
    const blurs = unguardedBlurs(file, readFileSync(path.join(root, file), 'utf8'));
    return blurs.length && blurs.length !== iosMaterials[file] ? [[file, blurs]] : [];
  }));
  expect(found).toEqual({});
});

test('the scan reports blurs without an Android branch and accepts guarded ones', () => {
  const scan = (code: string) => unguardedBlurs('sample.tsx', code).length;
  expect(scan(`const a = <View style={{ backdropFilter: 'blur(20px)' }} />`)).toBe(1);
  expect(scan('const a = { filter: dark ? `drop-shadow(0 1px 1px ${c})` : undefined }')).toBe(1);
  expect(scan(`const a = <View class="backdrop-blur-md" />`)).toBe(1);
  expect(scan(`const a = { ...androidFloatingSurface(), backdropFilter: 'blur(20px)' }`)).toBe(1);
  expect(scan(`const a = { backdropFilter: 'blur(20px)', ...androidFloatingSurface() }`)).toBe(0);
  expect(scan(`const a = android ? solid() : { backdropFilter: 'blur(20px)' }`)).toBe(0);
  expect(scan(`const a = { filter: platform.os !== 'android' && dark ? 'drop-shadow(0 1px 1px #000)' : undefined }`)).toBe(0);
  expect(scan(`const a = { filter: platform.os === 'android' ? 'blur(20px)' : undefined }`)).toBe(1);
  expect(scan(`const a = android ? { backdropFilter: 'blur(20px)' } : solid()`)).toBe(1);
  expect(scan(`const a = { filter: platform.os !== 'android' ? undefined : 'drop-shadow(0 1px 1px #000)' }`)).toBe(1);
  expect(scan(`const a = { filter: platform.os !== 'android' || enabled ? 'blur(20px)' : undefined }`)).toBe(1);
  expect(scan(`const a = { filter: platform.os === 'android' && enabled ? undefined : 'blur(20px)' }`)).toBe(1);
  expect(scan(`const a = { filter: !android && dark ? 'drop-shadow(0 1px 1px #000)' : undefined }`)).toBe(0);
});
