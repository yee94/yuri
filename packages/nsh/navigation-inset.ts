import { context, type JSX } from 'nsh';

const androidHeaderTopInset = typeof context === 'function' ? context<() => number>(() => 0) : null;
const androidSheetContext = typeof context === 'function' ? context<boolean>(false) : null;

/** Active Android overlay NavPage header height (status bar + row) for scrolling descendants. */
export function androidNavigationHeaderTopInset() {
  return androidHeaderTopInset ? androidHeaderTopInset()() : 0;
}

/** True when rendering inside an Android modal Sheet so nested NavPages omit the status-bar inset. */
export function androidNavigationInSheet() {
  return androidSheetContext ? androidSheetContext() : false;
}

export function AndroidNavigationHeaderInsetProvider(props: { value: () => number; children?: JSX.Element }): JSX.Element {
  return androidHeaderTopInset
    ? androidHeaderTopInset.Provider(props)
    : (props.children ?? null) as JSX.Element;
}

export function AndroidNavigationSheetProvider(props: { value: boolean; children?: JSX.Element }): JSX.Element {
  return androidSheetContext
    ? androidSheetContext.Provider(props)
    : (props.children ?? null) as JSX.Element;
}

