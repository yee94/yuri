import {
  cleanup,
  Clipboard,
  computed,
  effect,
  Keyboard,
  signal,
  untracked,
  type Accessor,
  type Signal,
} from 'nsh';
import { appendComposerQuote, EMPTY_COMPOSER_QUOTES } from '../ui/src/stores/composerQuotes';
import type { BtwOwner } from './chat-btw-model';
import type { ChatModeAdapter } from './chat-mode';
import type { PageOperation } from './page-operations';
import type { RuntimeScope } from './runtime-scope';

/** Structural subset of TextViewRef needed to read markdown and clear native selection. */
export type QuoteTextViewRef = {
  node: { clearSelection: () => void };
  selectedText: (options?: { format?: 'markdown' | 'plain' }) => Promise<string>;
};

export type SelectedQuoteEntry = {
  source: QuoteTextViewRef;
  text: string;
  markdown?: string;
};

export type SelectionBtwBinding = {
  owner: Pick<BtwOwner, 'isCurrent' | 'addQuote'>;
  operation: PageOperation;
  state: () => { open: boolean };
};

export type ChatSelectionControllerDeps = {
  mode: ChatModeAdapter;
  operation: () => PageOperation | null;
  operationCurrent: () => boolean;
  btwOperation: () => PageOperation | null;
  btw: () => SelectionBtwBinding | null;
  statusCurrent: () => boolean;
  isRouteOnTop: () => boolean;
  readOnlyPrompt: () => boolean;
  resizedComposer: () => boolean;
  recording: () => boolean;
  editorFocused: () => boolean;
  sending: () => boolean;
  canSend: () => boolean;
  inputMode: () => 'normal' | 'shell';
  conversationQuotes: Signal<readonly string[]>;
  runtimeScope?: () => RuntimeScope | null;
  editCompactDraft: () => void;
};

export type ChatSelectionController = Readonly<{
  selectedQuote: Signal<SelectedQuoteEntry | null>;
  selectionAllowed: () => boolean;
  selectionBar: Accessor<boolean>;
  holdSelectionBarPress: () => void;
  releaseSelectionBarPress: () => void;
  clearQuoteSelection: () => void;
  onQuoteSelection: (source: QuoteTextViewRef, text: string) => void;
  quoteSelection: (toBtw: boolean) => Promise<void>;
  askBtwWithSelection: () => Promise<void>;
  copySelectedQuote: () => Promise<boolean>;
}>;

/** Grace delay before dropping selection when TextView reports an empty selection outside a bar press. */
export const SELECTION_CLEAR_DELAY_MS = 80;
/** Grace window after releasing the selection bar so a press-clear race does not dismiss before onPress. */
export const SELECTION_BAR_RELEASE_DELAY_MS = 120;

/**
 * State machine coordinating native TextView selection, press-clear race windows on
 * Android/iOS, quoting into main chat or BTW, and clipboard copy.
 */
