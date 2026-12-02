import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { expect, test } from 'vitest';

const root = path.dirname(fileURLToPath(import.meta.url));
const MAX_BOUNDED_SLICE = 24;

// Explicit allowlist of unbounded `<Each of={...}>` sites in `transcript-*.tsx`.
// New unbounded `<Each>` in a transcript List row must use `NativeVirtualRows` or an explicit cap.
const allowedUnboundedEach: Record<string, string> = {
  'transcript-actions.tsx > Indicator > revert()?.files ?? []':
    'Renders in the composer accessory area outside transcript List rows.',
  'transcript-body.tsx > SessionUserAttachmentsBubble > props.texts':
    'Single user-message bubble; user messages are excluded from nested virtualization.',
  'transcript-body.tsx > SessionUserAttachmentsBubble > otherFiles()':
    'Single user-message bubble non-image attachments; user messages are excluded from nested virtualization.',
  'transcript-body.tsx > SessionUserAttachmentsBubble > images()':
    'Single user-message bubble wrapping image grid; user messages are excluded from nested virtualization.',
  'transcript-body.tsx > ContactBody > parts()':
    'Assistant contact message bubble parts; assistant contact messages are excluded from nested virtualization.',
  'transcript-tools.tsx > NativeToolRow > multi()':
    'Wrapping inline multi-file badges on a single tool header.',
  'transcript-tools.tsx > NativeToolRow > flatShellEntries()':
    'Wrapping flat-JSON key/value badges inside an expanded shell tool preview card.',
  'transcript-tools.tsx > NativeToolRow > details().files':
    'Expanded non-shell tool file list; NativeToolRow itself is outside the current virtualized boundary.',
  "transcript-tools.tsx > NativeToolRow > (question() as Extract<NativeQuestionBody, { kind: 'answers' }>).items":
    'Single question tool answers inside a maxHeight-capped Scroll when expanded.',
  "transcript-tools.tsx > NativeToolRow > (question() as Extract<NativeQuestionBody, { kind: 'questions' }>).items":
    'Single question tool prompts inside a maxHeight-capped Scroll when expanded.',
  'transcript-tools.tsx > NativeToolRow > item().options':
    'Wrapping option chips for one question inside a maxHeight-capped Scroll.',
  'transcript-tools.tsx > NativeToolRow > details().todos':
    'Single todowrite tool items inside a maxHeight-capped Scroll when expanded.',
  'transcript-tools.tsx > NativeToolRow > details().summary':
    'Child-task tool summary items inside a maxHeight-capped Scroll when expanded.',
};

function transcriptSources(directory = root): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    if (!entry.isFile()) return [];
    if (!/^transcript-.*\.tsx$/.test(entry.name)) return [];
    if (/(?:\.test|-fixture|-test-app|\.d)\.tsx$/.test(entry.name)) return [];
    return [entry.name];
  }).sort();
}

