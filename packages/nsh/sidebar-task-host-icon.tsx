import { View } from 'nsh';
import { Icon } from './Icon';

export function SidebarTaskHostIcon(props: { hostName: string; color: string }) {
  return <View style={{ flexShrink: 0 }} tooltip={props.hostName}>
    <Icon name="computer" size={12} color={props.color} />
  </View>;
}
