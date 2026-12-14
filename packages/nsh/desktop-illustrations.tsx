import {
  createAnimatedValue,
  createMotion,
  effect,
  Image,
  lifecycle,
  reduceMotion,
  Scroll,
  signal,
  Text,
  View,
  type ViewStyle,
} from 'nsh';
import { Button } from 'nsh/base';
import {
  fileNonPreviewableArtwork,
  filePreviewUnavailableArtwork,
  type FileNonPreviewableBadge,
} from '../ui/src/lib/filePreviewUnavailableArtwork';
import { tasksAllDoneArtwork } from '../ui/src/lib/tasksAllDoneArtwork';
import { YuriMark } from './branding';
import {
  DESKTOP_BUTTON_ACTIVE_STYLE,
  desktopButtonHoverStyle,
  desktopButtonStyle,
  desktopPalette,
  type DesktopPalette,
} from './desktop-theme';
import { t } from './i18n';

// Sculpted snowdrifts with soft warm-pearl shading and translucent crystalline icicles.
const hollySprig = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAKgAAABDCAMAAAA/Fr7HAAADAFBMVEVMaXH69uxjV1b789/+/fr07Nv99+VKNjO/trX27+r8+vVrXl5aU1Ls39vp4dD9+PiwGAZeSktFQUJfWlpLRkb79fL38em8vbxxaGZVU1P38OtRTk/k3NVjYF9GRERaVVRfWFZTUE9ORkT9+/r89/KCCQNGOTn89vRoZWX++/n9+fZ+e3lKLS55c29HRUVST0/LwLZzbmzdz7CFfXhraGc0MDFcW1vd1ss2NTVYV1c6ODhAP0CuoZr8+fX8+fjj2M2RjYqYjYno4dbr6ukzMzT37+Cpo6CFgn+7tq/++/onJCQoJSd3dHPk3tiHDwQ7OTi5jEbNxLaMhoTDvK6bl5KUBQSSCQmWGhj89ujFMDOvXlzOyL3BTkrKxb/IkorW0cbb0sLAqYZgRz0uLi4rKys8PDw/Pz8wMDBDQ0M3NzdKSkpQUFA0NDQhISFHR0clJCUyMjInKCg5OTlFRUVhYWEdHR5NTU1ycnJeXl5XV1dSUlL1BQL///9tbW2aAwFoaGkZGhqoAgGgAwH+/v3+++1VVFRbW1tlZWUTFRWwAwG5sqRMTEyTAwF2dna/BAGDg4O3BQOIiIjvBAF6enqPj4/kBQT+/fSwqpx+fn7Ty7uWlpaLAwLFv6/AuanXz72kpKLRCAanopTh2MfIBQHl3cucnZzw5dTKw7Opqan18OOwZgifmYzNhgudVgXaCATOx7f2FRCOTARwOAZqZ2C2tbSCQgYKDA2/eA55BQF9eXAiBwOFgHb2Ix3f396TjoTb08KOh31TDQjW1dT75LClCwTyuShDHQjDw8PBEROtVgT3zkmRXBPd1sWwr6xTUEn98rs0JRescRs0FQzvLy1YLQzKeAlENxuecS9yb2aekYTalg/mtkL94Gb3d2bMzMxoCQP+98pqJgOOMwH2XErjph9fWFGrEAaMeVjPpmiegFfKlCwmGRbsy3GiPgL4rYf2RED7trH55Y5lRhv5YmOTTkHSuIf1o51sWys9ODL7zqP3jXqwlWnNo1nasE7XwpzXx6ubRlHiAAAAw3RSTlMA/CP+/v7+AgEC/A0xCv44/hafiIRRa/1C2iBvHNrdnVTpyeKU/kERrL+B61CR77R/cFG1677Fn/Dxr/U3pLExxl7M/vnFutnf0fDOx7F03vqhgevpjtL63Pv73/7E/fDj8IH///////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////6xt5MzAAAACXBIWXMAAAsSAAALEgHS3X78AAAbWUlEQVRogb2adXgb55bGR7ZkScbEDjNjw0lDZWa+DLv7DIMGNCONpAgttGRJliUzMzMkcZjJYWxKaZu2t8y9vbS7z8jNtk3T3vS2e88/tvRoNL853znveb8ZAcC/ECpg0pzk2ePuHLcoQw2obv4wtVqtvvmP//RQAlN+bXaak2Vms+yODEB9k4epRxhv9uM/Q6iBsY31jS2yQrkzySXLAG4mTyqVGkgbu2jOuEmA8t+Z0d8V1ZQ0umQKhSLpfmn1VT+EqlIBapUayJhtNstdiYt+RLH81FABkx4zbKuorW+qrE9X3D927Ngp1xb2BqFSAmogbf6kh83yZFl6/fCd/57VVwLK5Y8vT0hbEN1a1NW2rbxWUVgoN89eNP/7E5U2BRj78GyZS5E+XNLW9uwUQP3vWH0lkDI10hBZknpXlWCYCvbV1LbI5U554f1pNyJVq9VA2sJnl8vNhS21Jf6tfWL07p+/SONy8p1GUQLzlpLe6OoxD1aR0zbShqJaebI8uVYx57sAapXUeXOSxWGnLL2rYrfbEHlwSsrdy9fe+XPWqfpaJamuKyklMDoT443GaZFS031Gw7YSRUtLy3Bt+ndqTw2oMzLS7ry31J0u21Wxs88dKV01I2txrL//Melbfi5OFTB/zsKFt48bO/8bjRJPcNrKlUumQSBFhcMIViy2ldfuauraVTvuOlAVMPbh5JZ77hnv3ta4a+clk6m5wbtmpuAVjKYZPyMnkHH7bLPZXFgony1pulqSoDiIElhS8/mzD20jGDsYNGhFC7Wzwr+7qLzy6W93fhow1mmW1dePj9I1JW0oK1Q1kJAWxuGJWQnXcUpXr/rXhpYaGJtsTpbJ5bKkxMLZ4+anfXXyjIxJaiBhoiEaKS0VcR9o4ANBmtq2E+7zV1Ss/YaYS/Wy0CxL7/JHPEsfvMRD+lgpP2hnqJkL7r4t7dvnUl1fbDcfKmDKbLM8OdkpdxYmJia5ZA8vmq9OmzRntlye/Otx85XzMpfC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';
const sidebarLantern = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAANwAAAB6CAMAAADjwc1AAAADAFBMVEVMaXHby7/rxrD04s/ezsH69u3Xw7Tt2cK1VzXz6+LmGR3PrIrp2cfQuanIDBDj0brn1snipGjKpYD2slndx7bexLDFmnfz59mETBXpoVfXGhvJsKC2RS3x5tby6NjXpYbyxY7XxbTz697jtZHl0L/Dj1/zv3jdxbT05titVzncv6WPVx7v2MH17ODfxrPZuJyxNhfjzLq7hUf37eKtiHjLmGnt39KXVCeHPR+uUwjVoX+sHQ26nI/Vg0vvuXy7Yif48ujpohudazyXVSHVOiDwqVfcuZiALhaRThmfXyT8tmTEHA+tYCXSFAxtDwjghFTjYSrbWivHTBTirHiOCgluNhToQx7yLhu0dDrvrn3ABghrSjCsCwqBCQOyfEi7BgjOnHzdHRzudkHjiFPzLh317ePw597r4df17+bt5Nro3tPx59rp28rk1srZx7no2MX38ejg0MTr3s30697u49Tn289gAgHj0Lrt4NDg08jl1MBmAgHfyrJtAgF0AgLy5NXXvqTVuZyFAwNZAgHk1cbVv65/AwJ5AwPk2M4xBAD77NvcxaxIAwH86dLeyrv26Ni8aAakXAhQAgH/+/G9CAzRspSLBAToy66xYAc9AwEkAgCCQAeRBAT+8t7+9eeYUwjt1bu6chf6vU34rkiPTgrzkQrniBKcCAiiBQayBgj8qgl0NgX4nQ38vV/HcwnnxqSoBAX8y2ybXx2XAwTWDRDaeAbcqXzrm0Hw3ceMRAXmrnH1pjGqZhf0uGl5Qg/fv6D64sjllyFZJgL///3lvJPntoHSjT333L/0zaDMgRjxLCrafBtSHwL+23FnLQL8z4PlpTjYjSXatJH9ylbz07D+yhu6dy36sRvtq0hmOA/KdiPhkEnisWDGhjD9ugipbilDGAGdIArUoXL7vDUVAQCjSgrLaBbWmmCKJwfXnkjcjAv/9rxiHQP+2lr+5IZ5Hwf+7KDFppOtdkGYOAitg2C2Thn+0TqXdVvmdzLsRiCQVkWILSyxZ1+9Jg/TdD3Nb2gs4PrWAAAA43RSTlMA/g3+/v7+AwP+/v40/f4nGP3+/Ehg/m/7/v79GVvnIf69R0zG/fzhxS+T/t6SeN7+oP2p/v6FdlP+OP74TnH+0v78s/yavIXl1rNTnGn9crn1/r2wx5rXyZCx/c/cp5apvdK1s////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////qtjYcoAAAAJcEhZcwAACxIAAAsSAdLdfvwAACAASURBVHic3ZwHVFtXtrCvhFChd1NccMO9l8S9JHGc5pRJMpPp896ThHrvDQlVihBNiN57770YUwPGgE2xAeOGbRz3Ejv9rXOFHc9M/ve/ifGs9byXDSyQdM939j777LP3vheC/nVBfvjuWwuhV1TeOH4yuXkNhIVeOcFCrxcmdqXcfv8VhWsqLDw+9MarCAdBC48WJt4w7XsV4bBY6O3+lomj2FcQDgvtfmtdqunyjd+9eqrDQvtmM48funz61uXGt14xOCy0bzT9xqGMW7e/+up0xlvQqyXIdwqzTL2HLt9OsT15aOqVskwstM/7bGpTU/pQ8d2vbg/2/vlVgoOgz85mWbIG2s+um5qdHTI1vUphChZ6e11Tb68pNdJUXWKJbHrj1UEDgv3ddFZiYWG96UZ2ztTWV0lxQJDvn73Qf6HdYkkcXbn7FWODsNDr7e0XDPWRhW8gIQz0agkWWnO28MLAZLnlNaA3zKsWWZ5tb0+dDEg/vAbjgoQwrwweBrC1nB0o9N56rTR8/cHFB7e5vBp4GEDx2md/6D+7rjCx6b59nY2CwzyxYdErYJsYDAQh9/95nbd3y3RWfWR6+tY4MYGCw0Xbblj2f58OWu6xcSvMlm5J7z1+yL8jLUKo4OBtT5xY9H+dzsFzVev9dRWph++3dXb1DmaUl7tfi63jRkRw8LZMh//jdCtsNKiHXkGxHaVxjLRrDf7+pQFTXqVpXIUiAo/HvVw6DPzpL8lxYTDQ8sePHz5++HDl1snJ2dnJycnm5snJ5k7/M6V1bEaaInrBy1Ud4HppaBD05/uHD29//O3hlpYWb+91FRXrKiqmp6enVwbUXBuOE4TvfIlwGGgRfgOEgZYtehmfDTksWOa5/fEfNH7b/9DefgFIf/vAQHv/hQstiUFe6x6uXPtyI7EVKdEO0KLoE/PuljGQwzZOhMBv7969Gj/HP1yoaO/vb28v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';

