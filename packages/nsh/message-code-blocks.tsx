import type { JSX } from 'nsh';
import type { MarkdownExtension, TextViewCustomNode, TextViewStyles } from 'nsh/base';
import { NativeMessageMermaid } from './message-mermaid';
import { MessageUI } from './message-openui';
import { HtmlPreview } from './message-html-preview';

type BlockContext = { current?: () => boolean; styles?: TextViewStyles };
type BlockRenderer = {
  languages: string[];
  assistantOnly: boolean;
  render: (node: TextViewCustomNode, language: string, context: BlockContext) => JSX.Element;
};

// Keep the parser and the renderer in sync. Only the transcript can opt into
// assistant blocks; user examples, file previews and tool output stay literal.
const renderers: BlockRenderer[] = [
  {
    languages: ['mermaid'],
    assistantOnly: false,
    render: (node, _, context) => <NativeMessageMermaid source={node.text ?? ''} meta={node.attributes?.meta}
      current={context.current} styles={context.styles} />,
  },
  {
    languages: ['openui', 'openui-lang'],
    assistantOnly: true,
    render: (node, language, context) => <MessageUI language={language} source={node.text ?? ''} meta={node.attributes?.meta}
      styles={context.styles} />,
  },
  {
    languages: ['html-preview'],
    assistantOnly: true,
    render: (node, _, context) => <HtmlPreview source={node.text ?? ''} meta={node.attributes?.meta}
      current={context.current} styles={context.styles} />,
  },
];

const blocks = renderers.flatMap(renderer => renderer.languages.map(language => ({
  renderer, extension: { name: `yuri-${language}`, language },
})));
const byName = new Map(blocks.map(block => [block.extension.name, block]));
export const defaultBlocks: MarkdownExtension[] = blocks.filter(b => !b.renderer.assistantOnly).map(b => b.extension);
export const assistantBlocks: MarkdownExtension[] = blocks.map(b => b.extension);

export function renderMessageBlock(node: TextViewCustomNode, context: BlockContext & { assistantBlocks?: boolean }) {
  const block = byName.get(node.name);
  if (!block || (block.renderer.assistantOnly && !context.assistantBlocks)) return undefined;
  return block.renderer.render(node, block.extension.language, context);
}
