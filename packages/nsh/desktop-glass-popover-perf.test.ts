import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const nshDir = path.dirname(fileURLToPath(import.meta.url));
const POPUP_TAGS = new Set(['Popover', 'Select', 'HoverCard', 'Tooltip', 'Menu', 'DatePicker']);
const CLASS_ATTRS = new Set(['popupStartingClass', 'popupEndingClass', 'startingClass', 'endingClass']);
const STYLE_STATE_ATTRS = new Set(['popupStartingStyle', 'popupEndingStyle']);

function listProductionTsxFiles(): string[] {
  return readdirSync(nshDir)
    .filter(
      name =>
        name.endsWith('.tsx') &&
        !name.endsWith('.test.tsx') &&
        !name.endsWith('.fixture.tsx') &&
        !name.includes('-fixture.') &&
        !name.includes('-test-app.'),
    )
    .sort();
}

function getAttrMap(attrs: ts.JsxAttributes): Map<string, ts.JsxAttribute> {
  const map = new Map<string, ts.JsxAttribute>();
  for (const prop of attrs.properties) {
    if (ts.isJsxAttribute(prop) && ts.isIdentifier(prop.name)) {
      map.set(prop.name.text, prop);
    }
  }
  return map;
}

/**
 * Extract the expression branch active on desktop when a ternary guards `platform.desktop`.
 * Falls back to the full expression text when no platform split exists.
 */
function desktopBranchText(expr: ts.Expression, source: ts.SourceFile): string {
  if (ts.isParenthesizedExpression(expr)) return desktopBranchText(expr.expression, source);
  if (ts.isConditionalExpression(expr)) {
    const cond = expr.condition.getText(source);
    if (/\bplatform\.desktop\b|\bdesktop\b/.test(cond) && !/!\s*(?:platform\.)?desktop\b/.test(cond)) {
      return expr.whenTrue.getText(source);
    }
  }
  return expr.getText(source);
}

describe('desktop Liquid Glass popover/select performance guardrails', () => {
  it('shared desktop glass popover transition primitives animate opacity only (never transform/scale)', () => {
    const themeText = readFileSync(path.join(nshDir, 'desktop-theme.ts'), 'utf8');
    const source = ts.createSourceFile('desktop-theme.ts', themeText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const decls = new Map<string, string>();
    const visit = (node: ts.Node) => {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
        if (
          node.name.text === 'DESKTOP_GLASS_POPOVER_TRANSITION' ||
          node.name.text === 'DESKTOP_GLASS_POPOVER_FADE_STYLE' ||
          node.name.text === 'DESKTOP_GLASS_POPOVER_FADE_CLASS'
        ) {
          decls.set(node.name.text, node.initializer.getText(source));
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);

    const transition = decls.get('DESKTOP_GLASS_POPOVER_TRANSITION') ?? '';
    const fadeStyle = decls.get('DESKTOP_GLASS_POPOVER_FADE_STYLE') ?? '';
    const fadeClass = decls.get('DESKTOP_GLASS_POPOVER_FADE_CLASS') ?? '';
    expect(transition).toContain("transitionProperty: 'opacity'");
    expect(transition).not.toMatch(/\btransform\b/);
    expect(fadeStyle).toContain('opacity: 0');
    expect(fadeStyle).not.toMatch(/\btransform\b/);
    expect(fadeClass).toContain("'opacity-0'");
    expect(fadeClass).not.toMatch(/\b(?:scale|translate)-/);
  });

  it('no desktop glass Popover/Select/HoverCard/Tooltip animates transform or scale on NSGlassEffectView', () => {
    const violations: string[] = [];

    for (const file of listProductionTsxFiles()) {
      const fullPath = path.join(nshDir, file);
      const text = readFileSync(fullPath, 'utf8');
      if (!text.includes('desktopGlassPopoverStyle')) continue;

      const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
      const visit = (node: ts.Node) => {
        if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
          const tag = node.tagName.getText(source);
          if (POPUP_TAGS.has(tag)) {
            const attrs = getAttrMap(node.attributes);
            const styleAttr = attrs.get('popupStyle') ?? attrs.get('style');
            const styleText = styleAttr?.initializer ? styleAttr.initializer.getText(source) : '';
            const usesGlassPopover =
              styleText.includes('desktopGlassPopoverStyle') ||
              styleText.includes('desktopPopupStyle') ||
              styleText.includes('popoverPopupStyle');

            if (usesGlassPopover) {
              const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;

              // Check transitionProperty inside popupStyle/style (desktop branch)
              if (styleAttr?.initializer && ts.isJsxExpression(styleAttr.initializer) && styleAttr.initializer.expression) {
                const checkInlineTransitions = (inner: ts.Node) => {
                  if (ts.isPropertyAssignment(inner) && inner.name.getText(source) === 'transitionProperty') {
                    const parentText = inner.parent.getText(source);
                    // Ignore explicit non-desktop branches inside ternary expressions
                    const val = inner.initializer.getText(source);
                    if (/\btransform\b/.test(val) && !/platform\.desktop\s*\?[^:]+:\s*\{[^}]*transitionProperty/.test(styleText)) {
                      violations.push(
                        `${file}:${line} <${tag}> uses transform in transitionProperty (${val}); use DESKTOP_GLASS_POPOVER_TRANSITION`,
                      );
                    }
                    void parentText;
                  }
                  ts.forEachChild(inner, checkInlineTransitions);
                };
                checkInlineTransitions(styleAttr.initializer.expression);
              }

              // Check starting/ending classes for scale-* / translate-*
              for (const attrName of CLASS_ATTRS) {
                const attr = attrs.get(attrName);
                if (!attr?.initializer) continue;
                let branchText = '';
                if (ts.isStringLiteral(attr.initializer)) {
                  branchText = attr.initializer.text;
                } else if (ts.isJsxExpression(attr.initializer) && attr.initializer.expression) {
                  branchText = desktopBranchText(attr.initializer.expression, source);
                }
                if (/\b(?:scale|translate)-/.test(branchText)) {
                  violations.push(
                    `${file}:${line} <${tag} ${attrName}> uses scale/translate (${branchText}); use DESKTOP_GLASS_POPOVER_FADE_CLASS`,
                  );
                }
              }

              // Check starting/ending styles for transform
              for (const attrName of STYLE_STATE_ATTRS) {
                const attr = attrs.get(attrName);
                if (!attr?.initializer || !ts.isJsxExpression(attr.initializer) || !attr.initializer.expression) continue;
                const branchText = desktopBranchText(attr.initializer.expression, source);
                if (/\btransform\b/.test(branchText)) {
                  violations.push(
                    `${file}:${line} <${tag} ${attrName}> animates transform (${branchText}); use DESKTOP_GLASS_POPOVER_FADE_STYLE`,
                  );
                }
              }
            }
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(source);
    }

    expect(violations).toEqual([]);
  });

  it('NativeSelect virtualized List configures estimatedItemSize to avoid opening over-binding', () => {
    const text = readFileSync(path.join(nshDir, 'native-select.tsx'), 'utf8');
    const source = ts.createSourceFile('native-select.tsx', text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    let foundList = false;
    let hasEstimatedItemSize = false;
    const visit = (node: ts.Node) => {
      if ((ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) && node.tagName.getText(source) === 'List') {
        foundList = true;
        if (getAttrMap(node.attributes).has('estimatedItemSize')) hasEstimatedItemSize = true;
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    expect(foundList).toBe(true);
    expect(hasEstimatedItemSize).toBe(true);
  });
});