function ornamentSvg(width: number, height: number, artwork: string, extraAttrs = ''): string {
  return 'data:image/svg+xml,' + encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"${extraAttrs}>${artwork}</svg>`,
  );
}

function snowBank(width: number, path: string, highlights: string): string {
  return ornamentSvg(width, 24,
    `<path fill="#F7F7F7" stroke="#CACACA" stroke-width="0.65" d="${path}"/>` +
    `<path fill="none" stroke="#FFFFFF" stroke-linecap="round" stroke-width="2.4" d="${highlights}"/>`);
}

const leftSnow = snowBank(124,
  'M2 21Q6 8 19 9Q27 1 43 7Q49 9 57 6Q67 3 76 9Q81 11 89 9Q100 7 108 12L123 14Q100 16 81 15Q77 15 77 19Q76 25 74 18Q73 15 70 15L39 16Q34 16 34 20Q32 24 31 19Q30 15 24 16Q11 15 2 21Z',
  'M10 14Q16 10 22 11M25 9Q32 5 41 9M56 9Q65 5 73 10M88 12Q96 9 103 12');
const rightSnow = snowBank(99,
  'M1 14Q13 13 18 10Q26 6 37 9Q47 12 54 7Q63 1 75 8Q92 7 97 20Q86 15 76 16Q69 15 68 19Q66 26 65 18Q64 15 59 15L36 15Q32 15 31 18Q30 22 29 18Q28 15 25 15Z',
  'M18 12Q25 8 33 11M53 10Q61 4 72 9M78 10Q87 10 91 15');

const snowfallLeft = ornamentSvg(96, 18,
  '<g fill="none" stroke="#E8E4DC" stroke-linecap="round">' +
  '<path d="M12 2v10M7.5 4.5l9 5M7.5 9.5l9-5" stroke-width="1.15" opacity="0.9"/>' +
  '<path d="M62 5v6M59.2 6.5l5.6 3M59.2 9.5l5.6-3" stroke-width="0.9" opacity="0.7"/>' +
  '</g>' +
  '<circle cx="37" cy="4" r="1.5" fill="#F6F3ED" opacity="0.85"/>' +
  '<circle cx="49" cy="13" r="1.1" fill="#F0C674" opacity="0.85"/>' +
  '<circle cx="86" cy="7" r="1.7" fill="#FFFFFF" opacity="0.75"/>');

const snowfallRight = ornamentSvg(96, 18,
  '<g fill="none" stroke="#E8E4DC" stroke-linecap="round">' +
  '<path d="M26 3v9M22 5.2l8 4.6M22 9.8l8-4.6" stroke-width="1.05" opacity="0.85"/>' +
  '<path d="M78 2v8M74.5 4l7 4M74.5 8l7-4" stroke-width="0.95" opacity="0.75"/>' +
  '</g>' +
  '<circle cx="8" cy="11" r="1.3" fill="#F0C674" opacity="0.8"/>' +
  '<circle cx="52" cy="5" r="1.6" fill="#FFFFFF" opacity="0.8"/>' +
  '<circle cx="64" cy="14" r="1.1" fill="#E8E4DC" opacity="0.75"/>');

const glint = ornamentSvg(16, 16,
  '<path fill="#F3C96F" d="M8 0Q9.2 6.8 16 8Q9.2 9.2 8 16Q6.8 9.2 0 8Q6.8 6.8 8 0Z"/>' +
  '<circle cx="8" cy="8" r="1.6" fill="#FFFDF5"/>');

const snowBurstSvg = ornamentSvg(124, 34,
  '<g fill="none" stroke="#FFFFFF" stroke-linecap="round">' +
  '<path d="M18 4v9M14 6.2l8 4.6M14 10.8l8-4.6" stroke-width="1.2" opacity="0.95"/>' +
  '<path d="M64 2v11M59.2 4.8l9.6 5.4M59.2 10.2l9.6-5.4" stroke-width="1.25" opacity="0.9"/>' +
  '<path d="M106 6v8M102.5 8l7 4M102.5 12l7-4" stroke-width="1.1" opacity="0.85"/>' +
  '</g>' +
  '<circle cx="40" cy="18" r="1.9" fill="#FFFDF8" opacity="0.9"/>' +
  '<circle cx="86" cy="22" r="1.6" fill="#F3CA72" opacity="0.9"/>' +
  '<circle cx="28" cy="27" r="1.4" fill="#FFFFFF" opacity="0.8"/>' +
  '<circle cx="76" cy="12" r="1.5" fill="#FFFFFF" opacity="0.85"/>');

const bellSparkleBurst = ornamentSvg(84, 42,
  '<g fill="#F4CA6E">' +
  '<path d="M14 14L15.4 18.6L20 20L15.4 21.4L14 26L12.6 21.4L8 20L12.6 18.6Z"/>' +
  '<path d="M42 2L43.6 7.4L49 9L43.6 10.6L42 16L40.4 10.6L35 9L40.4 7.4Z"/>' +
  '<path d="M72 13L73.2 17.2L77.5 18.5L73.2 19.8L72 24L70.8 19.8L66.5 18.5L70.8 17.2Z"/>' +
  '</g>' +
  '<circle cx="26" cy="10" r="1.8" fill="#FFF8E2"/>' +
  '<circle cx="58" cy="8" r="1.6" fill="#FF7F8E"/>' +
  '<circle cx="64" cy="31" r="1.5" fill="#FFF8E2"/>' +
  '<circle cx="22" cy="32" r="1.5" fill="#F4CA6E"/>');

export function DesktopComposerHolly(props: { active: () => boolean }) {
  const swing = createMotion(), sparkle = createMotion(), drift = createMotion(), trail = createMotion();
  const snowTap = createMotion(), snowFlurry = createMotion({ initial: { opacity: 0, translateY: 0 } });
  const bellTap = createMotion(), bellBurst = createMotion({ initial: { opacity: 0, scale: 0.5 } });
  const moving = () => !!desktopPalette().composerHolly && props.active() && lifecycle() === 'active' && !reduceMotion();
  effect(() => {
    if (!moving()) return;
    const loop = { iterations: 'infinite' as const, easing: 'easeInOut' as const };
    void swing.play({ keyframes: [
      { offset: 0, rotate: 0 }, { offset: 0.1, rotate: -4.5 }, { offset: 0.19, rotate: 3.5 },
      { offset: 0.27, rotate: -1.8 }, { offset: 0.36, rotate: 0 }, { offset: 1, rotate: 0 },
    ] }, { ...loop, duration: 6400 });
    void sparkle.play({ keyframes: [
      { opacity: 0.2, scale: 0.5 }, { opacity: 1, scale: 1.05 }, { opacity: 0.2, scale: 0.5 },
    ] }, { ...loop, duration: 2900 });
    void drift.play({ keyframes: [
      { translateX: 0, translateY: -14, opacity: 0 }, { translateX: 5, translateY: -6, opacity: 0.9 },
      { translateX: 1, translateY: 2, opacity: 0.65 }, { translateX: 6, translateY: 9, opacity: 0 },
    ] }, { ...loop, duration: 3800 });
    void trail.play({ keyframes: [
      { translateX: 4, translateY: -15, opacity: 0 }, { translateX: -2, translateY: -7, opacity: 0.85 },
      { translateX: 3, translateY: 1, opacity: 0.6 }, { translateX: -3, translateY: 8, opacity: 0 },
    ] }, { ...loop, duration: 5100 });
    return () => {
      for (const motion of [swing, sparkle, drift, trail, snowTap, snowFlurry, bellTap, bellBurst]) motion.stop();
    };
  });
  const shakeSnow = () => {
    if (reduceMotion()) return;
    snowTap.stop();
    snowFlurry.stop();
    void snowTap.play({ keyframes: [
      { offset: 0, translateY: 0, scale: 1 },
      { offset: 0.25, translateY: 2.5, scale: 0.96 },
      { offset: 0.6, translateY: -1.5, scale: 1.03 },
      { offset: 1, translateY: 0, scale: 1 },
    ] }, { duration: 420, easing: 'easeOut' });
    void snowFlurry.play({ keyframes: [
      { offset: 0, translateY: -4, translateX: 0, opacity: 0, scale: 0.85 },
      { offset: 0.18, translateY: 6, translateX: 3, opacity: 1, scale: 1 },
      { offset: 0.65, translateY: 24, translateX: -3, opacity: 0.78, scale: 1.04 },
      { offset: 1, translateY: 40, translateX: 4, opacity: 0, scale: 0.92 },
    ] }, { duration: 1250, easing: 'easeOut' });
  };
  const ringBell = () => {
    if (reduceMotion()) return;
    bellTap.stop();
    bellBurst.stop();
    void bellTap.play({ keyframes: [
      { offset: 0, rotate: 0, scale: 1 },
      { offset: 0.14, rotate: -15, scale: 1.14 },
      { offset: 0.3, rotate: 13, scale: 1.12 },
      { offset: 0.48, rotate: -9, scale: 1.07 },
      { offset: 0.66, rotate: 6, scale: 1.03 },
      { offset: 0.84, rotate: -2.5, scale: 1.01 },
      { offset: 1, rotate: 0, scale: 1 },
    ] }, { duration: 760, easing: 'easeOut' });
    void bellBurst.play({ keyframes: [
      { offset: 0, scale: 0.45, translateY: 4, opacity: 0 },
      { offset: 0.24, scale: 1.08, translateY: -4, opacity: 1 },
      { offset: 1, scale: 1.32, translateY: -12, opacity: 0 },
    ] }, { duration: 820, easing: 'easeOut' });
  };
  return (
    <If when={!!desktopPalette().composerHolly}>
      <View testID="desktop-holly" accessible={false} style={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, zIndex: 2, pointerEvents: 'box-none' }}>
        <View
          testID="desktop-holly-snow-trigger"
          accessible={false}
          focusable={false}
          onPress={shakeSnow}
          style={{ position: 'absolute', left: 2, top: -14, width: 124, height: 24, pointerEvents: 'auto', ...snowTap.style }}
        >
          <Image accessible={false} src={leftSnow} style={{ width: 124, height: 24, pointerEvents: 'none' }} />
        </View>
        <View style={{ position: 'absolute', left: 2, top: 2, width: 124, height: 34, pointerEvents: 'none', ...snowFlurry.style }}>
          <Image accessible={false} src={snowBurstSvg} style={{ width: 124, height: 34 }} />
        </View>
        <Image accessible={false} src={rightSnow} style={{ position: 'absolute', right: 2, top: -14, width: 99, height: 24, pointerEvents: 'none' }} />
        <If when={moving()}>
          <View style={{ position: 'absolute', left: 26, top: -14, pointerEvents: 'none', ...drift.style }}>
            <Image accessible={false} src={snowfallLeft} style={{ width: 96, height: 18 }} />
          </View>
          <View style={{ position: 'absolute', right: 102, top: -14, pointerEvents: 'none', ...trail.style }}>
            <Image accessible={false} src={snowfallRight} style={{ width: 96, height: 18 }} />
          </View>
        </If>
        <View style={{ position: 'absolute', right: 10, top: -28, width: 84, height: 42, pointerEvents: 'none', ...bellBurst.style }}>
          <Image accessible={false} src={bellSparkleBurst} style={{ width: 84, height: 42 }} />
        </View>
        <View style={{ position: 'absolute', right: 20, top: -17, pointerEvents: 'box-none', ...(moving() ? swing.style : {}) }}>
          <View
            testID="desktop-holly-bell-trigger"
            accessible={false}
            focusable={false}
            onPress={ringBell}
            style={{ width: 64, height: 25, pointerEvents: 'auto', ...bellTap.style }}
          >
            <Image accessible={false} src={hollySprig} style={{ width: 64, height: 25, pointerEvents: 'none' }} />
          </View>
        </View>
        <View style={{ position: 'absolute', right: 86, top: -16, pointerEvents: 'none', ...(moving() ? sparkle.style : {}) }}>
          <Image accessible={false} src={glint} style={{ width: 12, height: 12 }} />
        </View>
      </View>
    </If>
  );
}