export function createChatSelectionController(deps: ChatSelectionControllerDeps): ChatSelectionController {
  const selectedQuote = signal<SelectedQuoteEntry | null>(null);

  const selectionAllowed = () =>
    deps.mode.isSession
    && deps.operationCurrent()
    && deps.statusCurrent()
    && deps.isRouteOnTop()
    && !deps.readOnlyPrompt()
    && !deps.resizedComposer()
    && !deps.btw()?.state().open
    && !deps.recording();

  const selectionBar = computed(() => selectionAllowed() && !!selectedQuote());

  let selectionClearTimer: ReturnType<typeof setTimeout> | undefined;
  let selectionBarReleaseTimer: ReturnType<typeof setTimeout> | undefined;
  let selectionBarPressed = false;
  let selectionClearedWhilePressed = false;

  function cancelSelectionBarTimers() {
    clearTimeout(selectionClearTimer);
    selectionClearTimer = undefined;
    clearTimeout(selectionBarReleaseTimer);
    selectionBarReleaseTimer = undefined;
  }

  function holdSelectionBarPress() {
    selectionBarPressed = true;
    selectionClearedWhilePressed = false;
    cancelSelectionBarTimers();
  }

  function releaseSelectionBarPress() {
    clearTimeout(selectionBarReleaseTimer);
    selectionBarReleaseTimer = setTimeout(() => {
      selectionBarReleaseTimer = undefined;
      selectionBarPressed = false;
      if (selectionClearedWhilePressed) {
        selectionClearedWhilePressed = false;
        selectedQuote.set(null);
      }
    }, SELECTION_BAR_RELEASE_DELAY_MS);
  }

  function clearQuoteSelection() {
    selectionBarPressed = false;
    selectionClearedWhilePressed = false;
    cancelSelectionBarTimers();
    const selected = selectedQuote();
    if (!selected) return;
    selectedQuote.set(null);
    selected.source.node.clearSelection();
  }

  function onQuoteSelection(source: QuoteTextViewRef, text: string) {
    const previous = selectedQuote();
    if (!text.trim()) {
      if (previous?.source !== source) return;
      if (selectionBarPressed) {
        selectionClearedWhilePressed = true;
        return;
      }
      clearTimeout(selectionClearTimer);
      selectionClearTimer = setTimeout(() => {
        selectionClearTimer = undefined;
        if (!selectionBarPressed && selectedQuote() === previous) selectedQuote.set(null);
      }, SELECTION_CLEAR_DELAY_MS);
      return;
    }
    selectionClearedWhilePressed = false;
    clearTimeout(selectionClearTimer);
    selectionClearTimer = undefined;
    if (!selectionAllowed() || (previous?.source === source && previous.text === text)) return;
    const entry: SelectedQuoteEntry = { source, text };
    selectedQuote.set(entry);
    void source.selectedText({ format: 'markdown' }).then(markdown => {
      if (selectedQuote() === entry && markdown.trim()) entry.markdown = markdown.trim();
    }).catch(() => {});
    if (previous && previous.source !== source) previous.source.node.clearSelection();
    if (deps.editorFocused()) Keyboard.dismiss();
  }

  async function resolveQuoteText(selected: SelectedQuoteEntry): Promise<string> {
    const markdown = await selected.source.selectedText({ format: 'markdown' }).catch(() => '');
    return markdown.trim() || selected.markdown || selected.text.trim();
  }

  async function quoteSelection(toBtw: boolean) {
    selectionBarPressed = false;
    selectionClearedWhilePressed = false;
    cancelSelectionBarTimers();
    const selected = selectedQuote();
    const operation = deps.operation();
    const btwOp = deps.btwOperation();
    const binding = deps.btw();
    if (!selected || !operation?.current() || !selectionAllowed()) return;
    if (toBtw) {
      if (deps.mode.isRemote || !btwOp?.current() || !binding?.owner.isCurrent()) return;
    } else if (deps.sending() || deps.inputMode() !== 'normal' || !deps.canSend()) {
      return;
    }
    const quote = await resolveQuoteText(selected);
    if (selectedQuote() !== selected || !operation.current() || !selectionAllowed()) return;
    if (toBtw) {
      if (binding?.operation !== btwOp || !btwOp.current() || !binding.owner.addQuote(quote)) return;
      clearQuoteSelection();
      return;
    }
    if (deps.sending() || deps.inputMode() !== 'normal' || !deps.canSend()) return;
    deps.conversationQuotes.set(appendComposerQuote(deps.conversationQuotes(), quote));
    clearQuoteSelection();
    deps.editCompactDraft();
  }

  function askBtwWithSelection() {
    return quoteSelection(true);
  }

  async function copySelectedQuote(): Promise<boolean> {
    selectionBarPressed = false;
    selectionClearedWhilePressed = false;
    cancelSelectionBarTimers();
    const selected = selectedQuote();
    const operation = deps.operation();
    if (!selected || !operation?.current() || !selectionAllowed()) return false;
    const quote = await resolveQuoteText(selected);
    if (selectedQuote() !== selected || !operation.current() || !selectionAllowed()) return false;
    try {
      await Clipboard.writeText(quote);
      clearQuoteSelection();
      return true;
    } catch {
      return false;
    }
  }

  effect(() => {
    if (!selectionAllowed()) untracked(clearQuoteSelection);
  });

  if (deps.runtimeScope) {
    effect(() => {
      deps.runtimeScope!();
      untracked(() => deps.conversationQuotes.set(EMPTY_COMPOSER_QUOTES));
    });
  }

  cleanup(() => {
    selectionBarPressed = false;
    selectionClearedWhilePressed = false;
    cancelSelectionBarTimers();
  });

  return Object.freeze({
    selectedQuote,
    selectionAllowed,
    selectionBar,
    holdSelectionBarPress,
    releaseSelectionBarPress,
    clearQuoteSelection,
    onQuoteSelection,
    quoteSelection,
    askBtwWithSelection,
    copySelectedQuote,
  });
}
