import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { expect, test } from 'vitest';

const root = path.dirname(fileURLToPath(import.meta.url));

function productionSources(directory = root): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    if (entry.name.startsWith('.') || ['node_modules', 'tests', 'scripts', 'assets', 'ios', 'android', 'desktop-host'].includes(entry.name)) return [];
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) return productionSources(file);
    return /\.tsx?$/.test(entry.name) && !/(?:\.test|-fixture|-test-app|\.d)\.tsx?$/.test(entry.name) ? [path.relative(root, file)] : [];
  });
}

const isFunction = (node: ts.Node): node is ts.ArrowFunction | ts.FunctionExpression => ts.isArrowFunction(node) || ts.isFunctionExpression(node);

/**
 * NSH runs `computed` and `effect` while creating them. Reads that happen on that first run must not reach a `const`
 * or `let` declared later in the same block: the initialization error unmounts the whole page.
 */
function earlyReads(file: string, code: string) {
  const source = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true, file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const found = new Set<string>();

  function inspect(block: ts.Block | ts.SourceFile) {
    const variables = new Map<string, ts.VariableDeclaration>();
    const functions = new Map<string, ts.Node>();
    for (const statement of block.statements) {
      if (ts.isFunctionDeclaration(statement) && statement.name && statement.body) functions.set(statement.name.text, statement);
      if (!ts.isVariableStatement(statement) || !(statement.declarationList.flags & ts.NodeFlags.BlockScoped)) continue;
      for (const declaration of statement.declarationList.declarations) {
        if (!ts.isIdentifier(declaration.name)) continue;
        variables.set(declaration.name.text, declaration);
        if (declaration.initializer && isFunction(declaration.initializer)) functions.set(declaration.name.text, declaration.initializer);
      }
    }

    /** Walks what one call of `body` runs at once, following functions of this block and skipping deferred callbacks. */
    function follow(body: ts.Node, at: number, label: string, visited: Set<ts.Node>) {
      if (visited.has(body)) return;
      visited.add(body);
      const visit = (node: ts.Node, shadowed: ReadonlySet<string>) => {
        if (node !== body && (ts.isFunctionLike(node))) {
          const call = node.parent;
          const immediate = isFunction(node) && (
            ts.isCallExpression(call) && ts.isIdentifier(call.expression) && ['untracked', 'batch'].includes(call.expression.text)
            || ts.isParenthesizedExpression(call) && ts.isCallExpression(call.parent) && call.parent.expression === call
            || ts.isCallExpression(call) && ts.isPropertyAccessExpression(call.expression)
              && /^(?:map|filter|find|findIndex|findLast|some|every|reduce|flatMap|forEach|sort|toSorted)$/.test(call.expression.name.text));
          if (!immediate) return;
        }
        const names = new Set(shadowed);
        if (ts.isFunctionLike(node)) for (const parameter of node.parameters) collect(parameter.name, names);
        if (ts.isBlock(node)) for (const statement of node.statements) {
          if (ts.isVariableStatement(statement)) for (const declaration of statement.declarationList.declarations) collect(declaration.name, names);
          if (ts.isFunctionDeclaration(statement) && statement.name) names.add(statement.name.text);
        }
        if (ts.isIdentifier(node) && !names.has(node.text) && isRead(node)) {
          const declaration = variables.get(node.text);
          if (declaration && declaration.end > at) found.add(`${file}: ${label} reads ${node.text} before it is declared`);
          const called = ts.isCallExpression(node.parent) && node.parent.expression === node;
          const target = called ? functions.get(node.text) : undefined;
          if (target && !(declaration && declaration.end > at)) follow(target, at, label, visited);
        }
        ts.forEachChild(node, child => visit(child, names));
      };
      visit(body, new Set());
    }

    const eager = (node: ts.Node, label: string) => {
      if (ts.isFunctionLike(node)) return;
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && ['computed', 'effect'].includes(node.expression.text)) {
        const callback = node.arguments[0];
        if (callback && isFunction(callback)) follow(callback, node.getStart(source), label, new Set());
        else if (callback && ts.isIdentifier(callback) && functions.has(callback.text)) follow(functions.get(callback.text)!, node.getStart(source), label, new Set());
      }
      ts.forEachChild(node, child => eager(child, label));
    };
    for (const statement of block.statements) {
      if (ts.isVariableStatement(statement)) for (const declaration of statement.declarationList.declarations) eager(declaration, declaration.name.getText(source));
      else eager(statement, 'effect');
    }
  }

  const blocks = (node: ts.Node) => {
    if (ts.isSourceFile(node) || ts.isBlock(node) && ts.isFunctionLike(node.parent)) inspect(node);
    ts.forEachChild(node, blocks);
  };
  blocks(source);
  return [...found];
}

function collect(name: ts.BindingName, names: Set<string>) {
  if (ts.isIdentifier(name)) { names.add(name.text); return; }
  for (const element of name.elements) if (ts.isBindingElement(element)) collect(element.name, names);
}

function isRead(node: ts.Identifier) {
  const parent = node.parent;
  if (ts.isPropertyAccessExpression(parent) || ts.isQualifiedName(parent)) return parent.getChildAt(0) === node;
  if (ts.isPropertyAssignment(parent)) return parent.initializer === node;
  if (ts.isBindingElement(parent) || ts.isVariableDeclaration(parent) || ts.isParameter(parent)) return parent.initializer === node;
  return !ts.isJsxAttribute(parent) && !ts.isTypeNode(parent) && !ts.isPropertySignature(parent) && !ts.isMethodDeclaration(parent) && !ts.isLabeledStatement(parent);
}

test('no computed or effect reads a later declaration on its first run', () => {
  expect(productionSources().flatMap(file => earlyReads(file, readFileSync(path.join(root, file), 'utf8')))).toEqual([]);
});

test('the scan follows immediate reads and ignores deferred or shadowed ones', () => {
  const scan = (body: string) => earlyReads('sample.ts', `function Chat() { ${body} }`).length;
  expect(scan(`const quotes = computed(() => mode() === 'normal'); const mode = signal('normal');`)).toBe(1);
  expect(scan(`const read = () => mode(); const quotes = computed(() => read()); const mode = signal('normal');`)).toBe(1);
  expect(scan(`effect(() => { untracked(() => mode()); }); const mode = signal('normal');`)).toBe(1);
  expect(scan(`const quotes = computed(read); function read() { return mode(); } const mode = signal('normal');`)).toBe(1);
  expect(scan(`const mode = signal('normal'); const quotes = computed(() => mode() === 'normal');`)).toBe(0);
  expect(scan(`effect(() => { const timer = setTimeout(() => mode(), 1); return () => mode(); }); const mode = signal('normal');`)).toBe(0);
  expect(scan(`const quotes = computed(() => rows().map(mode => mode.id)); const mode = signal('normal');`)).toBe(0);
  expect(scan(`const quotes = computed(() => ({ mode: 1 }).mode); const mode = signal('normal');`)).toBe(0);
});