// Perler-bead (拼豆) holiday pixel sprites in strictly Pearl White, Velvet Crimson, Champagne Gold & Caramel.
const beadPatterns = {
  snow: ['..o.o.o..','...ooo...','o...o...o','.o..o..o.','ooooooooo','.o..o..o.','o...o...o','...ooo...','..o.o.o..'],
  star: ['....g....','...ggg...','...ggg...','ggggggggg','.ggggggg.','..ggggg..','..gg.gg..','.gg...gg.','.g.....g.'],
  gift: ['..rr.rr..','.r..r..r.','..rrrrr..','ggggrgggg','ggggrgggg','.ooorroo.','.ooorroo.','.ooorroo.','.ooorroo.'],
  cane: ['...rrr...','..roorr..','.ro..oo..','.ro..rr..','.....rr..','.....oo..','.....rr..','.....rr..','.....oo..'],
  mitten: ['...rrr...','..rrrrr..','..roror..','r.rrorr..','rrroror..','.rrrrrr..','..rrrrr..','..ooooo..','..ooooo..'],
  bauble: ['....g....','...ggg...','..rrrrr..','.rrrrrrr.','.orororo.','.rororor.','.rrrrrrr.','..rrrrr..','...rrr...'],
  stocking: ['...ooooo.','...ooooo.','....rrr..','....ror..','....rrr..','..rrrrr..','.oorrrrr.','.oorrrr..','..rrrr...'],
  ginger: ['...ccc...','..coccc..','...crc...','ccccccccc','.ccocccc.','..ccccc..','..cc.cc..','.cc...cc.','.cc...cc.'],
  cocoa: ['..o...o..','...o.o...','..ooooo..','.rrrrrrr.','.rrrrr.r.','.rrgrr.r.','.rrrrrrr.','..rrrrr..','.........'],
  snowman: ['....rr...','...rrrr..','...o.o...','...ogo...','..rrrrr..','..oo.oo..','.ooooooo.','.ooo.ooo.','..ooooo..'],
};

type BeadName = keyof typeof beadPatterns;

