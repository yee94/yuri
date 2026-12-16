import { parseExpression, split, tokenize, type ASTNode } from '@openuidev/lang-core';
import { displayParams } from './openui-catalog';

// Only data crosses this boundary. Do not mount the OpenUI action/query runtime
// for a transcript: rendering history must not have side effects.
export type Call = { name: string; args: Value[] };
export type Value = string | number | boolean | null | Value[] | Map<string, Value> | Call;

export function requireValid(ok: unknown): asserts ok {
  if (!ok) throw new Error('Invalid OpenUI');
}

// The official parser accepts partial programs while streaming. We only render
// complete messages. Derive punctuation from the lexer, not private enum IDs.
const kind = (sample: string) => tokenize(sample)[0].t;
const newline = kind('\n'), eof = kind(''), identifier = kind('item');
const pairs = new Map([['(', ')'], ['[', ']'], ['{', '}']].map(([l, r]) => [kind(l), kind(r)] as const));
const closers = new Set(pairs.values());
const dataTokens = new Set(tokenize('Component(item, ["str", 0, true, false, null], {key: 1})').map(t => t.t));
const component = kind('Component');

function statements(source: string) {
  requireValid(source.length <= 16384);
  const tokens = tokenize(source);
  requireValid(tokens.length <= 2049);
  const statements = split(tokens);
  const definitions = new Map<string, ASTNode>();
  let consumed = 0;
  for (const { id, idTokenType, tokens: expr } of statements) {
    requireValid(idTokenType === identifier && !definitions.has(id));
    consumed += 2 + expr.length;
    const stack: (typeof newline)[] = [];
    // A statement is one literal, reference, array, object or component call.
    if (!pairs.has(expr[0].t) && expr[0].t !== component) requireValid(expr.length === 1);
    for (const [i, token] of expr.entries()) {
      requireValid(dataTokens.has(token.t));
      const close = pairs.get(token.t);
      if (close !== undefined) {
        requireValid(stack.length < 32);
        stack.push(close);
      } else if (closers.has(token.t)) {
        requireValid(stack.pop() === token.t);
        if (!stack.length) requireValid(i === expr.length - 1);
      }
    }
    requireValid(!stack.length);
    definitions.set(id, parseExpression(expr));
  }
  requireValid(tokens.filter(t => t.t !== newline && t.t !== eof).length === consumed);
  return definitions;
}

export function readDisplayRoot(source: string): Value {
  const definitions = statements(source);
  const resolving = new Set<string>();
  let remaining = 4096;
  function read(node: ASTNode | undefined, depth: number): Value {
    requireValid(node && depth <= 48 && --remaining >= 0);
    const child = (n: ASTNode) => read(n, depth + 1);
    switch (node.k) {
      case 'Null': return null;
      case 'Bool':
      case 'Str': return node.v;
      case 'Num':
        requireValid(Number.isFinite(node.v));
        return node.v;
      case 'Arr': return node.els.map(child);
      case 'Obj': {
        const fields = new Map<string, Value>();
        for (const [key, value] of node.entries) {
          requireValid(!fields.has(key));
          fields.set(key, child(value));
        }
        return fields;
      }
      case 'Ref': {
        requireValid(!resolving.has(node.n));
        resolving.add(node.n);
        const value = read(definitions.get(node.n), depth + 1);
        resolving.delete(node.n);
        return value;
      }
      case 'Comp': {
        requireValid(!node.fn);
        const name = node.name === 'Chart' ? 'BarChart' : node.name === 'TextContent' ? 'Text' : node.name;
        const args = node.args.map(child);
        if (name === 'Progress' && args.length === 1) args.unshift('');
        const spec = displayParams.get(name);
        if (spec) {
          requireValid(args.length <= spec.params.length && !spec.params[args.length]?.required);
        }
        return { name, args };
      }
      default: throw new Error('Unsupported OpenUI expression');
    }
  }
  return read(definitions.get('root'), 0);
}
