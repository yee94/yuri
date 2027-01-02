import { Text, View } from 'nsh';
import { Tooltip } from 'nsh/base';
import { Icon } from './Icon';

export function SidebarTaskHostIcon(props: { hostName: string; color: string }) {
  return <View style={{ flexShrink: 0 }} tooltip={<Tooltip><Text>{props.hostName}</Text></Tooltip>}>
    <Icon name="computer" size={12} color={props.color} />
  </View>;
}