function beadUri(name: BeadName, dark: boolean) {
  const ink = dark ? '#F2EFEA' : '#857F78';
  const red = dark ? '#E84D62' : '#C8253C';
  const gold = dark ? '#F2C56D' : '#BE8324';
  const caramel = dark ? '#D6955A' : '#A66830';
  const shine = dark ? '#FFFFFF' : '#FFFDF8';
  const beads = beadPatterns[name].map((row, y) => row.split('').map((cell, x) => {
    if (cell === '.') return '';
    const cx = x * 10 + 5, cy = y * 10 + 5;
    const color = cell === 'r' ? red : cell === 'g' ? gold : cell === 'c' ? caramel : ink;
    return `<circle cx="${cx}" cy="${cy}" r="3.25" stroke="${color}" stroke-width="3.0"/>` +
      `<path d="M${cx - 2.3} ${cy - 1.6}A2.8 2.8 0 0 1 ${cx + 1.2} ${cy - 2.5}" stroke="${shine}" stroke-opacity="0.48" stroke-width="0.9" stroke-linecap="round"/>`;
  }).join('')).join('');
  return 'data:image/svg+xml,' + encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="90" height="90" viewBox="0 0 90 90" fill="none">${beads}</svg>`);
}

function ChristmasBeads(props: { name: BeadName; size: number }) {
  return <Image accessible={false} src={beadUri(props.name, desktopPalette().dark)} style={{ width: props.size, height: props.size }} />;
}

const cottage = 'data:image/png;base64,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';

const smokePuff = ornamentSvg(24, 24,
  '<defs><radialGradient id="sm"><stop offset="0%" stop-color="#FFF7E6" stop-opacity="0.72"/><stop offset="100%" stop-color="#FFF7E6" stop-opacity="0"/></radialGradient></defs>' +
  '<circle cx="12" cy="12" r="10" fill="url(#sm)"/>');

export function ChristmasCottage(props: { active?: () => boolean }) {
  const puff = createMotion(), star = createMotion();
  const bounce = createMotion(), burst = createMotion({ initial: { opacity: 0, scale: 0.5 } });
  const moving = () => (props.active?.() ?? true) && lifecycle() === 'active' && !reduceMotion();
  effect(() => {
    if (!moving()) return;
    void puff.play({ keyframes: [
      { translateX: 0, translateY: 0, scale: 0.55, opacity: 0 },
      { translateX: 4, translateY: -8, scale: 0.9, opacity: 0.72 },
      { translateX: 10, translateY: -18, scale: 1.25, opacity: 0 },
    ] }, { iterations: 'infinite', duration: 3600, easing: 'easeOut' });
    void star.play({ keyframes: [
      { opacity: 0.25, scale: 0.6 }, { opacity: 1, scale: 1.05 }, { opacity: 0.25, scale: 0.6 },
    ] }, { iterations: 'infinite', duration: 2800, easing: 'easeInOut' });
    return () => { puff.stop(); star.stop(); bounce.stop(); burst.stop(); };
  });
  const tapCottage = () => {
    if (reduceMotion()) return;
    bounce.stop();
    burst.stop();
    void bounce.play({ keyframes: [
      { offset: 0, scale: 1, translateY: 0, rotate: 0 },
      { offset: 0.25, scale: 1.07, translateY: -5, rotate: -2.2 },
      { offset: 0.55, scale: 0.98, translateY: 1, rotate: 1.5 },
      { offset: 1, scale: 1, translateY: 0, rotate: 0 },
    ] }, { duration: 540, easing: 'easeOut' });
    void burst.play({ keyframes: [
      { offset: 0, scale: 0.45, translateY: 4, opacity: 0 },
      { offset: 0.26, scale: 1.1, translateY: -10, opacity: 1 },
      { offset: 1, scale: 1.4, translateY: -26, opacity: 0 },
    ] }, { duration: 960, easing: 'easeOut' });
  };
  return (
    <View
      testID="desktop-christmas-cottage"
      accessible={false}
      focusable={false}
      onPress={tapCottage}
      style={{ position: 'relative', width: 140, height: 88, alignItems: 'center', justifyContent: 'center', pointerEvents: 'auto', ...bounce.style }}
    >
      <If when={moving()}>
        <View style={{ position: 'absolute', left: 96, top: -6, pointerEvents: 'none', ...puff.style }}>
          <Image accessible={false} src={smokePuff} style={{ width: 18, height: 18 }} />
        </View>
        <View style={{ position: 'absolute', left: 22, top: 8, pointerEvents: 'none', ...star.style }}>
          <Image accessible={false} src={glint} style={{ width: 10, height: 10 }} />
        </View>
      </If>
      <View style={{ position: 'absolute', left: 28, top: -18, width: 84, height: 42, pointerEvents: 'none', ...burst.style }}>
        <Image accessible={false} src={bellSparkleBurst} style={{ width: 84, height: 42 }} />
      </View>
      <Image accessible={false} src={cottage} style={{ width: 138, height: 87, pointerEvents: 'none' }} />
    </View>
  );
}

// Sculpted miniature crimson Santa cap perched playfully on the sidebar brand mark.
const brandSantaHat = ornamentSvg(16, 12,
  '<path d="M2.2 8.8Q5.5 1.5 12.2 3.2Q10.5 6.4 11.4 8.8Z" fill="#D82C42"/>' +
  '<path d="M3.5 7.4Q6 3.2 10.6 4" fill="none" stroke="#F67988" stroke-width="0.9" stroke-linecap="round" opacity="0.7"/>' +
  '<rect x="1.2" y="8" width="11.2" height="2.7" rx="1.35" fill="#FAF8F5"/>' +
  '<circle cx="13.2" cy="4.2" r="1.9" fill="#FFFFFF"/>');

export function DesktopSidebarBrandHat() {
  return (
    <Image
      accessible={false}
      src={brandSantaHat}
      style={{ position: 'absolute', left: 1, top: -5, width: 14, height: 10, pointerEvents: 'none' }}
    />
  );
}

// Red-ribboned golden Christmas bell for the header title capsule.
const titleBell = ornamentSvg(32, 32,
  '<circle cx="16" cy="26" r="3.4" fill="#BE7924"/><path d="M4 25Q8 22 8 15A8 8 0 0 1 24 15Q24 21 28 25Z" fill="#F3BC51" stroke="#B56D23" stroke-width="1.3"/>' +
  '<path d="M12 12Q10 15 11 19M6 24H25" stroke="#FFF1B3" stroke-width="2" fill="none" stroke-linecap="round"/>' +
  '<path d="M16 6Q3 -3 6 8Q7 12 16 8Q25 12 26 8Q29 -3 16 6" fill="#DD3549"/><circle cx="16" cy="7" r="3" fill="#FF6B73"/>');

export function ChristmasTitleCharm() {
  return (
    <Image accessible={false} src={titleBell} style={{ width: 17, height: 17, flexShrink: 0, pointerEvents: 'none' }} />
  );
}

// Full-width architectural fairy-light garland draping smoothly under the sidebar topbar.
function buildGarlandLayer(dark: boolean, phase: 'a' | 'b'): string {
  const wire = dark ? '#7E766A' : '#B6ADA0';
  const bulbs = [
    { x: 22, y: 11, color: '#F6CF75', glow: '#FFE39E', group: 'a' },
    { x: 56, y: 15, color: '#E84A5F', glow: '#FF8A9A', group: 'b' },
    { x: 92, y: 12, color: '#FFF5DF', glow: '#FFF9EC', group: 'a' },
    { x: 130, y: 7, color: '#F4C668', glow: '#FFE29C', group: 'b', star: true },
    { x: 168, y: 12, color: '#E84A5F', glow: '#FF8A9A', group: 'a' },
    { x: 204, y: 15, color: '#FFF5DF', glow: '#FFF9EC', group: 'b' },
    { x: 238, y: 11, color: '#F6CF75', glow: '#FFE39E', group: 'a' },
  ];
  const baseWire = phase === 'a'
    ? `<path d="M-2 3Q64 20 130 6Q196 20 262 3" fill="none" stroke="${wire}" stroke-width="0.9" stroke-opacity="${dark ? 0.65 : 0.75}"/>`
    : '';
  const defs = bulbs
    .filter(b => b.group === phase)
    .map((b, idx) => `<radialGradient id="g${phase}${idx}"><stop offset="0%" stop-color="${b.glow}" stop-opacity="${dark ? 0.58 : 0.42}"/><stop offset="100%" stop-color="${b.glow}" stop-opacity="0"/></radialGradient>`)
    .join('');
  const nodes = bulbs
    .filter(b => b.group === phase)
    .map((b, idx) => b.star
      ? `<circle cx="${b.x}" cy="${b.y + 6}" r="10" fill="url(#g${phase}${idx})"/>` +
        `<path stroke="${wire}" stroke-width="0.8" d="M${b.x} ${b.y}v3"/>` +
        `<path fill="${b.color}" d="M${b.x} ${b.y + 1.5}L${b.x + 1.2} ${b.y + 4.8}L${b.x + 4.5} ${b.y + 6}L${b.x + 1.2} ${b.y + 7.2}L${b.x} ${b.y + 10.5}L${b.x - 1.2} ${b.y + 7.2}L${b.x - 4.5} ${b.y + 6}L${b.x - 1.2} ${b.y + 4.8}Z"/>`
      : `<circle cx="${b.x}" cy="${b.y + 5}" r="9.5" fill="url(#g${phase}${idx})"/>` +
        `<path stroke="${wire}" stroke-width="1.2" d="M${b.x} ${b.y - 1}v3"/>` +
        `<ellipse cx="${b.x}" cy="${b.y + 5}" rx="2.3" ry="3.4" fill="${b.color}"/>` +
        `<circle cx="${b.x - 0.6}" cy="${b.y + 3.8}" r="0.8" fill="#FFFFFF" opacity="0.85"/>`)
    .join('');
  return ornamentSvg(260, 36, `<defs>${defs}</defs>${baseWire}${nodes}`, ' preserveAspectRatio="none"');
}

export function DesktopSidebarFairyGarland(props: { active: () => boolean }) {
  const glowA = createAnimatedValue(1), glowB = createAnimatedValue(0.65);
  const pulse = createMotion();
  // 0: gentle breathing, 1: lively party twinkle, 2: steady warm glow.
  const lightMode = signal<0 | 1 | 2>(0);
  effect(() => {
    const mode = lightMode();
    if (!props.active() || reduceMotion() || lifecycle() !== 'active') {
      glowA.set(0.95);
      glowB.set(0.85);
      return;
    }
    if (mode === 2) {
      glowA.set(1);
      glowB.set(1);
      return;
    }
    const fast = mode === 1;
    void glowA.keyframes(fast ? [1, 0.2, 1, 0.25, 1] : [1, 0.45, 0.92, 0.62, 1], { duration: fast ? 1400 : 4200, easing: 'easeInOut', iterations: 'infinite' });
    void glowB.keyframes(fast ? [0.22, 1, 0.2, 1, 0.22] : [0.48, 1, 0.58, 0.96, 0.48], { duration: fast ? 1650 : 5400, easing: 'easeInOut', iterations: 'infinite' });
    return () => { void glowA.stop(); void glowB.stop(); };
  });
  const toggleLights = () => {
    lightMode.set(((lightMode() + 1) % 3) as 0 | 1 | 2);
    if (reduceMotion()) return;
    pulse.stop();
    void pulse.play({ keyframes: [
      { offset: 0, translateY: 0, scale: 1 },
      { offset: 0.3, translateY: 2, scale: 1.03 },
      { offset: 0.7, translateY: -1, scale: 0.99 },
      { offset: 1, translateY: 0, scale: 1 },
    ] }, { duration: 420, easing: 'easeOut' });
  };
  return (
    <View
      testID="desktop-sidebar-garland"
      accessible={false}
      focusable={false}
      onPress={toggleLights}
      style={{ position: 'relative', width: '100%', height: 18, marginTop: -3, marginBottom: -2, flexShrink: 0, pointerEvents: 'auto', ...pulse.style }}
    >
      <View style={{ position: 'absolute', left: 0, right: 0, top: 0, height: 34, opacity: glowA, pointerEvents: 'none' }}>
        <Image accessible={false} src={buildGarlandLayer(desktopPalette().dark, 'a')} style={{ width: '100%', height: 34 }} />
      </View>
      <View style={{ position: 'absolute', left: 0, right: 0, top: 0, height: 34, opacity: glowB, pointerEvents: 'none' }}>
        <Image accessible={false} src={buildGarlandLayer(desktopPalette().dark, 'b')} style={{ width: '100%', height: 34 }} />
      </View>
    </View>
  );
}

// Ambient slow interior snowfall & bottom frost mist inside the sidebar glass card.
function buildSidebarSnowField(dark: boolean, layer: 0 | 1): string {
  const flake = dark ? '#F5F2EC' : '#948E86';
  const gold = dark ? '#F3CA72' : '#C48B2E';
  const items = layer === 0
    ? `<g fill="none" stroke="${flake}" stroke-linecap="round" opacity="0.65">` +
      '<path d="M36 46v10M31.7 48.5l8.6 5M31.7 53.5l8.6-5" stroke-width="1.0"/>' +
      '<path d="M196 172v8M192.5 174l7 4M192.5 178l7-4" stroke-width="0.9"/>' +
      '<path d="M62 338v9M58 340.3l8 4.4M58 344.7l8-4.4" stroke-width="0.95"/>' +
      '<path d="M214 486v10M209.7 488.5l8.6 5M209.7 493.5l8.6-5" stroke-width="1.0"/>' +
      '</g>' +
      `<g fill="${flake}" opacity="0.55"><circle cx="132" cy="84" r="1.4"/><circle cx="24" cy="212" r="1.2"/><circle cx="174" cy="296" r="1.5"/><circle cx="108" cy="430" r="1.3"/><circle cx="44" cy="548" r="1.5"/></g>` +
      `<g fill="${gold}" opacity="0.5"><circle cx="218" cy="112" r="1.3"/><circle cx="88" cy="256" r="1.2"/><circle cx="164" cy="524" r="1.3"/></g>`
    : `<g fill="none" stroke="${flake}" stroke-linecap="round" opacity="0.55">` +
      '<path d="M158 102v8M154.5 104l7 4M154.5 108l7-4" stroke-width="0.85"/>' +
      '<path d="M44 268v7M41 269.8l6 3.4M41 273.2l6-3.4" stroke-width="0.85"/>' +
      '<path d="M184 398v9M180 400.3l8 4.4M180 404.7l8-4.4" stroke-width="0.9"/>' +
      '</g>' +
      `<g fill="${flake}" opacity="0.48"><circle cx="82" cy="36" r="1.2"/><circle cx="222" cy="224" r="1.4"/><circle cx="122" cy="346" r="1.2"/><circle cx="28" cy="462" r="1.4"/><circle cx="146" cy="568" r="1.3"/></g>`;
  return ornamentSvg(250, 600, items, ' preserveAspectRatio="xMidYMin slice"');
}

const sidebarBottomSnowMist = ornamentSvg(260, 48,
  '<defs><linearGradient id="bm" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#FFFFFF" stop-opacity="0"/><stop offset="100%" stop-color="#F7F4EE" stop-opacity="0.16"/></linearGradient></defs>' +
  '<path fill="url(#bm)" d="M0 24Q56 10 128 20Q200 28 260 12V48H0Z"/>',
  ' preserveAspectRatio="none"');

export function DesktopSidebarSnowfall(props: { active: () => boolean }) {
  const driftA = createMotion(), driftB = createMotion();
  const moving = () => props.active() && lifecycle() === 'active' && !reduceMotion();
  effect(() => {
    if (!moving()) return;
    void driftA.play({ keyframes: [
      { translateX: -3, translateY: -24, opacity: 0 },
      { translateX: 4, translateY: 4, opacity: 0.48 },
      { translateX: -2, translateY: 32, opacity: 0.42 },
      { translateX: 3, translateY: 56, opacity: 0 },
    ] }, { iterations: 'infinite', duration: 11000, easing: 'linear' });
    void driftB.play({ keyframes: [
      { translateX: 4, translateY: -20, opacity: 0 },
      { translateX: -3, translateY: 12, opacity: 0.38 },
      { translateX: 2, translateY: 42, opacity: 0.34 },
      { translateX: -4, translateY: 68, opacity: 0 },
    ] }, { iterations: 'infinite', duration: 15000, easing: 'linear' });
    return () => { driftA.stop(); driftB.stop(); };
  });
  return (
    <View accessible={false} accessibilityElementsHidden style={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, overflow: 'hidden', pointerEvents: 'none', zIndex: 0 }}>
      <View style={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, ...(moving() ? driftA.style : { opacity: 0.28 }) }}>
        <Image accessible={false} src={buildSidebarSnowField(desktopPalette().dark, 0)} style={{ width: '100%', height: '100%' }} />
      </View>
      <View style={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, ...(moving() ? driftB.style : { opacity: 0.2 }) }}>
        <Image accessible={false} src={buildSidebarSnowField(desktopPalette().dark, 1)} style={{ width: '100%', height: '100%' }} />
      </View>
      <Image accessible={false} src={sidebarBottomSnowMist} style={{ position: 'absolute', left: 0, right: 0, bottom: 0, width: '100%', height: 48 }} />
    </View>
  );
}

// Cozy bottom-right miniature snowscape diorama (antique candle lantern + crimson gift + white porcelain deer).
const lanternHalo = ornamentSvg(36, 36,
  '<defs><radialGradient id="lh"><stop offset="0%" stop-color="#FFE7A0" stop-opacity="0.72"/><stop offset="45%" stop-color="#F2B449" stop-opacity="0.28"/><stop offset="100%" stop-color="#F2B449" stop-opacity="0"/></radialGradient></defs>' +
  '<circle cx="18" cy="18" r="17" fill="url(#lh)"/>');

export function DesktopSidebarFooterDiorama(props: { active: () => boolean }) {
  const flicker = createAnimatedValue(0.85), sparkle = createMotion();
  const hop = createMotion(), flare = createMotion({ initial: { opacity: 0, scale: 0.5 } });
  const moving = () => props.active() && lifecycle() === 'active' && !reduceMotion();
  effect(() => {
    if (!moving()) { flicker.set(0.75); return; }
    void flicker.keyframes([0.65, 1, 0.78, 0.96, 0.65], { duration: 3100, easing: 'easeInOut', iterations: 'infinite' });
    void sparkle.play({ keyframes: [
      { translateY: 2, opacity: 0, scale: 0.5 },
      { translateY: -4, opacity: 0.95, scale: 1 },
      { translateY: -9, opacity: 0, scale: 0.4 },
    ] }, { iterations: 'infinite', duration: 3600, easing: 'easeInOut' });
    return () => { void flicker.stop(); sparkle.stop(); hop.stop(); flare.stop(); };
  });
  const tapDiorama = () => {
    if (reduceMotion()) return;
    hop.stop();
    flare.stop();
    void hop.play({ keyframes: [
      { offset: 0, translateY: 0, scale: 1, rotate: 0 },
      { offset: 0.28, translateY: -6, scale: 1.08, rotate: -3 },
      { offset: 0.62, translateY: 1, scale: 0.98, rotate: 2 },
      { offset: 1, translateY: 0, scale: 1, rotate: 0 },
    ] }, { duration: 540, easing: 'easeOut' });
    void flare.play({ keyframes: [
      { offset: 0, scale: 0.45, translateY: 6, opacity: 0 },
      { offset: 0.25, scale: 1.05, translateY: -6, opacity: 1 },
      { offset: 1, scale: 1.28, translateY: -22, opacity: 0 },
    ] }, { duration: 920, easing: 'easeOut' });
  };
  return (
    <View
      testID="desktop-sidebar-footer-diorama"
      accessible={false}
      focusable={false}
      onPress={tapDiorama}
      style={{ position: 'absolute', right: 8, bottom: 2, width: 88, height: 49, pointerEvents: 'auto', zIndex: 1, ...hop.style }}
    >
      <View style={{ position: 'absolute', left: 3, top: 6, width: 30, height: 30, opacity: flicker, pointerEvents: 'none' }}>
        <Image accessible={false} src={lanternHalo} style={{ width: 30, height: 30 }} />
      </View>
      <Image accessible={false} src={sidebarLantern} style={{ width: 88, height: 49, pointerEvents: 'none' }} />
      <View style={{ position: 'absolute', left: 2, top: -18, width: 84, height: 42, pointerEvents: 'none', ...flare.style }}>
        <Image accessible={false} src={bellSparkleBurst} style={{ width: 84, height: 42 }} />
      </View>
      <If when={moving()}>
        <View style={{ position: 'absolute', left: 28, top: 4, pointerEvents: 'none', ...sparkle.style }}>
          <Image accessible={false} src={glint} style={{ width: 8, height: 8 }} />
        </View>
      </If>
    </View>
  );
}

function BeadLayer(props: { active: () => boolean; layer: 0 | 1 | 2; quiet: boolean }) {
  const motion = createMotion();
  const moving = () => props.active() && lifecycle() === 'active' && !reduceMotion();
  const strength = () => props.quiet ? 0.115 : 0.22;
  effect(() => {
    if (!moving()) return;
    const dy = props.layer === 0 ? 6 : props.layer === 1 ? -7 : 5;
    const dx = props.layer === 0 ? 3 : props.layer === 1 ? -3 : 4;
    const duration = props.layer === 0 ? 8400 : props.layer === 1 ? 11400 : 13800;
    void motion.play({ keyframes: [
      { translateX: 0, translateY: 0, opacity: strength() * 0.65 },
      { translateX: dx, translateY: dy, opacity: strength() },
      { translateX: 0, translateY: 0, opacity: strength() * 0.65 },
    ] }, { iterations: 'infinite', duration, easing: 'easeInOut' });
    return () => motion.stop();
  });
  return (
    <View style={{ position: 'absolute', width: '100%', height: '100%', pointerEvents: 'none',
      ...(moving() ? motion.style : { opacity: strength() * 0.8 }) }}>
      <If when={props.layer === 0}>
        <View style={{ position: 'absolute', left: '4%', top: '13%' }}><ChristmasBeads name="snow" size={50} /></View>
        <View style={{ position: 'absolute', right: '14%', top: '9%' }}><ChristmasBeads name="cane" size={40} /></View>
        <View style={{ position: 'absolute', right: '5%', top: '53%' }}><ChristmasBeads name="gift" size={44} /></View>
        <View style={{ position: 'absolute', left: '25%', bottom: '15%' }}><ChristmasBeads name="star" size={34} /></View>
      </If>
      <If when={props.layer === 1}>
        <View style={{ position: 'absolute', left: '33%', top: '8%' }}><ChristmasBeads name="bauble" size={34} /></View>
        <View style={{ position: 'absolute', left: '12%', top: '44%' }}><ChristmasBeads name="mitten" size={40} /></View>
        <View style={{ position: 'absolute', right: '7%', top: '27%' }}><ChristmasBeads name="snowman" size={38} /></View>
      </If>
      <If when={props.layer === 2}>
        <View style={{ position: 'absolute', left: '4%', bottom: '22%' }}><ChristmasBeads name="stocking" size={36} /></View>
        <View style={{ position: 'absolute', right: '26%', bottom: '20%' }}><ChristmasBeads name="ginger" size={42} /></View>
        <View style={{ position: 'absolute', left: '58%', top: '31%' }}><ChristmasBeads name="cocoa" size={36} /></View>
      </If>
    </View>
  );
}

export function ChristmasBackdrop(props: { active: () => boolean; quiet?: boolean }) {
  return (
    <View accessible={false} accessibilityElementsHidden style={{ position: 'absolute', top: 0, left: 0, width: '100%', height: '100%', overflow: 'hidden', pointerEvents: 'none' }}>
      <BeadLayer active={props.active} layer={0} quiet={!!props.quiet} />
      <BeadLayer active={props.active} layer={1} quiet={!!props.quiet} />
      <BeadLayer active={props.active} layer={2} quiet={!!props.quiet} />
    </View>
  );
}

function serializeSvgElement(
  tag: string,
  props: Record<string, string | number>,
  colorMap: Readonly<Record<string, string>>,
): string {
  const attrs = Object.entries(props)
    .map(([name, value]) => {
      const attrName = name.replace(/[A-Z]/g, ch => `-${ch.toLowerCase()}`);
      const attrValue = typeof value === 'string' ? (colorMap[value] ?? value) : String(value);
      return `${attrName}="${attrValue}"`;
    })
    .join(' ');
  return `<${tag} ${attrs}/>`;
}

/**
 * Serializes Electron's shared `filePreviewUnavailableArtwork` SVG geometry
 * using the active desktop theme palette.
 */
function buildDesktopFilePreviewUnavailableArtworkUri(
  palette: Pick<DesktopPalette, 'mutedForeground' | 'muted' | 'card' | 'border' | 'error'>,
): string {
  const colorMap: Record<string, string> = {
    currentColor: palette.mutedForeground,
    'var(--surface-muted)': palette.muted,
    'var(--surface-elevated)': palette.card,
    'var(--interactive-border)': palette.border,
    'var(--status-error)': palette.error,
  };
  const shapes = filePreviewUnavailableArtwork.map(([tag, props]) =>
    serializeSvgElement(tag, props, colorMap),
  );
  return (
    'data:image/svg+xml,' +
    encodeURIComponent(
      `<svg xmlns="http://www.w3.org/2000/svg" width="240" height="160" viewBox="0 0 240 160" fill="none">${shapes.join('')}</svg>`,
    )
  );
}

/**
 * Serializes Electron's shared `tasksAllDoneArtwork` SVG geometry using the
 * active desktop theme palette and cutout surface color.
 */
function buildDesktopTasksAllDoneArtworkUri(
  palette: Pick<DesktopPalette, 'mutedForeground' | 'sidebar' | 'background'>,
  cutoutColor?: string,
): string {
  const fg = palette.mutedForeground;
  const bg = cutoutColor ?? palette.sidebar ?? palette.background;
  const colorMap = { currentColor: fg };
  const paperShapes = tasksAllDoneArtwork.paper
    .map(([tag, props]) => serializeSvgElement(tag, props, colorMap))
    .join('');
  const accentShapes = tasksAllDoneArtwork.accents
    .map(([tag, props]) => serializeSvgElement(tag, props, colorMap))
    .join('');
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${tasksAllDoneArtwork.size}" height="${tasksAllDoneArtwork.size}" viewBox="0 0 ${tasksAllDoneArtwork.size} ${tasksAllDoneArtwork.size}" fill="none" stroke="${fg}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">` +
    serializeSvgElement('circle', tasksAllDoneArtwork.backdrop, colorMap) +
    `<g transform="${tasksAllDoneArtwork.paperTransform}">${paperShapes}</g>` +
    serializeSvgElement('circle', tasksAllDoneArtwork.seal, colorMap) +
    serializeSvgElement('path', { ...tasksAllDoneArtwork.check, stroke: bg }, colorMap) +
    accentShapes +
    '</svg>';
  return 'data:image/svg+xml,' + encodeURIComponent(svg);
}

