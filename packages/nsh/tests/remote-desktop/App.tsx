import { cleanup, host, mount, signal, Text, View } from 'nsh';
import { DesktopRemoteDesktopWindowBody } from '../../desktop-remote-desktop-window';

function PcFixture() {
  const trace = signal('');
  cleanup(host.on('fixture.pointer', value => trace.set(String(value))));
  return <View style={{ flex: 1 }}>
    <DesktopRemoteDesktopWindowBody entry={{ windowId: 'pc', hostId: 'fixture', label: 'PC' }} focused={() => true} />
    <Text>{`trace=${trace()}`}</Text>
  </View>;
}
mount(PcFixture);
