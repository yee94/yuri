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

/** Blur effects that Android would draw: no platform condition around them and no solid surface spread after them. */
function unguardedBlurs(file: string, code: string) {
  const source = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true, file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const found: string[] = [];
  const guarded = (node: ts.Node) => {
    if (ts.isPropertyAssignment(node) && ts.isObjectLiteralExpression(node.parent)) {
      const later = node.parent.properties.slice(node.parent.properties.indexOf(node) + 1);
      if (later.some(property => ts.isSpreadAssignment(property) && /^android\w+Surface\(/.test(property.expression.getText(source)))) return true;
    }
    for (let child = node, parent = node.parent; parent; child = parent, parent = parent.parent) {
      if (ts.isConditionalExpression(parent) && child !== parent.condition && /android/i.test(parent.condition.getText(source))) return true;
    }
    return false;
  };
  const visit = (node: ts.Node) => {
    const style = ts.isPropertyAssignment(node) && ['backdropFilter', 'filter'].includes(node.name.getText(source))
      && /\b(?:blur|drop-shadow)\(/.test(node.initializer.getText(source));
    if (style) {
      // The condition may sit inside the value itself: `filter: platform.os !== 'android' && … ? … : undefined`.
      const value = node.initializer;
      const inline = ts.isConditionalExpression(value) && /android/i.test(value.condition.getText(source));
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
});