/**
 * Folded-document outline matching Electron's `GuiPreviewLoading.tsx` (80×80).
 * Animated content lines are layered natively on top so pulsing works without
 * relying on CSS/SMIL animations inside static SVG image decoding.
 */
function buildDesktopGuiPreviewDocumentSvgUri(strokeColor: string): string {
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="80" height="80" viewBox="0 0 80 80" fill="none">` +
    `<path d="M23 9h23l13 13v43a6 6 0 0 1-6 6H23a6 6 0 0 1-6-6V15a6 6 0 0 1 6-6Z" stroke="${strokeColor}" stroke-width="1.5" opacity="0.45"/>` +
    `<path d="M46 9v10a3 3 0 0 0 3 3h10" stroke="${strokeColor}" stroke-width="1.5" opacity="0.45"/>` +
    '</svg>';
  return 'data:image/svg+xml,' + encodeURIComponent(svg);
}

/**
 * Decorative concentric microphone ring SVG matching Electron's `DictationTestDialog.tsx` (144×144).
 */
export function buildDesktopDictationRingArtworkUri(options: {
  stroke: string;
  accent: string;
  recording: boolean;
}): string {
  const arcColor = options.recording ? options.accent : options.stroke;
  const arcOpacity = options.recording ? '0.5' : '0.18';
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="144" height="144" viewBox="0 0 144 144" fill="none">` +
    `<circle cx="72" cy="72" r="68" stroke="${options.stroke}" stroke-width="0.75" opacity="0.12"/>` +
    `<circle cx="72" cy="72" r="59" stroke="${arcColor}" stroke-width="0.75" stroke-dasharray="24 161.35" stroke-linecap="round" transform="rotate(-102 72 72)" opacity="${arcOpacity}"/>` +
    '</svg>';
  return 'data:image/svg+xml,' + encodeURIComponent(svg);
}