function unwrapExpression(node: ts.Expression): ts.Expression {
  let current = node;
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

function collectNumericConsts(source: ts.SourceFile): Map<string, number> {
  const values = new Map<string, number>();
  const visit = (node: ts.Node) => {
    if (ts.isVariableDeclarationList(node) && (node.flags & ts.NodeFlags.Const) !== 0) {
      for (const declaration of node.declarations) {
        if (!ts.isIdentifier(declaration.name) || !declaration.initializer) continue;
        const init = unwrapExpression(declaration.initializer);
        if (ts.isNumericLiteral(init)) values.set(declaration.name.text, Number(init.text));
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return values;
}

function numericConstant(node: ts.Expression, consts: ReadonlyMap<string, number>): number | undefined {
  const expr = unwrapExpression(node);
  if (ts.isNumericLiteral(expr)) return Number(expr.text);
  if (ts.isPrefixUnaryExpression(expr) && expr.operator === ts.SyntaxKind.MinusToken && ts.isNumericLiteral(expr.operand)) {
    return -Number(expr.operand.text);
  }
  if (ts.isIdentifier(expr)) return consts.get(expr.text);
  return undefined;
}

function isBoundedCollection(node: ts.Expression, consts: ReadonlyMap<string, number>): boolean {
  const expr = unwrapExpression(node);
  if (ts.isArrayLiteralExpression(expr)) {
    return expr.elements.every(element => !ts.isSpreadElement(element));
  }
  if (ts.isConditionalExpression(expr)) {
    return isBoundedCollection(expr.whenTrue, consts) && isBoundedCollection(expr.whenFalse, consts);
  }
  if (ts.isCallExpression(expr) && ts.isPropertyAccessExpression(expr.expression) && expr.expression.name.text === 'slice') {
    if (expr.arguments.length >= 2) {
      const start = numericConstant(expr.arguments[0]!, consts);
      const end = numericConstant(expr.arguments[1]!, consts);
      if (start !== undefined && end !== undefined && start >= 0 && end >= start && end - start <= MAX_BOUNDED_SLICE) return true;
    }
    if (expr.arguments.length === 1) {
      const start = numericConstant(expr.arguments[0]!, consts);
      if (start !== undefined && start < 0 && -start <= MAX_BOUNDED_SLICE) return true;
    }
  }
  return false;
}

function enclosingFunctionName(node: ts.Node, source: ts.SourceFile): string {
  for (let current = node.parent; current; current = current.parent) {
    if (ts.isFunctionDeclaration(current) && current.name) return current.name.text;
    if (ts.isMethodDeclaration(current) && current.name) return current.name.getText(source);
    if (ts.isArrowFunction(current) || ts.isFunctionExpression(current)) {
      if (ts.isVariableDeclaration(current.parent) && ts.isIdentifier(current.parent.name)) return current.parent.name.text;
      if (ts.isPropertyAssignment(current.parent)) return current.parent.name.getText(source);
    }
  }
  return '<top-level>';
}

function normalizeExpression(expr: ts.Expression, source: ts.SourceFile): string {
  return expr.getText(source).replace(/\s+/g, ' ').trim();
}

/** Direct `<Each of={...}>` sites whose data expression is not statically bounded. */
function unboundedEachSites(file: string, code: string): string[] {
  const source = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const consts = collectNumericConsts(source);
  const found: string[] = [];
  const visit = (node: ts.Node) => {
    if ((ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) && node.tagName.getText(source) === 'Each') {
      const ofAttribute = node.attributes.properties.find(
        (attr): attr is ts.JsxAttribute => ts.isJsxAttribute(attr) && attr.name.getText(source) === 'of',
      );
      if (ofAttribute?.initializer && ts.isJsxExpression(ofAttribute.initializer) && ofAttribute.initializer.expression) {
        const expr = ofAttribute.initializer.expression;
        if (!isBoundedCollection(expr, consts)) {
          found.push(`${file} > ${enclosingFunctionName(node, source)} > ${normalizeExpression(expr, source)}`);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

test('transcript row files have no new unbounded <Each> outside the explicit allowlist', () => {
  const found = transcriptSources().flatMap(file => unboundedEachSites(file, readFileSync(path.join(root, file), 'utf8')));
  const unexpected = found.filter(site => !(site in allowedUnboundedEach));
  const stale = Object.keys(allowedUnboundedEach).filter(site => !found.includes(site));
  expect(unexpected).toEqual([]);
  expect(stale).toEqual([]);
  for (const [site, reason] of Object.entries(allowedUnboundedEach)) {
    expect(reason.trim().length, `missing allowlist reason for ${site}`).toBeGreaterThan(0);
  }
});

test('the scan flags unbounded <Each> and accepts bounded slices, small literals, and NativeVirtualRows', () => {
  const scan = (code: string) => unboundedEachSites('transcript-sample.tsx', code);
  expect(scan('function A() { return <Each of={items()}>{x => <Text>{x()}</Text>}</Each>; }')).toEqual([
    'transcript-sample.tsx > A > items()',
  ]);
  expect(scan('function A() { return <Each of={expanded() ? items() : items().slice(0, 3)}>{x => <Text>{x()}</Text>}</Each>; }')).toEqual([
    'transcript-sample.tsx > A > expanded() ? items() : items().slice(0, 3)',
  ]);
  expect(scan('function A() { return <Each of={items().slice(0, 100)}>{x => <Text>{x()}</Text>}</Each>; }')).toEqual([
    'transcript-sample.tsx > A > items().slice(0, 100)',
  ]);
  expect(scan('function A() { return <Each of={items().slice(0, 2)}>{x => <Text>{x()}</Text>}</Each>; }')).toEqual([]);
  expect(scan('const previewLimit = 3; function A() { return <Each of={items().slice(0, previewLimit)}>{x => <Text>{x()}</Text>}</Each>; }')).toEqual([]);
  expect(scan('function A() { return <Each of={[0, 1, 2, 3, 4, 5, 6, 7]}>{x => <Text>{x()}</Text>}</Each>; }')).toEqual([]);
  expect(scan('function A() { return <Each of={active() ? [active()!] : []}>{x => <Text>{x()}</Text>}</Each>; }')).toEqual([]);
  expect(scan('function A() { return <NativeVirtualRows each={items()} rowKey={x => x.id} estimatedHeight={36}>{x => <Text>{x().id}</Text>}</NativeVirtualRows>; }')).toEqual([]);
});
