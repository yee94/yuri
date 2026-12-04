import { host, mount } from 'nsh';
import { installNativeDraftStorage } from './draft-storage';
import { NativeStartup } from './native-startup';

if (host.params.draftStorage === true) installNativeDraftStorage((name, args) => host.call(name, args));
mount(NativeStartup);