/**
 * Illustrated client-to-host connection bridge SVG (240×160) shared by global
 * connecting/loading states across Desktop Chat, Sidebar, and Pickers.
 * Animated signal beads are layered natively on top via `createAnimatedValue`
 * so motion runs at 60fps and respects `reduceMotion()`.
 */
export function buildDesktopConnectingArtworkUri(
  palette: Pick<DesktopPalette, 'mutedForeground' | 'muted' | 'card' | 'border' | 'primary'>,
): string {
  const fg = palette.mutedForeground;
  const muted = palette.muted;
  const card = palette.card;
  const border = palette.border;
  const accent = palette.primary;
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="240" height="160" viewBox="0 0 240 160" fill="none">` +
    `<circle cx="120" cy="82" r="56" fill="${muted}" opacity="0.78"/>` +
    `<circle cx="120" cy="82" r="68" stroke="${fg}" stroke-opacity="0.1" stroke-width="1.25" stroke-dasharray="4 6"/>` +
    // Left node: local client window card
    `<rect x="24" y="48" width="68" height="58" rx="12" fill="${card}" stroke="${border}" stroke-width="1.75"/>` +
    `<rect x="31" y="55" width="54" height="44" rx="7" stroke="${fg}" stroke-opacity="0.22" stroke-width="1.25" stroke-dasharray="3 4"/>` +
    `<circle cx="40" cy="64" r="2.2" fill="${fg}" opacity="0.28"/>` +
    `<circle cx="48" cy="64" r="2.2" fill="${fg}" opacity="0.2"/>` +
    `<rect x="38" y="74" width="34" height="5" rx="2.5" fill="${fg}" opacity="0.2"/>` +
    `<rect x="38" y="84" width="24" height="5" rx="2.5" fill="${fg}" opacity="0.13"/>` +
    // Right node: remote / host server stack
    `<rect x="148" y="42" width="68" height="30" rx="10" fill="${card}" stroke="${border}" stroke-width="1.75"/>` +
    `<circle cx="161" cy="57" r="3.5" fill="${accent}" opacity="0.45"/>` +
    `<rect x="171" y="54.5" width="32" height="5" rx="2.5" fill="${fg}" opacity="0.22"/>` +
    `<rect x="148" y="80" width="68" height="30" rx="10" fill="${card}" stroke="${border}" stroke-width="1.75"/>` +
    `<circle cx="161" cy="95" r="3.5" fill="${fg}" opacity="0.24"/>` +
    `<rect x="171" y="92.5" width="26" height="5" rx="2.5" fill="${fg}" opacity="0.16"/>` +
    // Curved dashed link bridge
    `<path d="M94 77Q120 62 146 77" stroke="${fg}" stroke-opacity="0.3" stroke-width="1.75" stroke-dasharray="4 5" stroke-linecap="round"/>` +
    // Subtle decorative sparks echoing Electron / ModelPicker empty illustrations
    `<path d="M120 26v8m-4-4h8" stroke="${fg}" stroke-opacity="0.28" stroke-width="1.75" stroke-linecap="round"/>` +
    `<circle cx="52" cy="30" r="2.5" fill="${fg}" opacity="0.2"/>` +
    `<circle cx="192" cy="126" r="3" fill="${fg}" opacity="0.18"/>` +
    '</svg>';
  return 'data:image/svg+xml,' + encodeURIComponent(svg);
}

/**
 * Delicate concentric orbital ring SVG (188×188) framing the centered YuriMark
 * on the global startup / remote-connecting splash screen.
 */
export function buildDesktopStartupConnectingRingUri(
  palette: Pick<DesktopPalette, 'mutedForeground' | 'primary'>,
): string {
  const fg = palette.mutedForeground;
  const accent = palette.primary;
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="188" height="188" viewBox="0 0 188 188" fill="none">` +
    `<circle cx="94" cy="94" r="88" stroke="${fg}" stroke-opacity="0.12" stroke-width="1" stroke-dasharray="4 7"/>` +
    `<circle cx="94" cy="94" r="76" stroke="${fg}" stroke-opacity="0.18" stroke-width="1.25"/>` +
    `<circle cx="94" cy="94" r="76" stroke="${accent}" stroke-opacity="0.45" stroke-width="1.75" stroke-dasharray="34 444" stroke-linecap="round" transform="rotate(-118 94 94)"/>` +
    `<circle cx="170" cy="70" r="2.5" fill="${fg}" opacity="0.28"/>` +
    `<circle cx="24" cy="126" r="2" fill="${fg}" opacity="0.22"/>` +
    '</svg>';
  return 'data:image/svg+xml,' + encodeURIComponent(svg);
}

function createPreviewLinePulse(delayMs: number) {
  const opacity = createAnimatedValue(0.65);
  effect(() => {
    if (reduceMotion() || lifecycle() !== 'active') {
      opacity.set(0.65);
      return;
    }
    opacity.set(0.25);
    void opacity.keyframes([0.25, 1, 1, 0.25], {
      duration: 1800,
      delay: delayMs,
      easing: 'easeInOut',
      iterations: 'infinite',
    });
    return () => {
      void opacity.stop();
    };
  });
  return opacity;
}

/**
 * Clean Git working-tree illustration SVG (120×120): a calm repository card
 * with a settled commit-branch graph and an emerald-accented check seal,
 * matching Yuri's geometric line-art aesthetic across light and dark themes.
 */
export function buildDesktopGitCleanArtworkUri(
  palette: Pick<DesktopPalette, 'mutedForeground' | 'card' | 'border' | 'success'>,
): string {
  const fg = palette.mutedForeground;
  const card = palette.card;
  const border = palette.border;
  const success = palette.success;
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="120" height="120" viewBox="0 0 120 120" fill="none">` +
    // Soft ambient backdrop & delicate dashed orbital halo
    `<circle cx="60" cy="60" r="44" fill="${fg}" fill-opacity="0.06"/>` +
    `<circle cx="60" cy="60" r="51" stroke="${fg}" stroke-opacity="0.11" stroke-width="1" stroke-dasharray="3 5"/>` +
    // Slightly tilted repository card with minimalist Git branch/merge graph
    `<g transform="rotate(-4 56 58)">` +
    `<rect x="28" y="26" width="56" height="64" rx="10" fill="${card}" fill-opacity="0.92" stroke="${border}" stroke-width="1.5"/>` +
    `<path d="M44 41v34" stroke="${fg}" stroke-opacity="0.45" stroke-width="1.8" stroke-linecap="round"/>` +
    `<path d="M64 49c0 9-20 7-20 17" stroke="${fg}" stroke-opacity="0.4" stroke-width="1.8" stroke-linecap="round"/>` +
    `<circle cx="44" cy="41" r="4" fill="${card}" stroke="${fg}" stroke-opacity="0.7" stroke-width="1.8"/>` +
    `<circle cx="44" cy="75" r="4" fill="${card}" stroke="${fg}" stroke-opacity="0.55" stroke-width="1.8"/>` +
    `<circle cx="64" cy="49" r="3.6" fill="${card}" stroke="${fg}" stroke-opacity="0.6" stroke-width="1.8"/>` +
    `<path d="M55 72h16" stroke="${fg}" stroke-opacity="0.26" stroke-width="1.8" stroke-linecap="round"/>` +
    `<path d="M55 78h11" stroke="${fg}" stroke-opacity="0.18" stroke-width="1.8" stroke-linecap="round"/>` +
    `</g>` +
    // Bottom-right clean check seal badge
    `<circle cx="82" cy="80" r="19" fill="${success}" fill-opacity="0.08"/>` +
    `<circle cx="82" cy="80" r="15" fill="${card}" stroke="${success}" stroke-opacity="0.48" stroke-width="1.5"/>` +
    `<path d="M75.5 80.5l4.2 4.2 8.8-9.2" stroke="${success}" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"/>` +
    // Delicate sparkle & dot accents echoing tasksAllDoneArtwork
    `<path d="M21 31q0 4.5-4.5 4.5q4.5 0 4.5 4.5q0-4.5 4.5-4.5q-4.5 0-4.5-4.5z" fill="${fg}" fill-opacity="0.5"/>` +
    `<path d="M97 26q0 3.2-3.2 3.2q3.2 0 3.2 3.2q0-3.2 3.2-3.2q-3.2 0-3.2-3.2z" fill="${fg}" fill-opacity="0.38"/>` +
    `<circle cx="16" cy="72" r="2" fill="${fg}" fill-opacity="0.32"/>` +
    `<circle cx="104" cy="54" r="1.8" fill="${fg}" fill-opacity="0.28"/>` +
    '</svg>';
  return 'data:image/svg+xml,' + encodeURIComponent(svg);
}

/**
 * Centered clean-working-tree empty state with Git branch-check SVG illustration,
 * primary heading, and descriptive subtitle. Shared by Git sidebar, Changes sheet,
 * and Diff workbench empty views.
 */
