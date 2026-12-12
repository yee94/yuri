import { mount, View } from 'nsh';
import { DesktopOnboardingChooser } from './desktop-onboarding';
import { DESKTOP_ONBOARDING_WINDOW_SIZE } from './desktop-tour-stage';

mount(() => (
  <View style={DESKTOP_ONBOARDING_WINDOW_SIZE}>
    <DesktopOnboardingChooser mode="needs-opencode" onLocalReady={() => {}} onRetryLocalServer={() => {}} />
  </View>
));
