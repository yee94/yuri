import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { expect, test } from 'vitest';

const root = path.dirname(fileURLToPath(import.meta.url));

function productionTsxSources(directory = root): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    if (entry.name.startsWith('.') || ['node_modules', 'tests', 'scripts', 'assets', 'ios', 'android'].includes(entry.name)) return [];
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) return productionTsxSources(file);
    return /\.tsx$/.test(entry.name) && !/(?:\.test|-fixture|-test-app|\.d)\.tsx$/.test(entry.name) ? [path.relative(root, file)] : [];
  });
}

function unwrapExpression(expr: ts.Expression): ts.Expression {
  let current = expr;
  while (
    ts.isParenthesizedExpression(current)
    || ts.isAsExpression(current)
    || ts.isSatisfiesExpression(current)
    || ts.isNonNullExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

function isSingleElementResetArray(expr: ts.Expression): boolean {
  const value = unwrapExpression(expr);
  if (ts.isArrayLiteralExpression(value)) {
    return value.elements.length === 1 && !ts.isSpreadElement(value.elements[0]);
  }
  if (ts.isConditionalExpression(value)) {
    const whenTrue = unwrapExpression(value.whenTrue);
    const whenFalse = unwrapExpression(value.whenFalse);
    if (ts.isArrayLiteralExpression(whenTrue) && ts.isArrayLiteralExpression(whenFalse)) {
      const trueSingle = whenTrue.elements.length === 1 && !ts.isSpreadElement(whenTrue.elements[0]);
      const falseSingle = whenFalse.elements.length === 1 && !ts.isSpreadElement(whenFalse.elements[0]);
      return (trueSingle && whenFalse.elements.length === 0) || (falseSingle && whenTrue.elements.length === 0);
    }
  }
  return false;
}

function lineOf(source: ts.SourceFile, node: ts.Node): number {
  return source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
}

function findAttribute(attributes: ts.JsxAttributes, name: string, source: ts.SourceFile): ts.JsxAttribute | undefined {
  for (const property of attributes.properties) {
    if (ts.isJsxAttribute(property) && property.name.getText(source) === name) return property;
  }
  return undefined;
}

function hasDefinedProp(attributes: ts.JsxAttributes, name: string, source: ts.SourceFile): boolean {
  const attribute = findAttribute(attributes, name, source);
  if (!attribute) return false;
  if (!attribute.initializer) return true;
  if (!ts.isJsxExpression(attribute.initializer)) return true;
  const expr = attribute.initializer.expression ? unwrapExpression(attribute.initializer.expression) : undefined;
  if (!expr) return false;
  if (ts.isIdentifier(expr) && expr.text === 'undefined') return false;
  if (expr.kind === ts.SyntaxKind.UndefinedKeyword || ts.isVoidExpression(expr)) return false;
  return true;
}

/**
 * Guard 1: a single-element `<Each of={[key]}>` inside a `<List>` cell render callback
 * destroys cell recycling by tearing down and remounting the entire cell on every bind.
 */
function singleElementEachInListCells(file: string, code: string): string[] {
  const source = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const found: string[] = [];

  const scanCell = (node: ts.Node) => {
    // Nested <List> elements are inspected by the outer pass on their own render callback.
    if (ts.isJsxElement(node) && node.openingElement.tagName.getText(source) === 'List') return;
    if (ts.isFunctionDeclaration(node)) return;
    if ((ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) && node.tagName.getText(source) === 'Each') {
      const ofAttr = findAttribute(node.attributes, 'of', source);
      if (ofAttr?.initializer && ts.isJsxExpression(ofAttr.initializer) && ofAttr.initializer.expression
        && isSingleElementResetArray(ofAttr.initializer.expression)) {
        found.push(`L${lineOf(source, node)}: ${node.getText(source)}`);
      }
    }
    ts.forEachChild(node, scanCell);
  };

  const visit = (node: ts.Node) => {
    if (ts.isJsxElement(node) && node.openingElement.tagName.getText(source) === 'List') {
      for (const child of node.children) {
        if (!ts.isJsxExpression(child) || !child.expression) continue;
        const callback = unwrapExpression(child.expression);
        if (ts.isArrowFunction(callback) || ts.isFunctionExpression(callback)) {
          scanCell(callback.body);
        }
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(source);
  return found;
}

/**
 * Guard 2: every `<List onScroll={...}>` must declare an explicit `scrollEventThrottle`
 * so high-frequency Android scroll/fling events never flood the JS bridge every frame.
 */
function unthrottledListOnScroll(file: string, code: string): string[] {
  const source = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const found: string[] = [];

  const visit = (node: ts.Node) => {
    if ((ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) && node.tagName.getText(source) === 'List') {
      if (hasDefinedProp(node.attributes, 'onScroll', source) && !hasDefinedProp(node.attributes, 'scrollEventThrottle', source)) {
        found.push(`L${lineOf(source, node)}: ${node.getText(source)}`);
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(source);
  return found;
}

test('no production List cell uses a single-element Each that breaks cell recycling', () => {
  const found = Object.fromEntries(productionTsxSources().flatMap(file => {
    const violations = singleElementEachInListCells(file, readFileSync(path.join(root, file), 'utf8'));
    return violations.length ? [[file, violations]] : [];
  }));
  expect(found).toEqual({});
});

test('every production List with onScroll explicitly declares scrollEventThrottle', () => {
  const found = Object.fromEntries(productionTsxSources().flatMap(file => {
    const violations = unthrottledListOnScroll(file, readFileSync(path.join(root, file), 'utf8'));
    return violations.length ? [[file, violations]] : [];
  }));
  expect(found).toEqual({});
});

test('the List guard reports recycling-breaking Each and accepts valid Each usages', () => {
  const scan = (code: string) => singleElementEachInListCells('sample.tsx', code).length;
  // Direct single-element Each inside List cell
  expect(scan(`const a = <List each={rows()}>{row => <Each of={[row().key]}>{() => <View />}</Each>}</List>`)).toBe(1);
  // Single-element Each nested inside If render callback within List cell
  expect(scan(`const a = <List each={rows()}>{row => <If when={row()}>{r => <Each of={[r().id]}>{() => <View />}</Each>}</If>}</List>`)).toBe(1);
  // Conditional single-element remount Each inside List cell
  expect(scan(`const a = <List each={rows()}>{row => <Each of={row().id ? [row().id] : []}>{() => <View />}</Each>}</List>`)).toBe(1);
  // Normal dynamic list or multi-element Each inside List cell is allowed
  expect(scan(`const a = <List each={rows()}>{row => <View><Each of={row().tags}>{tag => <Text>{tag()}</Text>}</Each><Each of={['a', 'b']}>{x => <Text>{x()}</Text>}</Each></View>}</List>`)).toBe(0);
  // Single-element Each outside List (e.g., resetting a List on query change) is allowed
  expect(scan(`const a = <Each of={[query()]}>{() => <List each={rows()}>{row => <View />}</List>}</Each>`)).toBe(0);
});

test('the List guard reports unthrottled onScroll and accepts explicit scrollEventThrottle', () => {
  const scan = (code: string) => unthrottledListOnScroll('sample.tsx', code).length;
  expect(scan(`const a = <List each={rows()} onScroll={handleScroll}>{row => <View />}</List>`)).toBe(1);
  expect(scan(`const a = <List each={rows()} onScroll={handleScroll} scrollEventThrottle={undefined}>{row => <View />}</List>`)).toBe(1);
  expect(scan(`const a = <List each={rows()} onScroll={handleScroll} scrollEventThrottle={16}>{row => <View />}</List>`)).toBe(0);
  expect(scan(`const a = <List each={rows()} onScroll={handleScroll} scrollEventThrottle={platform.os === 'android' ? 32 : undefined}>{row => <View />}</List>`)).toBe(0);
  expect(scan(`const a = <List each={rows()}>{row => <View />}</List>`)).toBe(0);
  expect(scan(`const a = <List each={rows()} onScroll={undefined}>{row => <View />}</List>`)).toBe(0);
});
