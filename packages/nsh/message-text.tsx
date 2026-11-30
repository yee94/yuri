import { colorScheme, computed, Text, View } from 'nsh';
import { TextView, type MarkdownExtension, type TextViewProps } from 'nsh/base';
import { buildMessageReferenceParts } from '../ui/src/lib/messages/references/detect';
import type { MessageReferenceDecoration, MessageReferenceDetectContext } from '../ui/src/lib/messages/references/types';
import { Icon } from './Icon';
import { NativeFileTypeIcon } from './file-type-icon';
import { nativeAppearance, nativeChatTextStyle } from './appearance';
import { referenceChipColors } from './composer-inline-chips';
import { decorateNativeMessageDocument, nativeReferenceLabel, nativeReferenceNode } from './message-references';
import { NativeMessageMermaid } from './message-mermaid';

const mermaidExtension: MarkdownExtension = { name: 'yuri-mermaid', language: 'mermaid' };
const mermaidExtensions = [mermaidExtension];

export function NativeMessageReference(props: { decoration: MessageReferenceDecoration; onOpenSkill?: (name: string) => void; onOpenFile?: (path: string) => void }) {
  const imageReference = () => props.decoration.kind === 'image';
  const color = () => {
    const scheme = colorScheme();
    const colors = referenceChipColors(nativeAppearance.current()?.webTheme?.[scheme], scheme === 'dark');
    return props.decoration.kind === 'skill' ? colors.skill : colors.primary;
  };
  return <View testID={`message-reference-${props.decoration.kind}`} class="flex-row items-center" style={{ gap: imageReference() ? 0 : 3, maxWidth: '100%', verticalAlign: 'middle' }}
    role={props.decoration.skillName && props.onOpenSkill || props.decoration.kind === 'file' && props.decoration.path && props.onOpenFile ? 'button' : undefined}
    accessibilityLabel={props.decoration.label} onPress={() => {
      if (props.decoration.skillName) props.onOpenSkill?.(props.decoration.skillName);
      if (props.decoration.kind === 'file' && props.decoration.path) props.onOpenFile?.(props.decoration.path);
    }}>
    <If when={props.decoration.kind === 'file' || props.decoration.kind === 'attachment'} else={<If when={!!props.decoration.icon}><Icon name={props.decoration.icon!} size={(nativeChatTextStyle('user').fontSize ?? 14) * (imageReference() ? 1 : .875)} color={color()} /></If>}><NativeFileTypeIcon path={props.decoration.path || props.decoration.label} isDirectory={props.decoration.path?.endsWith('/')} size={(nativeChatTextStyle('user').fontSize ?? 14) * .875} /></If><Text style={{ ...nativeChatTextStyle('user'), color: color(), flexShrink: 1 }}>{nativeReferenceLabel(props.decoration)}</Text>
  </View>;
}

/** Keeps the cheap native Markdown path when there are no reference decorations. */
export function NativeMessageText(props: TextViewProps & { referenceContext?: MessageReferenceDetectContext; onOpenSkill?: (name: string) => void; onOpenReferenceFile?: (path: string) => void; current?: () => boolean }) {
  const options = () => ({ math: true, ...props.options });
  const extensions = computed(() => props.extensions ? [...props.extensions, mermaidExtension] : mermaidExtensions);
  const document = computed(() => {
    const source = props.markdown ?? '';
    if (!props.referenceContext || !buildMessageReferenceParts(source, props.referenceContext)) return undefined;
    return decorateNativeMessageDocument(TextView.parse(source, options(), extensions()), props.referenceContext);
  });
  return <TextView {...props} options={options()} class={props.class} style={props.style} styles={props.styles} classes={props.classes}
    renderImage={props.renderImage} selectable={props.selectable} links={props.links} extensions={extensions()}
    markdown={document() ? undefined : props.markdown} document={document() ?? props.document}
    renderCustom={node => {
      if (node.name === nativeReferenceNode) return <NativeMessageReference decoration={node.data as MessageReferenceDecoration} onOpenSkill={props.onOpenSkill} onOpenFile={props.onOpenReferenceFile} />;
      if (node.name === mermaidExtension.name) return <NativeMessageMermaid source={node.text ?? ''} meta={node.attributes?.meta} current={props.current} styles={props.styles} />;
      return props.renderCustom?.(node);
    }} />;
}
