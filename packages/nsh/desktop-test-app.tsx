import { host, mount } from 'nsh';
import { Menu } from 'nsh/desktop';
import { NativeStartup } from './native-startup';

// Headless NSH has no Dock. Exercise the callback actually registered by the app.
const setDockMenu = Menu.setDockMenu;
let selectNewWindow: (() => void) | undefined;
Menu.setDockMenu = items => {
  const first = items?.[0];
  selectNewWindow = first && 'onSelect' in first ? first.onSelect : undefined;
  setDockMenu(items);
};
host.on('test.selectDockNewWindow', () => selectNewWindow?.());

mount(() => <NativeStartup forceDesktop />);