export function DesktopGitCleanEmpty(props: {
  testID?: string;
  artworkTestID?: string;
  title?: string;
  description?: string;
  compact?: boolean;
  size?: number;
  palette?: Pick<DesktopPalette, 'foreground' | 'mutedForeground' | 'card' | 'border' | 'success'>;
  style?: ViewStyle;
}) {
  const p = () => props.palette ?? desktopPalette();
  const compact = () => props.compact === true;
  const dim = () => props.size ?? (compact() ? 92 : 108);
  const titleText = () => props.title ?? t('gitView.empty.cleanTitle');
  const descText = () => props.description ?? t('gitView.empty.cleanDescription');
  return (
    <View
      testID={props.testID ?? 'git-clean-empty-state'}
      style={{
        flex: 1,
        alignItems: 'center',
        justifyContent: 'center',
        paddingHorizontal: compact() ? 20 : 28,
        paddingTop: compact() ? 20 : 28,
        paddingBottom: compact() ? 40 : 48,
        ...props.style,
      }}
    >
      <View style={{ width: '100%', maxWidth: compact() ? 220 : 280, alignItems: 'center' }}>
        <Image
          testID={props.artworkTestID ?? 'git-clean-empty-artwork'}
          accessible={false}
          src={buildDesktopGitCleanArtworkUri(p())}
          style={{ width: dim(), height: dim() }}
        />
        <Text
          style={{
            marginTop: compact() ? 10 : 14,
            fontSize: compact() ? 13 : 14,
            lineHeight: compact() ? 18 : 20,
            fontWeight: '600',
            color: p().foreground,
            textAlign: 'center',
          }}
        >
          {titleText()}
        </Text>
        <If when={!!descText()}>
          <Text
            style={{
              marginTop: 5,
              fontSize: 12,
              lineHeight: 17,
              color: p().mutedForeground,
              textAlign: 'center',
            }}
          >
            {descText()}
          </Text>
        </If>
      </View>
    </View>
  );
}

/**
 * Electron `SidebarTaskList` empty-tasks illustration (`size-20` clipboard with check seal).
 */
export function DesktopTasksAllDoneEmpty(props: {
  testID?: string;
  artworkTestID?: string;
  message?: string;
  surfaceColor?: string;
  size?: number;
}) {
  const p = () => desktopPalette();
  const dim = () => props.size ?? 80;
  return (
    <View
      testID={props.testID ?? 'desktop-sidebar-tasks-empty'}
      style={{
        paddingTop: 24,
        paddingBottom: 8,
        paddingHorizontal: 12,
        alignItems: 'center',
        gap: 4,
      }}
    >
      <Image
        testID={props.artworkTestID ?? 'desktop-tasks-all-done-artwork'}
        accessible={false}
        src={p().composerHolly ? sidebarLantern : buildDesktopTasksAllDoneArtworkUri(p(), props.surfaceColor ?? p().sidebar)}
        style={p().composerHolly ? { width: 120, height: 67 } : { width: dim(), height: dim() }}
      />
      <Text
        style={{
          fontSize: 12,
          lineHeight: 16,
          color: p().mutedForeground,
          textAlign: 'center',
        }}
      >
        {props.message ?? t('sessions.sidebar.task.empty')}
      </Text>
    </View>
  );
}

/**
 * Serializes the shared `fileNonPreviewableArtwork` SVG geometry (160×132)
 * using the active desktop theme palette.
 */
export function buildDesktopFileNonPreviewableArtworkUri(
  palette: Pick<DesktopPalette, 'foreground' | 'mutedForeground' | 'muted' | 'card' | 'border'>,
  badge: FileNonPreviewableBadge = 'external',
): string {
  const colorMap: Record<string, string> = {
    currentColor: palette.mutedForeground,
    'var(--surface-foreground)': palette.foreground,
    'var(--surface-muted)': palette.muted,
    'var(--surface-elevated)': palette.card,
    'var(--interactive-border)': palette.border,
  };
  const render = (items: ReadonlyArray<readonly [string, Record<string, string | number>]>) =>
    items.map(([tag, props]) => serializeSvgElement(tag, props, colorMap)).join('');
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${fileNonPreviewableArtwork.width}" height="${fileNonPreviewableArtwork.height}" viewBox="0 0 ${fileNonPreviewableArtwork.width} ${fileNonPreviewableArtwork.height}" fill="none">` +
    render(fileNonPreviewableArtwork.backdrop) +
    `<g transform="${fileNonPreviewableArtwork.backCardTransform}">${render(fileNonPreviewableArtwork.backCard)}</g>` +
    `<g transform="${fileNonPreviewableArtwork.frontCardTransform}">${render(fileNonPreviewableArtwork.frontCard)}</g>` +
    render(fileNonPreviewableArtwork.seal) +
    render(fileNonPreviewableArtwork.badges[badge]) +
    render(fileNonPreviewableArtwork.accents) +
    '</svg>';
  return 'data:image/svg+xml,' + encodeURIComponent(svg);
}

/**
 * Centered non-previewable file state with geometric SVG illustration,
 * filename title, plain-language description, and up to three desktop actions.
 */
export function DesktopFileNonPreviewable(props: {
  testID?: string;
  artworkTestID?: string;
  badge?: FileNonPreviewableBadge;
  title?: string;
  description?: string;
  primaryLabel?: string;
  primaryTestID?: string;
  primaryDisabled?: boolean;
  onPrimary?: () => void;
  secondaryLabel?: string;
  secondaryTestID?: string;
  secondaryDisabled?: boolean;
  onSecondary?: () => void;
  tertiaryLabel?: string;
  tertiaryTestID?: string;
  tertiaryDisabled?: boolean;
  onTertiary?: () => void;
  style?: ViewStyle;
}) {
  const p = () => desktopPalette();
  const hasActions = () =>
    Boolean(
      (props.onPrimary && props.primaryLabel) ||
        (props.onSecondary && props.secondaryLabel) ||
        (props.onTertiary && props.tertiaryLabel),
    );
  return (
    <View
      testID={props.testID}
      style={{
        flex: 1,
        alignItems: 'center',
        justifyContent: 'center',
        paddingHorizontal: 28,
        paddingVertical: 24,
        ...props.style,
      }}
    >
      <View style={{ width: '100%', maxWidth: 368, alignItems: 'center' }}>
        <Image
          testID={props.artworkTestID ?? 'file-non-previewable-artwork'}
          accessible={false}
          src={buildDesktopFileNonPreviewableArtworkUri(p(), props.badge ?? 'external')}
          style={{ width: 128, height: 106 }}
        />
        <If when={!!props.title}>
          <Text
            style={{
              marginTop: 14,
              fontSize: 14,
              lineHeight: 20,
              fontWeight: '600',
              color: p().foreground,
              textAlign: 'center',
              numberOfLines: 1,
              textOverflow: 'ellipsis-middle',
              maxWidth: 320,
            }}
          >
            {props.title}
          </Text>
        </If>
        <Text
          style={{
            marginTop: props.title ? 6 : 14,
            fontSize: 12.5,
            lineHeight: 19,
            color: p().mutedForeground,
            textAlign: 'center',
            maxWidth: 336,
          }}
        >
          {props.description ?? t('filesView.binary.description')}
        </Text>
        <If when={hasActions()}>
          <View
            style={{
              marginTop: 18,
              flexDirection: 'row',
              flexWrap: 'wrap',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 8,
            }}
          >
            <If when={!!props.onPrimary && !!props.primaryLabel}>
              <Button
                testID={props.primaryTestID}
                disabled={props.primaryDisabled}
                style={{
                  ...desktopButtonStyle('solid', 'md'),
                  alignSelf: 'auto',
                  opacity: props.primaryDisabled ? 0.5 : 1,
                }}
                hoverStyle={desktopButtonHoverStyle('solid')}
                activeStyle={DESKTOP_BUTTON_ACTIVE_STYLE}
                onPress={() => {
                  if (!props.primaryDisabled) props.onPrimary?.();
                }}
              >
                <Text style={{ fontSize: 12, fontWeight: '500', color: p().foreground }}>
                  {props.primaryLabel}
                </Text>
              </Button>
            </If>
            <If when={!!props.onSecondary && !!props.secondaryLabel}>
              <Button
                testID={props.secondaryTestID}
                disabled={props.secondaryDisabled}
                style={{
                  ...desktopButtonStyle('secondary', 'md'),
                  alignSelf: 'auto',
                  opacity: props.secondaryDisabled ? 0.5 : 1,
                }}
                hoverStyle={desktopButtonHoverStyle('secondary')}
                activeStyle={DESKTOP_BUTTON_ACTIVE_STYLE}
                onPress={() => {
                  if (!props.secondaryDisabled) props.onSecondary?.();
                }}
              >
                <Text style={{ fontSize: 12, fontWeight: '500', color: p().foreground }}>
                  {props.secondaryLabel}
                </Text>
              </Button>
            </If>
            <If when={!!props.onTertiary && !!props.tertiaryLabel}>
              <Button
                testID={props.tertiaryTestID}
                disabled={props.tertiaryDisabled}
                style={{
                  ...desktopButtonStyle('ghost', 'md'),
                  alignSelf: 'auto',
                  opacity: props.tertiaryDisabled ? 0.5 : 1,
                }}
                hoverStyle={desktopButtonHoverStyle('ghost')}
                activeStyle={DESKTOP_BUTTON_ACTIVE_STYLE}
                onPress={() => {
                  if (!props.tertiaryDisabled) props.onTertiary?.();
                }}
              >
                <Text style={{ fontSize: 12, fontWeight: '500', color: p().mutedForeground }}>
                  {props.tertiaryLabel}
                </Text>
              </Button>
            </If>
          </View>
        </If>
      </View>
    </View>
  );
}

/**
 * Electron `FilePreviewError` + `FilePreviewState` aligned unavailable/error canvas
 * for file previews, image previews, diff errors, GUI plugin failures, and browser errors.
 */
