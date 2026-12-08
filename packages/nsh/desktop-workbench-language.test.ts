import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { getLanguageFromExtension } from '../ui/src/lib/toolHelpers';

const root = path.dirname(fileURLToPath(import.meta.url));
const workbenchPath = path.join(root, 'desktop-workbench.tsx');
const source = readFileSync(workbenchPath, 'utf8');
const syntax = ts.createSourceFile('desktop-workbench.tsx', source, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TSX);

function findFunctionText(name: string): string {
  let found: ts.FunctionDeclaration | undefined;
  const visit = (node: ts.Node) => {
    if (ts.isFunctionDeclaration(node) && node.name?.getText(syntax) === name) {
      found = node;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(syntax);
  if (!found) throw new Error(`Missing function ${name} in desktop-workbench.tsx`);
  return ts.transpileModule(found.getText(syntax), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
}

function findDesktopFileEditorLanguageExpr(): string {
  let fileTabFn: ts.FunctionDeclaration | undefined;
  let languageExpr: string | undefined;

  const findEditor = (node: ts.Node) => {
    if (languageExpr) return;
    if (ts.isJsxSelfClosingElement(node) && node.tagName.getText(syntax) === 'Editor') {
      const attr = node.attributes.properties.find(
        prop => ts.isJsxAttribute(prop) && prop.name.getText(syntax) === 'language',
      );
      if (attr && ts.isJsxAttribute(attr) && attr.initializer && ts.isJsxExpression(attr.initializer)) {
        languageExpr = attr.initializer.expression?.getText(syntax);
      }
      return;
    }
    ts.forEachChild(node, findEditor);
  };

  const findFn = (node: ts.Node) => {
    if (ts.isFunctionDeclaration(node) && node.name?.getText(syntax) === 'DesktopFileTabContent') {
      fileTabFn = node;
      return;
    }
    ts.forEachChild(node, findFn);
  };

  findFn(syntax);
  if (!fileTabFn) throw new Error('Missing DesktopFileTabContent in desktop-workbench.tsx');
  findEditor(fileTabFn);
  if (!languageExpr) throw new Error('Missing <Editor language={...} /> in DesktopFileTabContent');
  return languageExpr;
}

function createWorkbenchLanguageHarness() {
  const basenameJs = findFunctionText('basename');
  const guessLanguageJs = findFunctionText('guessLanguage');
  const editorLanguageExpr = findDesktopFileEditorLanguageExpr();

  return vm.runInNewContext(
    `(() => {
      ${basenameJs}
      ${guessLanguageJs}
      return {
        editorLanguage: (filePath) => {
          const props = { tab: { path: filePath } };
          return (${editorLanguageExpr});
        },
        quoteLanguage: (filePath) => guessLanguage(filePath),
      };
    })()`,
    { getLanguageFromExtension },
  ) as {
    editorLanguage: (filePath: string) => string | undefined;
    quoteLanguage: (filePath: string) => string | undefined;
  };
}

describe('desktop-workbench editor & quote language resolution', () => {
  const harness = createWorkbenchLanguageHarness();

  it('passes the file name to <Editor language> so nsh/base highlights .proto and other native syntaxes', () => {
    expect(harness.editorLanguage('/repo/src/rpc/protobuf/subagent.proto')).toBe('subagent.proto');
    expect(harness.editorLanguage('C:\\repo\\src\\subagent.proto')).toBe('subagent.proto');
    expect(harness.editorLanguage('/repo/Dockerfile')).toBe('Dockerfile');
    expect(harness.editorLanguage('')).toBeUndefined();
  });

  it('resolves quote fence languages via shared toolHelpers for .proto and special filenames', () => {
    expect(harness.quoteLanguage('/repo/src/lib/rpc/protobuf/subagent.proto')).toBe('protobuf');
    expect(harness.quoteLanguage('C:\\repo\\Dockerfile')).toBe('dockerfile');
    expect(harness.quoteLanguage('/repo/src/index.ts')).toBe('typescript');
    expect(harness.quoteLanguage('')).toBeUndefined();
  });
});
