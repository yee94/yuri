import type { IconName } from '@/components/icon/icons';

export type SlashCommandIconInput = {
  name: string;
  isBuiltIn?: boolean;
};

export type FileMentionIconInput = {
  isDirectory?: boolean;
  extension?: string | null;
};

export const resolveSlashCommandIconName = (command: SlashCommandIconInput): IconName => {
  switch (command.name) {
    case 'new':
      return 'add';
    case 'init':
      return 'file';
    case 'undo':
      return 'arrow-go-back';
    case 'redo':
      return 'arrow-go-forward';
    case 'timeline':
      return 'time';
    case 'compact':
      return 'scissors';
    case 'reload':
      return 'refresh';
    case 'goal':
      return 'target';
    case 'review':
      return 'search-eye';
    case 'test':
    case 'build':
    case 'run':
      return 'terminal-box';
    default:
      if (command.isBuiltIn) return 'flashlight';
      return 'command';
  }
};

// The command palette uses fixed accents from the existing Web picker. Keep them
// in CSS color syntax so the browser and native renderer can use the same values.
export const resolveSlashCommandIconColor = (command: SlashCommandIconInput): string | undefined => {
  switch (command.name) {
    case 'new':
    case 'timeline':
    case 'reload':
    case 'goal':
      return undefined;
    case 'init':
      return 'oklch(72.3% 0.219 149.579)';
    case 'undo':
    case 'redo':
      return 'oklch(70.5% 0.213 47.604)';
    case 'compact':
      return 'oklch(62.7% 0.265 303.9)';
    case 'review':
      return 'oklch(62.3% 0.214 259.815)';
    case 'test':
    case 'build':
    case 'run':
      return 'oklch(71.5% 0.143 215.221)';
    default:
      return command.isBuiltIn ? 'oklch(79.5% 0.184 86.047)' : 'muted-foreground';
  }
};

export const resolveSkillIconName = (): IconName => 'book-open';

export const resolveFileMentionIconName = (file: FileMentionIconInput): IconName => {
  if (file.isDirectory) return 'folder-3-fill';
  switch (file.extension?.toLowerCase()) {
    case 'ts':
    case 'tsx':
    case 'js':
    case 'jsx':
    case 'json':
      return 'code';
    case 'md':
    case 'mdx':
      return 'file';
    case 'png':
    case 'jpg':
    case 'jpeg':
    case 'gif':
    case 'svg':
      return 'file-image';
    default:
      return 'file-pdf';
  }
};

export const resolveAgentMentionIconName = (): IconName => 'ai-agent';

export const resolveSessionMentionIconName = (): IconName => 'chat-thread';