export function DesktopFilePreviewError(props: {
  testID?: string;
  artworkTestID?: string;
  title?: string;
  message?: string;
  error?: boolean;
  onRetry?: () => void;
  retryLabel?: string;
  retryTestID?: string;
  secondaryLabel?: string;
  secondaryTestID?: string;
  onSecondary?: () => void;
  style?: ViewStyle;
}) {
  const p = () => desktopPalette();
  const hasActions = () => Boolean(props.onRetry || (props.onSecondary && props.secondaryLabel));
  return (
    <Scroll
      testID={props.testID}
      style={{ flex: 1, minHeight: 240, ...props.style }}
      contentStyle={{
        flexGrow: 1,
        alignItems: 'center',
        justifyContent: 'center',
        paddingHorizontal: 24,
        paddingVertical: 20,
      }}
    >
      <View style={{ width: '100%', maxWidth: 384, alignItems: 'center' }}>
        <Image
          testID={props.artworkTestID ?? 'file-preview-unavailable-artwork'}
          accessible={false}
          src={buildDesktopFilePreviewUnavailableArtworkUri(p())}
          style={{ width: 120, height: 80 }}
        />
        <Text
          role={props.error === false ? undefined : 'alert'}
          style={{
            marginTop: 20,
            fontSize: 13,
            lineHeight: 18,
            fontWeight: '500',
            color: p().foreground,
            textAlign: 'center',
          }}
        >
          {props.title ?? t('filesView.error.previewUnavailable')}
        </Text>
        <If when={!!props.message}>
          <Text
            style={{
              marginTop: 8,
              fontSize: 12,
              lineHeight: 18,
              color: p().mutedForeground,
              textAlign: 'center',
            }}
          >
            {props.message}
          </Text>
        </If>
        <If when={hasActions()}>
          <View
            style={{
              marginTop: 20,
              flexDirection: 'row',
              flexWrap: 'wrap',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 8,
            }}
          >
            <If when={!!props.onRetry}>
              <Button
                testID={props.retryTestID}
                style={{ ...desktopButtonStyle('solid', 'md'), alignSelf: 'auto' }}
                hoverStyle={desktopButtonHoverStyle('solid')}
                activeStyle={DESKTOP_BUTTON_ACTIVE_STYLE}
                onPress={() => props.onRetry?.()}
              >
                <Text style={{ fontSize: 12, fontWeight: '500', color: p().foreground }}>
                  {props.retryLabel ?? t('contextPanel.preview.actions.retry')}
                </Text>
              </Button>
            </If>
            <If when={!!props.onSecondary && !!props.secondaryLabel}>
              <Button
                testID={props.secondaryTestID}
                style={{ ...desktopButtonStyle('secondary', 'md'), alignSelf: 'auto' }}
                hoverStyle={desktopButtonHoverStyle('secondary')}
                activeStyle={DESKTOP_BUTTON_ACTIVE_STYLE}
                onPress={() => props.onSecondary?.()}
              >
                <Text style={{ fontSize: 12, fontWeight: '500', color: p().foreground }}>
                  {props.secondaryLabel}
                </Text>
              </Button>
            </If>
          </View>
        </If>
      </View>
    </Scroll>
  );
}

/**
 * Electron `GuiPreviewLoading` + `FilePreviewState` aligned folded-document
 * loading state with 3 staggered pulsing lines and optional "View source" action.
 */
export function DesktopGuiPreviewLoading(props: {
  testID?: string;
  artworkTestID?: string;
  onViewSource?: () => void;
  viewSourceTestID?: string;
  style?: ViewStyle;
}) {
  const p = () => desktopPalette();
  const line1 = createPreviewLinePulse(0);
  const line2 = createPreviewLinePulse(200);
  const line3 = createPreviewLinePulse(400);

  return (
    <View
      testID={props.testID}
      style={{
        flex: 1,
        minHeight: 240,
        alignItems: 'center',
        justifyContent: 'center',
        paddingHorizontal: 24,
        paddingVertical: 20,
        ...props.style,
      }}
    >
      <View style={{ width: '100%', maxWidth: 384, alignItems: 'center' }}>
        <View
          testID={props.artworkTestID ?? 'desktop-gui-preview-loading-artwork'}
          accessible={false}
          style={{ width: 80, height: 80, position: 'relative' }}
        >
          <Image
            accessible={false}
            src={buildDesktopGuiPreviewDocumentSvgUri(p().mutedForeground)}
            style={{ width: 80, height: 80 }}
          />
          <View
            style={{
              position: 'absolute',
              top: 33.5,
              left: 26.5,
              width: 23,
              height: 3,
              borderRadius: 1.5,
              backgroundColor: p().mutedForeground,
              opacity: line1,
            }}
          />
          <View
            style={{
              position: 'absolute',
              top: 43.5,
              left: 26.5,
              width: 23,
              height: 3,
              borderRadius: 1.5,
              backgroundColor: p().mutedForeground,
              opacity: line2,
            }}
          />
          <View
            style={{
              position: 'absolute',
              top: 53.5,
              left: 26.5,
              width: 15,
              height: 3,
              borderRadius: 1.5,
              backgroundColor: p().mutedForeground,
              opacity: line3,
            }}
          />
        </View>
        <View style={{ marginTop: 20, alignItems: 'center', gap: 6 }}>
          <Text
            style={{
              fontSize: 13,
              lineHeight: 18,
              fontWeight: '500',
              color: p().foreground,
              textAlign: 'center',
            }}
          >
            {t('guiPlugins.preview.loadingTitle')}
          </Text>
          <Text
            style={{
              fontSize: 12,
              lineHeight: 18,
              color: p().mutedForeground,
              textAlign: 'center',
            }}
          >
            {t('guiPlugins.preview.loadingDescription')}
          </Text>
        </View>
        <If when={!!props.onViewSource}>
          <Button
            testID={props.viewSourceTestID ?? 'desktop-gui-preview-view-source'}
            style={{ ...desktopButtonStyle('ghost', 'md'), alignSelf: 'auto', marginTop: 16 }}
            hoverStyle={desktopButtonHoverStyle('ghost')}
            activeStyle={DESKTOP_BUTTON_ACTIVE_STYLE}
            onPress={() => props.onViewSource?.()}
          >
            <Text style={{ fontSize: 12, fontWeight: '500', color: p().mutedForeground }}>
              {t('guiPlugins.preview.viewSource')}
            </Text>
          </Button>
        </If>
      </View>
    </View>
  );
}

/**
 * Electron `ChatEmptyState` aligned centered 140×140 Yuri watermark (opacity 0.2)
 * for empty chat sessions and unreachable host error notices.
 */
export function DesktopChatEmptyState(props: {
  testID?: string;
  logoTestID?: string;
  bottomInset?: number;
  rightReserve?: number;
  errorTitle?: string;
  errorMessage?: string;
}) {
  const p = () => desktopPalette();
  return (
    <View
      testID={props.testID ?? 'desktop-chat-empty-state'}
      style={{
        position: 'absolute',
        top: 0,
        left: 0,
        right: props.rightReserve ?? 0,
        bottom: 0,
        alignItems: 'center',
        justifyContent: 'center',
        paddingHorizontal: 24,
        paddingBottom: (props.bottomInset ?? 0) + 24,
        gap: 24,
        pointerEvents: 'box-none',
      }}
    >
      <YuriMark
        pixelSize={140}
        opacity={0.2}
        dark={p().dark}
        decorative
        testID={props.logoTestID ?? 'desktop-chat-empty-logo'}
      />
      <If
        when={!!props.errorTitle}
        else={() => (
          <Text style={{ fontSize: 14, lineHeight: 20, color: p().mutedForeground, textAlign: 'center' }}>
            {t('chat.emptyState.startNewChat')}
          </Text>
        )}
      >
        <View style={{ maxWidth: 420, alignItems: 'center', gap: 8 }}>
          <Text role="alert" style={{ fontSize: 14, lineHeight: 20, fontWeight: '500', color: p().error, textAlign: 'center' }}>
            {props.errorTitle}
          </Text>
          <If when={!!props.errorMessage}>
            <Text style={{ fontSize: 12, lineHeight: 18, color: p().mutedForeground, textAlign: 'center' }}>
              {props.errorMessage}
            </Text>
          </If>
        </View>
      </If>
    </View>
  );
}

/**
 * Global illustrated connecting / initial-loading state shared across Desktop
 * Chat, Sidebar, and Pickers. Renders a theme-adaptive client↔host bridge SVG
 * with 3 staggered native signal pulse beads (respecting `reduceMotion()`).
 */
export function DesktopConnectingState(props: {
  testID?: string;
  artworkTestID?: string;
  title?: string;
  description?: string;
  size?: 'default' | 'compact';
  overlay?: boolean;
  bottomInset?: number;
  rightReserve?: number;
  style?: ViewStyle;
}) {
  const p = () => desktopPalette();
  const compact = () => props.size === 'compact';
  const artW = () => (compact() ? 114 : 150);
  const artH = () => (compact() ? 76 : 100);
  const beadSize = () => (compact() ? 4.5 : 5.5);
  const pulse1 = createPreviewLinePulse(0);
  const pulse2 = createPreviewLinePulse(220);
  const pulse3 = createPreviewLinePulse(440);

  const containerStyle = (): ViewStyle =>
    props.overlay
      ? {
          position: 'absolute',
          top: 0,
          left: 0,
          right: props.rightReserve ?? 0,
          bottom: 0,
          alignItems: 'center',
          justifyContent: 'center',
          paddingHorizontal: 24,
          paddingBottom: (props.bottomInset ?? 0) + 24,
          pointerEvents: 'box-none',
          ...props.style,
        }
      : {
          flex: compact() ? undefined : 1,
          width: '100%',
          alignItems: 'center',
          justifyContent: 'center',
          paddingHorizontal: compact() ? 14 : 24,
          paddingVertical: compact() ? 20 : 28,
          ...props.style,
        };

  return (
    <View testID={props.testID ?? 'desktop-connecting-state'} style={containerStyle()}>
      <View style={{ width: '100%', maxWidth: compact() ? 260 : 340, alignItems: 'center' }}>
        <View
          testID={props.artworkTestID ?? 'desktop-connecting-artwork'}
          accessible={false}
          style={{ width: artW(), height: artH(), position: 'relative' }}
        >
          <Image
            accessible={false}
            src={buildDesktopConnectingArtworkUri(p())}
            style={{ width: artW(), height: artH() }}
          />
          <View
            style={{
              position: 'absolute',
              left: artW() * 0.43 - beadSize() / 2,
              top: artH() * 0.44 - beadSize() / 2,
              width: beadSize(),
              height: beadSize(),
              borderRadius: beadSize() / 2,
              backgroundColor: p().primary,
              opacity: pulse1,
            }}
          />
          <View
            style={{
              position: 'absolute',
              left: artW() * 0.5 - beadSize() / 2,
              top: artH() * 0.415 - beadSize() / 2,
              width: beadSize(),
              height: beadSize(),
              borderRadius: beadSize() / 2,
              backgroundColor: p().primary,
              opacity: pulse2,
            }}
          />
          <View
            style={{
              position: 'absolute',
              left: artW() * 0.57 - beadSize() / 2,
              top: artH() * 0.44 - beadSize() / 2,
              width: beadSize(),
              height: beadSize(),
              borderRadius: beadSize() / 2,
              backgroundColor: p().primary,
              opacity: pulse3,
            }}
          />
        </View>
        <Text
          style={{
            marginTop: compact() ? 10 : 16,
            fontSize: compact() ? 12.5 : 13.5,
            lineHeight: compact() ? 17 : 19,
            fontWeight: '500',
            color: p().foreground,
            textAlign: 'center',
          }}
        >
          {props.title ?? t('remoteProjects.state.connecting')}
        </Text>
        <If when={!!props.description}>
          <Text
            style={{
              marginTop: 4,
              fontSize: compact() ? 11.5 : 12,
              lineHeight: compact() ? 16 : 18,
              color: p().mutedForeground,
              textAlign: 'center',
            }}
          >
            {props.description}
          </Text>
        </If>
      </View>
    </View>
  );
}
