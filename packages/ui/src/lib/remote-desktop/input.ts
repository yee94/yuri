export type DesktopInput =
  | {
      type: 'pointer';
      action: 'down' | 'up' | 'move' | 'click' | 'right';
      x: number;
      y: number;
      button?: 0 | 1 | 2;
      buttons?: number;
      modifiers?: number;
    }
  | { type: 'scroll'; dx: number; dy: number; x?: number; y?: number; modifiers?: number }
  | { type: 'text'; text: string }
  | { type: 'key'; key: string }
  | { type: 'keyEvent'; action: 'down' | 'up'; code: string; modifiers?: number; repeat?: boolean }
  | { type: 'clipboard'; action: 'set' | 'get'; text?: string }
  | { type: 'release' };
