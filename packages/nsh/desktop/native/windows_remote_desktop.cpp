#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif

#include <winsock2.h>
#include <ws2tcpip.h>
#include <iphlpapi.h>
#include <windows.h>
#include <d3d11.h>
#include <dxgi1_2.h>
#include <mfapi.h>
#include <mfidl.h>
#include <mftransform.h>
#include <mferror.h>
#include <icodecapi.h>
#include <codecapi.h>
#include <wincodec.h>
#include <wrl/client.h>
#include "remote_desktop_caret.h"
#if defined(__x86_64__) || defined(_M_X64) || defined(__SSE2__)
#include <emmintrin.h>
#define YURI_WIN_HAVE_SSE2 1
#endif

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cmath>
#include <cstdint>
#include <cstdlib>
#include <cstring>
#include <cwctype>
#include <mutex>
#include <set>
#include <string>
#include <thread>
#include <vector>

using Microsoft::WRL::ComPtr;

static constexpr size_t YURI_RD_MAX_JPEG_BYTES = 512 * 1024;
static constexpr size_t YURI_RD_MAX_VIDEO_FRAME_BYTES = 1024 * 1024;
static constexpr size_t YURI_RD_MAX_CLIPBOARD_BYTES = 65536;
static constexpr int64_t YURI_RD_STATIC_REFINE_MS = 300;
static constexpr int64_t YURI_RD_STATIC_REFINE_CONGESTED_MS = 500;

static constexpr uint8_t YURI_RD_CODEC_H264 = 0x01;
static constexpr uint8_t YURI_RD_CODEC_JPEG = 0x03;

static constexpr uint8_t YURI_RD_QUALITY_AUTO = 0;
static constexpr uint8_t YURI_RD_QUALITY_HIGH = 1;
static constexpr uint8_t YURI_RD_QUALITY_SAVER = 2;

extern "C" {

typedef void (*YuriRdReadyCb)(
    void *user_data,
    uint32_t width,
    uint32_t height,
    uint32_t logical_width,
    uint32_t logical_height,
    double scale_factor,
    uint8_t codec,
    uint8_t virtual_display
);
typedef void (*YuriRdFrameCb)(void *user_data, const uint8_t *bytes, size_t len);
typedef void (*YuriRdVideoCb)(void *user_data, const uint8_t *bytes, size_t len);
typedef void (*YuriRdEndedCb)(void *user_data, const char *code);

} // extern "C"

// ---- Helpers ----

static std::wstring to_lower_wide(const wchar_t *src) {
    std::wstring out;
    if (!src) return out;
    for (const wchar_t *p = src; *p; ++p) {
        out.push_back(static_cast<wchar_t>(std::towlower(*p)));
    }
    return out;
}

static bool is_virtual_display_adapter_name(const wchar_t *device_string) {
    std::wstring lower = to_lower_wide(device_string);
    return lower.find(L"virtual display") != std::wstring::npos ||
           lower.find(L"iddsampledriver") != std::wstring::npos ||
           lower.find(L"mttvdd") != std::wstring::npos ||
           lower.find(L"parsec virtual") != std::wstring::npos ||
           lower.find(L"indirect display") != std::wstring::npos ||
           lower.find(L"yuri virtual") != std::wstring::npos;
}

static const uint8_t YURI_RD_VDISP_NONE = 0;
static const uint8_t YURI_RD_VDISP_CURTAIN = 1;
static const uint8_t YURI_RD_VDISP_BLACKOUT = 2;
static const uint8_t YURI_RD_VDISP_EXTEND = 3;

struct SavedCcdTopology {
    std::vector<DISPLAYCONFIG_PATH_INFO> paths;
    std::vector<DISPLAYCONFIG_MODE_INFO> modes;
    bool active = false;
};

static std::mutex g_win_topology_mu;
static SavedCcdTopology g_win_saved_topology;

static void restore_ccd_topology_global() {
    SavedCcdTopology snapshot;
    {
        std::lock_guard<std::mutex> lock(g_win_topology_mu);
        if (!g_win_saved_topology.active || g_win_saved_topology.paths.empty()) {
            return;
        }
        snapshot = std::move(g_win_saved_topology);
        g_win_saved_topology = SavedCcdTopology{};
    }
    SetDisplayConfig(
        static_cast<UINT32>(snapshot.paths.size()),
        snapshot.paths.data(),
        static_cast<UINT32>(snapshot.modes.size()),
        snapshot.modes.data(),
        SDC_APPLY | SDC_USE_SUPPLIED_DISPLAY_CONFIG | SDC_ALLOW_CHANGES
    );
}

static bool isolate_virtual_display_ccd(const std::wstring &vdd_device_name) {
    if (vdd_device_name.empty()) return false;

    UINT32 num_paths = 0, num_modes = 0;
    if (GetDisplayConfigBufferSizes(QDC_ONLY_ACTIVE_PATHS, &num_paths, &num_modes) != ERROR_SUCCESS ||
        num_paths <= 1) {
        // Already single-display or unable to query; nothing to isolate.
        return false;
    }

    std::vector<DISPLAYCONFIG_PATH_INFO> paths(num_paths);
    std::vector<DISPLAYCONFIG_MODE_INFO> modes(num_modes);
    if (QueryDisplayConfig(QDC_ONLY_ACTIVE_PATHS, &num_paths, paths.data(), &num_modes, modes.data(), nullptr) != ERROR_SUCCESS) {
        return false;
    }
    paths.resize(num_paths);
    modes.resize(num_modes);

    std::vector<DISPLAYCONFIG_PATH_INFO> vdd_only_paths;
    for (const auto &p : paths) {
        DISPLAYCONFIG_SOURCE_DEVICE_NAME src_name{};
        src_name.header.type = DISPLAYCONFIG_DEVICE_INFO_GET_SOURCE_NAME;
        src_name.header.size = sizeof(src_name);
        src_name.header.adapterId = p.sourceInfo.adapterId;
        src_name.header.id = p.sourceInfo.id;
        if (DisplayConfigGetDeviceInfo(&src_name.header) == ERROR_SUCCESS &&
            vdd_device_name == src_name.viewGdiDeviceName) {
            DISPLAYCONFIG_PATH_INFO kept = p;
            kept.flags |= DISPLAYCONFIG_PATH_ACTIVE;
            vdd_only_paths.push_back(kept);
            break;
        }
    }
    if (vdd_only_paths.empty()) {
        return false;
    }

    // Apply without SDC_SAVE_TO_DATABASE so a crash/reboot never leaves physical monitors disabled.
    LONG res = SetDisplayConfig(
        static_cast<UINT32>(vdd_only_paths.size()),
        vdd_only_paths.data(),
        static_cast<UINT32>(modes.size()),
        modes.data(),
        SDC_APPLY | SDC_USE_SUPPLIED_DISPLAY_CONFIG | SDC_ALLOW_CHANGES
    );
    if (res != ERROR_SUCCESS) {
        return false;
    }

    static std::once_flag atexit_flag;
    std::call_once(atexit_flag, []() { std::atexit(restore_ccd_topology_global); });
    {
        std::lock_guard<std::mutex> lock(g_win_topology_mu);
        g_win_saved_topology.paths = std::move(paths);
        g_win_saved_topology.modes = std::move(modes);
        g_win_saved_topology.active = true;
    }
    return true;
}

struct DisplayTarget {
    std::wstring device_name;
    bool is_virtual = false;
    bool isolated_topology = false;
    bool has_saved_mode = false;
    DEVMODEW saved_mode{};
    RECT rect{0, 0, 1920, 1080};
};

static bool find_virtual_display_device(std::wstring &out_name) {
    DISPLAY_DEVICEW dd{};
    dd.cb = sizeof(dd);
    for (DWORD idx = 0; EnumDisplayDevicesW(nullptr, idx, &dd, 0); ++idx) {
        if ((dd.StateFlags & DISPLAY_DEVICE_ATTACHED_TO_DESKTOP) &&
            is_virtual_display_adapter_name(dd.DeviceString)) {
            out_name = dd.DeviceName;
            return true;
        }
        dd.cb = sizeof(dd);
    }
    return false;
}

static bool find_primary_display_device(std::wstring &out_name) {
    DISPLAY_DEVICEW dd{};
    dd.cb = sizeof(dd);
    for (DWORD idx = 0; EnumDisplayDevicesW(nullptr, idx, &dd, 0); ++idx) {
        if (dd.StateFlags & DISPLAY_DEVICE_PRIMARY_DEVICE) {
            out_name = dd.DeviceName;
            return true;
        }
        dd.cb = sizeof(dd);
    }
    return false;
}

static void refresh_target_rect(DisplayTarget &target) {
    DEVMODEW dm{};
    dm.dmSize = sizeof(dm);
    if (!target.device_name.empty() &&
        EnumDisplaySettingsW(target.device_name.c_str(), ENUM_CURRENT_SETTINGS, &dm)) {
        target.rect.left = dm.dmPosition.x;
        target.rect.top = dm.dmPosition.y;
        target.rect.right = dm.dmPosition.x + static_cast<LONG>(dm.dmPelsWidth);
        target.rect.bottom = dm.dmPosition.y + static_cast<LONG>(dm.dmPelsHeight);
    } else {
        target.rect.left = 0;
        target.rect.top = 0;
        target.rect.right = GetSystemMetrics(SM_CXSCREEN);
        target.rect.bottom = GetSystemMetrics(SM_CYSCREEN);
    }
}

static bool apply_display_mode_if_supported(DisplayTarget &target, uint32_t want_w, uint32_t want_h) {
    if (target.device_name.empty() || want_w < 640 || want_h < 480) return false;
    DEVMODEW best{};
    bool found = false;
    uint64_t best_diff = UINT64_MAX;
    DEVMODEW mode{};
    mode.dmSize = sizeof(mode);
    for (DWORD i = 0; EnumDisplaySettingsW(target.device_name.c_str(), i, &mode); ++i) {
        if (mode.dmBitsPerPel < 24) continue;
        int64_t dw = static_cast<int64_t>(mode.dmPelsWidth) - static_cast<int64_t>(want_w);
        int64_t dh = static_cast<int64_t>(mode.dmPelsHeight) - static_cast<int64_t>(want_h);
        uint64_t diff = static_cast<uint64_t>(dw * dw + dh * dh);
        if (diff == 0 && mode.dmDisplayFrequency >= 60) {
            best = mode;
            found = true;
            break;
        }
        if (diff < best_diff) {
            best_diff = diff;
            best = mode;
            found = true;
        }
        mode.dmSize = sizeof(mode);
    }
    if (!found) return false;
    // Only change display mode if an exact or close match is found on VDD or exact on physical display.
    if (!target.is_virtual && best_diff > 0) return false;
    if (target.has_saved_mode &&
        best.dmPelsWidth == target.saved_mode.dmPelsWidth &&
        best.dmPelsHeight == target.saved_mode.dmPelsHeight) {
        return true;
    }
    best.dmFields = DM_PELSWIDTH | DM_PELSHEIGHT;
    LONG res = ChangeDisplaySettingsExW(target.device_name.c_str(), &best, nullptr, 0, nullptr);
    if (res == DISP_CHANGE_SUCCESSFUL) {
        refresh_target_rect(target);
        return true;
    }
    return false;
}

static void restore_display_mode(DisplayTarget &target) {
    if (!target.has_saved_mode || target.device_name.empty()) return;
    target.saved_mode.dmFields = DM_PELSWIDTH | DM_PELSHEIGHT | DM_BITSPERPEL | DM_DISPLAYFREQUENCY;
    ChangeDisplaySettingsExW(target.device_name.c_str(), &target.saved_mode, nullptr, 0, nullptr);
    target.has_saved_mode = false;
}

static uint32_t fps_for_quality(uint8_t quality) {
    switch (quality) {
        case YURI_RD_QUALITY_HIGH: return 60;
        case YURI_RD_QUALITY_SAVER: return 30;
        default: return 60;
    }
}

static uint32_t bitrate_for_quality(uint8_t quality, uint32_t w, uint32_t h) {
    double pixels = static_cast<double>(w) * static_cast<double>(h);
    double ratio = std::max(0.5, std::min(2.5, pixels / (1920.0 * 1080.0)));
    double base = 10000000.0;
    if (quality == YURI_RD_QUALITY_HIGH) base = 20000000.0;
    else if (quality == YURI_RD_QUALITY_SAVER) base = 2000000.0;
    return static_cast<uint32_t>(std::llround(base * ratio));
}

static void compute_stream_dims(
    uint32_t src_w,
    uint32_t src_h,
    bool use_v2,
    bool zoomed,
    uint32_t max_w,
    uint32_t max_h,
    uint32_t &out_w,
    uint32_t &out_h
) {
    if (src_w == 0 || src_h == 0) {
        out_w = 1280;
        out_h = 720;
        return;
    }
    double cap_w = use_v2 ? (max_w > 0 ? static_cast<double>(max_w) : 2560.0) : (zoomed ? 2560.0 : 1440.0);
    double cap_h = use_v2 ? (max_h > 0 ? static_cast<double>(max_h) : 1440.0) : (zoomed ? 1440.0 : 900.0);
    double scale = std::min(1.0, std::min(cap_w / static_cast<double>(src_w), cap_h / static_cast<double>(src_h)));
    uint32_t w = static_cast<uint32_t>(std::llround(static_cast<double>(src_w) * scale));
    uint32_t h = static_cast<uint32_t>(std::llround(static_cast<double>(src_h) * scale));
    w = std::max<uint32_t>(2, w) & ~1u;
    h = std::max<uint32_t>(2, h) & ~1u;
    if (!use_v2) {
        while (static_cast<uint64_t>(w) * static_cast<uint64_t>(h) > 2560ull * 1440ull && w > 2 && h > 2) {
            w = (w - 2) & ~1u;
            h = (h - 2) & ~1u;
        }
    }
    out_w = w;
    out_h = h;
}

static inline uint8_t yuri_rgb_to_y(int r, int g, int b) {
    return static_cast<uint8_t>(((66 * r + 129 * g + 25 * b + 128) >> 8) + 16);
}
static inline uint8_t yuri_rgb_to_u(int r, int g, int b) {
    return static_cast<uint8_t>(((-38 * r - 74 * g + 112 * b + 128) >> 8) + 128);
}
static inline uint8_t yuri_rgb_to_v(int r, int g, int b) {
    return static_cast<uint8_t>(((112 * r - 94 * g - 18 * b + 128) >> 8) + 128);
}

#ifdef YURI_WIN_HAVE_SSE2
static inline __m128i yuri_sse2_extract_chan_u16(__m128i p0, __m128i p1, int shift_bits) {
    const __m128i mask = _mm_set1_epi32(0xFF);
    __m128i a = _mm_and_si128(_mm_srli_epi32(p0, shift_bits), mask);
    __m128i b = _mm_and_si128(_mm_srli_epi32(p1, shift_bits), mask);
    return _mm_packs_epi32(a, b);
}

static inline __m128i yuri_sse2_pair_sum_4(__m128i v) {
    const __m128i mask16 = _mm_set1_epi32(0x0000FFFF);
    __m128i even = _mm_and_si128(v, mask16);
    __m128i odd  = _mm_srli_epi32(v, 16);
    __m128i sums = _mm_add_epi32(even, odd);
    return _mm_packs_epi32(sums, sums);
}

static void bgra_to_nv12_same_sse2(
    const uint8_t *bgra,
    uint32_t pitch,
    uint8_t *y_plane,
    uint8_t *uv_plane,
    uint32_t dw,
    uint32_t dh
) {
    const __m128i c66  = _mm_set1_epi16(66);
    const __m128i c129 = _mm_set1_epi16(129);
    const __m128i c25  = _mm_set1_epi16(25);
    const __m128i cm38 = _mm_set1_epi16(-38);
    const __m128i cm74 = _mm_set1_epi16(-74);
    const __m128i c112 = _mm_set1_epi16(112);
    const __m128i cm94 = _mm_set1_epi16(-94);
    const __m128i cm18 = _mm_set1_epi16(-18);
    const __m128i c128 = _mm_set1_epi16(128);
    const __m128i c16  = _mm_set1_epi16(16);
    const __m128i c2   = _mm_set1_epi16(2);

    uint32_t w8 = dw & ~7u;
    for (uint32_t y = 0; y < dh; y += 2) {
        const uint8_t *r0 = bgra + static_cast<size_t>(y) * pitch;
        const uint8_t *r1 = r0 + pitch;
        uint8_t *dy0 = y_plane + static_cast<size_t>(y) * dw;
        uint8_t *dy1 = dy0 + dw;
        uint8_t *duv = uv_plane + static_cast<size_t>(y >> 1) * dw;
        uint32_t x = 0;
        for (; x < w8; x += 8) {
            size_t ox = static_cast<size_t>(x) * 4u;
            __m128i a0 = _mm_loadu_si128(reinterpret_cast<const __m128i *>(r0 + ox));
            __m128i a1 = _mm_loadu_si128(reinterpret_cast<const __m128i *>(r0 + ox + 16u));
            __m128i b0 = _mm_loadu_si128(reinterpret_cast<const __m128i *>(r1 + ox));
            __m128i b1 = _mm_loadu_si128(reinterpret_cast<const __m128i *>(r1 + ox + 16u));

            __m128i b0v = yuri_sse2_extract_chan_u16(a0, a1, 0);
            __m128i g0v = yuri_sse2_extract_chan_u16(a0, a1, 8);
            __m128i r0v = yuri_sse2_extract_chan_u16(a0, a1, 16);
            __m128i b1v = yuri_sse2_extract_chan_u16(b0, b1, 0);
            __m128i g1v = yuri_sse2_extract_chan_u16(b0, b1, 8);
            __m128i r1v = yuri_sse2_extract_chan_u16(b0, b1, 16);

            __m128i y0 = _mm_add_epi16(_mm_mullo_epi16(c66, r0v), _mm_mullo_epi16(c129, g0v));
            y0 = _mm_add_epi16(_mm_srli_epi16(_mm_add_epi16(_mm_add_epi16(y0, _mm_mullo_epi16(c25, b0v)), c128), 8), c16);
            _mm_storel_epi64(reinterpret_cast<__m128i *>(dy0 + x), _mm_packus_epi16(y0, y0));

            __m128i y1 = _mm_add_epi16(_mm_mullo_epi16(c66, r1v), _mm_mullo_epi16(c129, g1v));
            y1 = _mm_add_epi16(_mm_srli_epi16(_mm_add_epi16(_mm_add_epi16(y1, _mm_mullo_epi16(c25, b1v)), c128), 8), c16);
            _mm_storel_epi64(reinterpret_cast<__m128i *>(dy1 + x), _mm_packus_epi16(y1, y1));

            __m128i cr = _mm_srli_epi16(_mm_add_epi16(yuri_sse2_pair_sum_4(_mm_add_epi16(r0v, r1v)), c2), 2);
            __m128i cg = _mm_srli_epi16(_mm_add_epi16(yuri_sse2_pair_sum_4(_mm_add_epi16(g0v, g1v)), c2), 2);
            __m128i cb = _mm_srli_epi16(_mm_add_epi16(yuri_sse2_pair_sum_4(_mm_add_epi16(b0v, b1v)), c2), 2);

            __m128i uv_u = _mm_add_epi16(_mm_mullo_epi16(cm38, cr), _mm_mullo_epi16(cm74, cg));
            uv_u = _mm_add_epi16(_mm_srai_epi16(_mm_add_epi16(_mm_add_epi16(uv_u, _mm_mullo_epi16(c112, cb)), c128), 8), c128);
            __m128i uv_v = _mm_add_epi16(_mm_mullo_epi16(c112, cr), _mm_mullo_epi16(cm94, cg));
            uv_v = _mm_add_epi16(_mm_srai_epi16(_mm_add_epi16(_mm_add_epi16(uv_v, _mm_mullo_epi16(cm18, cb)), c128), 8), c128);
            __m128i uv = _mm_unpacklo_epi8(_mm_packus_epi16(uv_u, uv_u), _mm_packus_epi16(uv_v, uv_v));
            _mm_storel_epi64(reinterpret_cast<__m128i *>(duv + x), uv);
        }
        for (; x < dw; x += 2) {
            const uint8_t *p00 = r0 + static_cast<size_t>(x) * 4u;
            const uint8_t *p01 = p00 + 4;
            const uint8_t *p10 = r1 + static_cast<size_t>(x) * 4u;
            const uint8_t *p11 = p10 + 4;
            dy0[x]     = yuri_rgb_to_y(p00[2], p00[1], p00[0]);
            dy0[x + 1] = yuri_rgb_to_y(p01[2], p01[1], p01[0]);
            dy1[x]     = yuri_rgb_to_y(p10[2], p10[1], p10[0]);
            dy1[x + 1] = yuri_rgb_to_y(p11[2], p11[1], p11[0]);
            int cr = (p00[2] + p01[2] + p10[2] + p11[2] + 2) >> 2;
            int cg = (p00[1] + p01[1] + p10[1] + p11[1] + 2) >> 2;
            int cb = (p00[0] + p01[0] + p10[0] + p11[0] + 2) >> 2;
            duv[x]     = yuri_rgb_to_u(cr, cg, cb);
            duv[x + 1] = yuri_rgb_to_v(cr, cg, cb);
        }
    }
}
#endif

// Fast BGRA (possibly different src size) -> NV12 (dst_w x dst_h, both even)
static void bgra_to_nv12_scaled(
    const uint8_t *src,
    uint32_t src_w,
    uint32_t src_h,
    uint32_t src_pitch,
    uint8_t *dst_nv12,
    uint32_t dst_w,
    uint32_t dst_h
) {
    uint8_t *y_plane = dst_nv12;
    uint8_t *uv_plane = dst_nv12 + static_cast<size_t>(dst_w) * static_cast<size_t>(dst_h);

    if (src_w == dst_w && src_h == dst_h) {
#ifdef YURI_WIN_HAVE_SSE2
        bgra_to_nv12_same_sse2(src, src_pitch, y_plane, uv_plane, dst_w, dst_h);
        return;
#endif
    }

    for (uint32_t y = 0; y < dst_h; y += 2) {
        uint32_t sy0 = static_cast<uint32_t>((static_cast<uint64_t>(y) * src_h) / dst_h);
        uint32_t sy1 = static_cast<uint32_t>((static_cast<uint64_t>(y + 1u) * src_h) / dst_h);
        if (sy0 >= src_h) sy0 = src_h - 1;
        if (sy1 >= src_h) sy1 = src_h - 1;
        const uint8_t *r0 = src + static_cast<size_t>(sy0) * src_pitch;
        const uint8_t *r1 = src + static_cast<size_t>(sy1) * src_pitch;
        uint8_t *dy0 = y_plane + static_cast<size_t>(y) * dst_w;
        uint8_t *dy1 = dy0 + dst_w;
        uint8_t *duv = uv_plane + static_cast<size_t>(y >> 1) * dst_w;

        for (uint32_t x = 0; x < dst_w; x += 2) {
            uint32_t sx0 = static_cast<uint32_t>((static_cast<uint64_t>(x) * src_w) / dst_w);
            uint32_t sx1 = static_cast<uint32_t>((static_cast<uint64_t>(x + 1u) * src_w) / dst_w);
            if (sx0 >= src_w) sx0 = src_w - 1;
            if (sx1 >= src_w) sx1 = src_w - 1;
            const uint8_t *p00 = r0 + static_cast<size_t>(sx0) * 4u;
            const uint8_t *p01 = r0 + static_cast<size_t>(sx1) * 4u;
            const uint8_t *p10 = r1 + static_cast<size_t>(sx0) * 4u;
            const uint8_t *p11 = r1 + static_cast<size_t>(sx1) * 4u;
            dy0[x]     = yuri_rgb_to_y(p00[2], p00[1], p00[0]);
            dy0[x + 1] = yuri_rgb_to_y(p01[2], p01[1], p01[0]);
            dy1[x]     = yuri_rgb_to_y(p10[2], p10[1], p10[0]);
            dy1[x + 1] = yuri_rgb_to_y(p11[2], p11[1], p11[0]);
            int cr = (p00[2] + p01[2] + p10[2] + p11[2] + 2) >> 2;
            int cg = (p00[1] + p01[1] + p10[1] + p11[1] + 2) >> 2;
            int cb = (p00[0] + p01[0] + p10[0] + p11[0] + 2) >> 2;
            duv[x]     = yuri_rgb_to_u(cr, cg, cb);
            duv[x + 1] = yuri_rgb_to_v(cr, cg, cb);
        }
    }
}

// Fast NV12 -> BGRA for Windows Viewer surface decoder
static void nv12_to_bgra(
    const uint8_t *nv12,
    uint32_t w,
    uint32_t h,
    uint32_t stride,
    uint8_t *dst_bgra
) {
    const uint8_t *y_plane = nv12;
    const uint8_t *uv_plane = nv12 + static_cast<size_t>(stride) * h;
    for (uint32_t y = 0; y < h; ++y) {
        const uint8_t *y_row = y_plane + static_cast<size_t>(y) * stride;
        const uint8_t *uv_row = uv_plane + static_cast<size_t>(y >> 1) * stride;
        uint8_t *out = dst_bgra + static_cast<size_t>(y) * w * 4;
        for (uint32_t x = 0; x < w; ++x) {
            int c = static_cast<int>(y_row[x]) - 16;
            int d = static_cast<int>(uv_row[(x & ~1u)]) - 128;
            int e = static_cast<int>(uv_row[(x & ~1u) + 1]) - 128;
            int r = (298 * c + 409 * e + 128) >> 8;
            int g = (298 * c - 100 * d - 208 * e + 128) >> 8;
            int b = (298 * c + 516 * d + 128) >> 8;
            out[x * 4 + 0] = static_cast<uint8_t>(std::clamp(b, 0, 255));
            out[x * 4 + 1] = static_cast<uint8_t>(std::clamp(g, 0, 255));
            out[x * 4 + 2] = static_cast<uint8_t>(std::clamp(r, 0, 255));
            out[x * 4 + 3] = 255;
        }
    }
}

static bool is_start_code(const uint8_t *buf, size_t len, size_t pos, size_t &sc_len) {
    if (pos + 4 <= len && buf[pos] == 0 && buf[pos + 1] == 0 && buf[pos + 2] == 0 && buf[pos + 3] == 1) {
        sc_len = 4;
        return true;
    }
    if (pos + 3 <= len && buf[pos] == 0 && buf[pos + 1] == 0 && buf[pos + 2] == 1) {
        sc_len = 3;
        return true;
    }
    return false;
}

static void inspect_annex_b(
    const uint8_t *data,
    size_t len,
    bool &has_idr,
    bool &has_sps,
    bool &has_pps,
    std::vector<uint8_t> &cached_sps,
    std::vector<uint8_t> &cached_pps
) {
    has_idr = false;
    has_sps = false;
    has_pps = false;
    size_t pos = 0;
    while (pos < len) {
        size_t sc_len = 0;
        if (!is_start_code(data, len, pos, sc_len)) {
            ++pos;
            continue;
        }
        size_t start = pos + sc_len;
        size_t end = start;
        while (end < len) {
            size_t next_sc = 0;
            if (is_start_code(data, len, end, next_sc)) break;
            ++end;
        }
        if (end > start) {
            uint8_t nal_type = data[start] & 0x1F;
            if (nal_type == 5) has_idr = true;
            else if (nal_type == 7) {
                has_sps = true;
                cached_sps.assign(data + start, data + end);
            } else if (nal_type == 8) {
                has_pps = true;
                cached_pps.assign(data + start, data + end);
            }
        }
        pos = end;
    }
}

// ---- Windows Media Foundation H.264 Encoder (Zero-Copy GPU VRAM + Async MFT + Pooled CPU) ----

static int yuri_win_encoder_priority(IMFActivate *act) {
    WCHAR name[256]{};
    UINT32 nlen = 0;
    if (act && SUCCEEDED(act->GetString(MFT_FRIENDLY_NAME_Attribute, name, 256, &nlen))) {
        if (wcsstr(name, L"NVIDIA")) return 100;
        if (wcsstr(name, L"Intel") || wcsstr(name, L"QuickSync")) return 85;
        if (wcsstr(name, L"AMD")) return 75;
        if (wcsstr(name, L"DX12")) return 60;
    }
    return 20;
}

class WinH264Encoder {
public:
    ~WinH264Encoder() { reset(); }

    bool init(
        uint32_t width,
        uint32_t height,
        uint32_t fps,
        uint32_t bitrate,
        ID3D11Device *d3d_dev = nullptr,
        ID3D11DeviceContext *d3d_ctx = nullptr
    ) {
        if (mft_ && width_ == width && height_ == height && fps_ == fps &&
            (!d3d_dev || !gpu_enc_active_ || gpu_dev_.Get() == d3d_dev)) {
            update_bitrate(bitrate);
            return true;
        }
        reset();
        width_ = width;
        height_ = height;
        fps_ = std::max<uint32_t>(5, std::min<uint32_t>(120, fps));
        bitrate_ = std::max<uint32_t>(400000, bitrate);

        MFT_REGISTER_TYPE_INFO out_info{MFMediaType_Video, MFVideoFormat_H264};
        UINT32 flags = MFT_ENUM_FLAG_HARDWARE | MFT_ENUM_FLAG_SYNCMFT | MFT_ENUM_FLAG_ASYNCMFT | MFT_ENUM_FLAG_SORTANDFILTER;

        IMFActivate **activates = nullptr;
        UINT32 count = 0;
        if (FAILED(MFTEnumEx(MFT_CATEGORY_VIDEO_ENCODER, flags, nullptr, &out_info, &activates, &count)) || !activates || count == 0) {
            return false;
        }

        UINT32 order[32]{};
        int prio[32]{};
        UINT32 n = std::min<UINT32>(count, 32u);
        for (UINT32 i = 0; i < n; ++i) {
            order[i] = i;
            prio[i] = yuri_win_encoder_priority(activates[i]);
        }
        for (UINT32 i = 0; i < n; ++i) {
            for (UINT32 j = i + 1; j < n; ++j) {
                if (prio[j] > prio[i]) {
                    std::swap(prio[i], prio[j]);
                    std::swap(order[i], order[j]);
                }
            }
        }

        for (UINT32 i = 0; i < n; ++i) {
            ComPtr<IMFTransform> candidate;
            if (SUCCEEDED(activates[order[i]]->ActivateObject(IID_PPV_ARGS(&candidate))) && candidate) {
                if (configure_mft(candidate, prio[i] >= 60, width_, height_, fps_, bitrate_, d3d_dev, d3d_ctx)) {
                    mft_ = candidate;
                    break;
                }
            }
        }
        for (UINT32 i = 0; i < count; ++i) {
            activates[i]->Release();
        }
        CoTaskMemFree(activates);

        if (!mft_) {
            reset();
            return false;
        }
        if (FAILED(mft_->ProcessMessage(MFT_MESSAGE_NOTIFY_BEGIN_STREAMING, 0))) {
            reset();
            return false;
        }
        mft_->ProcessMessage(MFT_MESSAGE_NOTIFY_START_OF_STREAM, 0);
        return true;
    }

    void reset() {
        if (mft_) {
            mft_->ProcessMessage(MFT_MESSAGE_NOTIFY_END_OF_STREAM, 0);
            mft_->ProcessMessage(MFT_MESSAGE_COMMAND_FLUSH, 0);
            mft_.Reset();
        }
        evg_.Reset();
        codec_api_.Reset();
        shutdown_gpu_pipeline();
        clear_mb_pool();
        cached_sps_.clear();
        cached_pps_.clear();
        is_async_ = false;
        input_ready_ = false;
        provides_samples_ = false;
        out_buf_min_ = 524288;
        width_ = 0;
        height_ = 0;
        frame_index_ = 0;
        force_keyframe_ = true;
    }

    void request_keyframe() {
        force_keyframe_ = true;
    }

    void update_bitrate(uint32_t bitrate_bps) {
        bitrate_bps = std::max<uint32_t>(400000, bitrate_bps);
        if (!codec_api_ || bitrate_bps == bitrate_) return;
        VARIANT vb{};
        vb.vt = VT_UI4;
        vb.ulVal = static_cast<ULONG>(bitrate_bps);
        codec_api_->SetValue(&CODECAPI_AVEncCommonMeanBitRate, &vb);
        vb.ulVal = static_cast<ULONG>(bitrate_bps + (bitrate_bps >> 2));
        codec_api_->SetValue(&CODECAPI_AVEncCommonMaxBitRate, &vb);
        bitrate_ = bitrate_bps;
    }

    void update_gop_seconds(uint32_t seconds) {
        seconds = std::max<uint32_t>(1u, seconds);
        if (seconds == gop_seconds_) return;
        gop_seconds_ = seconds;
        if (!codec_api_) return;
        VARIANT vg{};
        vg.vt = VT_UI4;
        vg.ulVal = static_cast<ULONG>(fps_ * gop_seconds_);
        codec_api_->SetValue(&CODECAPI_AVEncMPVGOPSize, &vg);
    }

    bool gpu_active() const { return gpu_enc_active_; }
    void disable_gpu() { gpu_enc_active_ = false; }

    bool encode_gpu_texture(
        ID3D11Device *dev,
        ID3D11DeviceContext *ctx,
        ID3D11Texture2D *src_tex,
        uint32_t sw,
        uint32_t sh,
        std::vector<uint8_t> &out_annex_b,
        bool &out_is_keyframe,
        bool &out_has_sps_pps
    ) {
        if (!mft_ || !gpu_enc_active_ || !dev || !ctx || !src_tex) return false;
        if (!ensure_gpu_vp(dev, ctx, sw, sh)) return false;

        if (gpu_in_tex_ != src_tex || !gpu_in_view_) {
            gpu_in_view_.Reset();
            D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC ivd{};
            ivd.ViewDimension = D3D11_VPIV_DIMENSION_TEXTURE2D;
            if (FAILED(gpu_vdev_->CreateVideoProcessorInputView(src_tex, gpu_vpenum_.Get(), &ivd, &gpu_in_view_)) || !gpu_in_view_) {
                return false;
            }
            gpu_in_tex_ = src_tex;
        }

        uint32_t slot = gpu_slot_ & 3u;
        gpu_slot_ = (slot + 1u) & 3u;

        RECT src_r{0, 0, static_cast<LONG>(sw), static_cast<LONG>(sh)};
        RECT dst_r{0, 0, static_cast<LONG>(width_), static_cast<LONG>(height_)};
        gpu_vctx_->VideoProcessorSetStreamFrameFormat(gpu_vp_.Get(), 0, D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE);
        gpu_vctx_->VideoProcessorSetStreamSourceRect(gpu_vp_.Get(), 0, TRUE, &src_r);
        gpu_vctx_->VideoProcessorSetStreamDestRect(gpu_vp_.Get(), 0, TRUE, &dst_r);
        gpu_vctx_->VideoProcessorSetOutputTargetRect(gpu_vp_.Get(), TRUE, &dst_r);

        D3D11_VIDEO_PROCESSOR_STREAM stream{};
        stream.Enable = TRUE;
        stream.pInputSurface = gpu_in_view_.Get();

        if (FAILED(gpu_vctx_->VideoProcessorBlt(gpu_vp_.Get(), gpu_out_view_[slot].Get(), 0, 1, &stream))) {
            return false;
        }

        ComPtr<IMFMediaBuffer> mb;
        if (FAILED(MFCreateDXGISurfaceBuffer(__uuidof(ID3D11Texture2D), gpu_out_tex_[slot].Get(), 0, FALSE, &mb)) || !mb) {
            return false;
        }
        size_t nv12_sz = static_cast<size_t>(width_) * static_cast<size_t>(height_) * 3u / 2u;
        mb->SetCurrentLength(static_cast<DWORD>(nv12_sz));
        return encode_buffer(mb.Get(), out_annex_b, out_is_keyframe, out_has_sps_pps);
    }

    bool encode_nv12(
        const uint8_t *nv12,
        size_t nv12_len,
        std::vector<uint8_t> &out_annex_b,
        bool &out_is_keyframe,
        bool &out_has_sps_pps
    ) {
        if (!mft_ || !nv12 || nv12_len == 0) return false;
        ComPtr<IMFMediaBuffer> in_buf = acquire_pooled_mb(nv12_len);
        if (!in_buf) return false;
        BYTE *dst = nullptr;
        if (FAILED(in_buf->Lock(&dst, nullptr, nullptr)) || !dst) return false;
        std::memcpy(dst, nv12, nv12_len);
        in_buf->Unlock();
        in_buf->SetCurrentLength(static_cast<DWORD>(nv12_len));
        return encode_buffer(in_buf.Get(), out_annex_b, out_is_keyframe, out_has_sps_pps);
    }

    uint32_t width() const { return width_; }
    uint32_t height() const { return height_; }

private:
    void clear_mb_pool() {
        for (int i = 0; i < 4; ++i) mb_pool_[i].Reset();
        mb_pool_sz_ = 0;
    }

    ComPtr<IMFMediaBuffer> acquire_pooled_mb(size_t buf_sz) {
        if (mb_pool_sz_ != buf_sz) {
            clear_mb_pool();
            mb_pool_sz_ = buf_sz;
        }
        for (int i = 0; i < 4; ++i) {
            if (!mb_pool_[i]) {
                if (FAILED(MFCreateMemoryBuffer(static_cast<DWORD>(buf_sz), &mb_pool_[i])) || !mb_pool_[i]) {
                    return nullptr;
                }
                return mb_pool_[i];
            }
            mb_pool_[i]->AddRef();
            ULONG refs = mb_pool_[i]->Release();
            if (refs == 1u) {
                return mb_pool_[i];
            }
        }
        ComPtr<IMFMediaBuffer> fresh;
        if (FAILED(MFCreateMemoryBuffer(static_cast<DWORD>(buf_sz), &fresh))) return nullptr;
        return fresh;
    }

    void shutdown_gpu_pipeline() {
        for (int i = 0; i < 4; ++i) {
            gpu_out_view_[i].Reset();
            gpu_out_tex_[i].Reset();
        }
        gpu_in_view_.Reset();
        gpu_in_tex_ = nullptr;
        gpu_vp_.Reset();
        gpu_vpenum_.Reset();
        gpu_vctx_.Reset();
        gpu_vdev_.Reset();
        gpu_mgr_.Reset();
        gpu_dev_.Reset();
        gpu_vp_sw_ = 0;
        gpu_vp_sh_ = 0;
        gpu_slot_ = 0;
        gpu_enc_active_ = false;
    }

    bool ensure_gpu_vp(ID3D11Device *dev, ID3D11DeviceContext *ctx, uint32_t sw, uint32_t sh) {
        if (!dev || !ctx || dev != gpu_dev_.Get()) return false;
        if (gpu_vp_ && gpu_vp_sw_ == sw && gpu_vp_sh_ == sh && gpu_out_view_[0]) return true;

        for (int i = 0; i < 4; ++i) {
            gpu_out_view_[i].Reset();
            gpu_out_tex_[i].Reset();
        }
        gpu_in_view_.Reset();
        gpu_in_tex_ = nullptr;
        gpu_vp_.Reset();
        gpu_vpenum_.Reset();

        if (!gpu_vdev_ && FAILED(dev->QueryInterface(IID_PPV_ARGS(&gpu_vdev_)))) return false;
        if (!gpu_vctx_ && FAILED(ctx->QueryInterface(IID_PPV_ARGS(&gpu_vctx_)))) return false;

        D3D11_VIDEO_PROCESSOR_CONTENT_DESC cd{};
        cd.InputFrameFormat = D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE;
        cd.InputWidth = sw;
        cd.InputHeight = sh;
        cd.OutputWidth = width_;
        cd.OutputHeight = height_;
        cd.Usage = D3D11_VIDEO_USAGE_OPTIMAL_SPEED;

        if (FAILED(gpu_vdev_->CreateVideoProcessorEnumerator(&cd, &gpu_vpenum_)) || !gpu_vpenum_) return false;
        if (FAILED(gpu_vdev_->CreateVideoProcessor(gpu_vpenum_.Get(), 0, &gpu_vp_)) || !gpu_vp_) return false;

        D3D11_TEXTURE2D_DESC td{};
        td.Width = width_;
        td.Height = height_;
        td.MipLevels = 1;
        td.ArraySize = 1;
        td.Format = DXGI_FORMAT_NV12;
        td.SampleDesc.Count = 1;
        td.Usage = D3D11_USAGE_DEFAULT;
        td.BindFlags = D3D11_BIND_RENDER_TARGET;

        D3D11_VIDEO_PROCESSOR_OUTPUT_VIEW_DESC ovd{};
        ovd.ViewDimension = D3D11_VPOV_DIMENSION_TEXTURE2D;

        for (int i = 0; i < 4; ++i) {
            if (FAILED(dev->CreateTexture2D(&td, nullptr, &gpu_out_tex_[i])) || !gpu_out_tex_[i]) return false;
            if (FAILED(gpu_vdev_->CreateVideoProcessorOutputView(gpu_out_tex_[i].Get(), gpu_vpenum_.Get(), &ovd, &gpu_out_view_[i])) || !gpu_out_view_[i]) {
                return false;
            }
        }
        gpu_vp_sw_ = sw;
        gpu_vp_sh_ = sh;
        return true;
    }

    HRESULT next_encoder_event(ComPtr<IMFMediaEvent> &out) {
        ULONGLONG deadline = GetTickCount64() + 250;
        for (;;) {
            HRESULT hr = evg_->GetEvent(MF_EVENT_FLAG_NO_WAIT, &out);
            if (hr != MF_E_NO_EVENTS_AVAILABLE || GetTickCount64() >= deadline) return hr;
            Sleep(1);
        }
    }

    void append_output_sample(
        IMFSample *sample,
        std::vector<uint8_t> &out_annex_b,
        bool &out_is_keyframe,
        bool &out_has_sps_pps
    ) {
        ComPtr<IMFMediaBuffer> contig;
        if (FAILED(sample->ConvertToContiguousBuffer(&contig)) || !contig) return;
        BYTE *ptr = nullptr;
        DWORD cur_len = 0;
        if (SUCCEEDED(contig->Lock(&ptr, nullptr, &cur_len)) && ptr && cur_len > 0) {
            bool idr = false, has_sps = false, has_pps = false;
            inspect_annex_b(ptr, cur_len, idr, has_sps, has_pps, cached_sps_, cached_pps_);
            UINT32 clean_pt = 0;
            if (SUCCEEDED(sample->GetUINT32(MFSampleExtension_CleanPoint, &clean_pt)) && clean_pt) {
                idr = true;
            }
            out_is_keyframe = out_is_keyframe || idr;
            static const uint8_t sc[4] = {0, 0, 0, 1};
            if (idr && (!has_sps || !has_pps) && !cached_sps_.empty() && !cached_pps_.empty()) {
                out_annex_b.insert(out_annex_b.end(), sc, sc + 4);
                out_annex_b.insert(out_annex_b.end(), cached_sps_.begin(), cached_sps_.end());
                out_annex_b.insert(out_annex_b.end(), sc, sc + 4);
                out_annex_b.insert(out_annex_b.end(), cached_pps_.begin(), cached_pps_.end());
                out_has_sps_pps = true;
            } else if (has_sps && has_pps) {
                out_has_sps_pps = true;
            }
            out_annex_b.insert(out_annex_b.end(), ptr, ptr + cur_len);
            contig->Unlock();
        }
    }

    bool encode_buffer(
        IMFMediaBuffer *in_buf,
        std::vector<uint8_t> &out_annex_b,
        bool &out_is_keyframe,
        bool &out_has_sps_pps
    ) {
        out_annex_b.clear();
        out_is_keyframe = false;
        out_has_sps_pps = false;

        if (force_keyframe_ && codec_api_) {
            VARIANT v{};
            v.vt = VT_UI4;
            v.ulVal = 1;
            codec_api_->SetValue(&CODECAPI_AVEncVideoForceKeyFrame, &v);
            force_keyframe_ = false;
        }

        if (is_async_ && evg_ && !input_ready_) {
            for (int tries = 0; tries < 16; ++tries) {
                ComPtr<IMFMediaEvent> ev;
                HRESULT hr = next_encoder_event(ev);
                if (FAILED(hr) || !ev) return false;
                MediaEventType met = 0;
                ev->GetType(&met);
                if (met == METransformNeedInput) {
                    input_ready_ = true;
                    break;
                }
                if (met == METransformHaveOutput) {
                    MFT_OUTPUT_DATA_BUFFER ob{};
                    DWORD st = 0;
                    if (SUCCEEDED(mft_->ProcessOutput(0, 1, &ob, &st)) && ob.pSample) {
                        append_output_sample(ob.pSample, out_annex_b, out_is_keyframe, out_has_sps_pps);
                        ob.pSample->Release();
                    }
                    if (ob.pEvents) ob.pEvents->Release();
                    if (!out_annex_b.empty()) break;
                }
            }
        }
        if (is_async_ && !input_ready_) return !out_annex_b.empty();

        ComPtr<IMFSample> in_sample;
        if (FAILED(MFCreateSample(&in_sample))) return false;
        in_sample->AddBuffer(in_buf);
        LONGLONG dur = 10000000LL / static_cast<LONGLONG>(std::max<uint32_t>(1, fps_));
        in_sample->SetSampleTime(frame_index_++ * dur);
        in_sample->SetSampleDuration(dur);

        HRESULT hr = mft_->ProcessInput(0, in_sample.Get(), 0);
        input_ready_ = false;
        if (FAILED(hr) && hr != MF_E_NOTACCEPTING) {
            return false;
        }

        if (is_async_ && evg_) {
            for (int tries = 0; tries < 8; ++tries) {
                ComPtr<IMFMediaEvent> ev;
                hr = next_encoder_event(ev);
                if (FAILED(hr) || !ev) break;
                MediaEventType met = 0;
                ev->GetType(&met);
                if (met == METransformHaveOutput) {
                    MFT_OUTPUT_DATA_BUFFER ob{};
                    DWORD st = 0;
                    if (SUCCEEDED(mft_->ProcessOutput(0, 1, &ob, &st)) && ob.pSample) {
                        append_output_sample(ob.pSample, out_annex_b, out_is_keyframe, out_has_sps_pps);
                        ob.pSample->Release();
                    }
                    if (ob.pEvents) ob.pEvents->Release();
                    break;
                }
                if (met == METransformNeedInput) {
                    input_ready_ = true;
                    break;
                }
            }
        } else {
            for (int tries = 0; tries < 4; ++tries) {
                MFT_OUTPUT_DATA_BUFFER out_data{};
                out_data.dwStreamID = 0;
                ComPtr<IMFSample> out_sample;
                if (!provides_samples_) {
                    DWORD buf_size = std::max<DWORD>(out_buf_min_, static_cast<DWORD>(YURI_RD_MAX_VIDEO_FRAME_BYTES));
                    ComPtr<IMFMediaBuffer> out_buf;
                    if (FAILED(MFCreateMemoryBuffer(buf_size, &out_buf))) return false;
                    if (FAILED(MFCreateSample(&out_sample))) return false;
                    out_sample->AddBuffer(out_buf.Get());
                    out_data.pSample = out_sample.Get();
                }
                DWORD status = 0;
                HRESULT out_hr = mft_->ProcessOutput(0, 1, &out_data, &status);
                if (out_data.pEvents) out_data.pEvents->Release();
                if (out_hr == MF_E_TRANSFORM_NEED_MORE_INPUT) {
                    break;
                }
                if (out_hr == MF_E_TRANSFORM_STREAM_CHANGE) {
                    ComPtr<IMFMediaType> new_out;
                    if (SUCCEEDED(mft_->GetOutputAvailableType(0, 0, &new_out))) {
                        mft_->SetOutputType(0, new_out.Get(), 0);
                    }
                    continue;
                }
                if (FAILED(out_hr) || !out_data.pSample) {
                    break;
                }
                append_output_sample(out_data.pSample, out_annex_b, out_is_keyframe, out_has_sps_pps);
                if (provides_samples_ && out_data.pSample) {
                    out_data.pSample->Release();
                }
            }
        }
        return !out_annex_b.empty();
    }

    bool configure_mft(
        const ComPtr<IMFTransform> &mft,
        bool is_hw_cand,
        uint32_t width,
        uint32_t height,
        uint32_t fps,
        uint32_t bitrate,
        ID3D11Device *d3d_dev,
        ID3D11DeviceContext *d3d_ctx
    ) {
        (void)d3d_ctx;
        UINT32 is_async = 0;
        ComPtr<IMFAttributes> attrs;
        if (SUCCEEDED(mft->GetAttributes(&attrs)) && attrs) {
            if (SUCCEEDED(attrs->GetUINT32(MF_TRANSFORM_ASYNC, &is_async)) && is_async) {
                attrs->SetUINT32(MF_TRANSFORM_ASYNC_UNLOCK, TRUE);
            }
            attrs->SetUINT32(CODECAPI_AVLowLatencyMode, TRUE);
        }

        ComPtr<IMFDXGIDeviceManager> gpu_mgr;
        bool gpu_attached = false;
        if (is_hw_cand && d3d_dev) {
            UINT token = 0;
            if (SUCCEEDED(MFCreateDXGIDeviceManager(&token, &gpu_mgr)) && gpu_mgr) {
                if (SUCCEEDED(gpu_mgr->ResetDevice(d3d_dev, token)) &&
                    SUCCEEDED(mft->ProcessMessage(MFT_MESSAGE_SET_D3D_MANAGER, reinterpret_cast<ULONG_PTR>(gpu_mgr.Get())))) {
                    gpu_attached = true;
                } else {
                    gpu_mgr.Reset();
                }
            }
        }

        ComPtr<ICodecAPI> api;
        if (SUCCEEDED(mft.As(&api)) && api) {
            VARIANT v{};
            v.vt = VT_BOOL;
            v.boolVal = VARIANT_TRUE;
            api->SetValue(&CODECAPI_AVLowLatencyMode, &v);

            v.vt = VT_UI4;
            v.ulVal = 0;
            api->SetValue(&CODECAPI_AVEncCommonQualityVsSpeed, &v);

            v.ulVal = 1;
            api->SetValue(&CODECAPI_AVEncVideoMaxNumRefFrame, &v);

            v.ulVal = 0;
            api->SetValue(&CODECAPI_AVEncMPVDefaultBPictureCount, &v);

            v.ulVal = eAVEncCommonRateControlMode_LowDelayVBR;
            if (FAILED(api->SetValue(&CODECAPI_AVEncCommonRateControlMode, &v))) {
                v.ulVal = eAVEncCommonRateControlMode_CBR;
                api->SetValue(&CODECAPI_AVEncCommonRateControlMode, &v);
            }

            v.ulVal = static_cast<ULONG>(bitrate);
            api->SetValue(&CODECAPI_AVEncCommonMeanBitRate, &v);

            v.ulVal = static_cast<ULONG>(bitrate + (bitrate >> 2));
            api->SetValue(&CODECAPI_AVEncCommonMaxBitRate, &v);

            v.ulVal = static_cast<ULONG>(bitrate >> 2);
            api->SetValue(&CODECAPI_AVEncCommonBufferSize, &v);

            v.ulVal = static_cast<ULONG>(fps * gop_seconds_);
            api->SetValue(&CODECAPI_AVEncMPVGOPSize, &v);
        }

        ComPtr<IMFMediaType> out_type;
        if (FAILED(MFCreateMediaType(&out_type))) return false;
        out_type->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video);
        out_type->SetGUID(MF_MT_SUBTYPE, MFVideoFormat_H264);
        out_type->SetUINT32(MF_MT_AVG_BITRATE, bitrate);
        out_type->SetUINT32(MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive);
        out_type->SetUINT32(MF_MT_MPEG2_PROFILE, eAVEncH264VProfile_Main);
        MFSetAttributeSize(out_type.Get(), MF_MT_FRAME_SIZE, width, height);
        MFSetAttributeRatio(out_type.Get(), MF_MT_FRAME_RATE, fps, 1);
        MFSetAttributeRatio(out_type.Get(), MF_MT_PIXEL_ASPECT_RATIO, 1, 1);
        if (FAILED(mft->SetOutputType(0, out_type.Get(), 0))) {
            out_type->SetUINT32(MF_MT_MPEG2_PROFILE, eAVEncH264VProfile_Base);
            if (FAILED(mft->SetOutputType(0, out_type.Get(), 0))) return false;
        }

        ComPtr<IMFMediaType> in_type;
        if (FAILED(MFCreateMediaType(&in_type))) return false;
        in_type->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video);
        in_type->SetGUID(MF_MT_SUBTYPE, MFVideoFormat_NV12);
        in_type->SetUINT32(MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive);
        MFSetAttributeSize(in_type.Get(), MF_MT_FRAME_SIZE, width, height);
        MFSetAttributeRatio(in_type.Get(), MF_MT_FRAME_RATE, fps, 1);
        MFSetAttributeRatio(in_type.Get(), MF_MT_PIXEL_ASPECT_RATIO, 1, 1);
        if (FAILED(mft->SetInputType(0, in_type.Get(), 0))) return false;

        ComPtr<IMFMediaEventGenerator> evg;
        if (is_async) {
            if (FAILED(mft.As(&evg)) || !evg) return false;
        }

        MFT_OUTPUT_STREAM_INFO osi{};
        mft->GetOutputStreamInfo(0, &osi);
        provides_samples_ = (osi.dwFlags & (MFT_OUTPUT_STREAM_PROVIDES_SAMPLES | MFT_OUTPUT_STREAM_CAN_PROVIDE_SAMPLES)) != 0;
        out_buf_min_ = std::max<DWORD>(osi.cbSize, 524288u);
        is_async_ = (is_async != 0);
        input_ready_ = false;
        evg_ = evg;
        codec_api_ = api;
        if (gpu_attached && gpu_mgr && d3d_dev) {
            gpu_mgr_ = gpu_mgr;
            gpu_dev_ = d3d_dev;
            gpu_enc_active_ = true;
        }
        return true;
    }

    ComPtr<IMFTransform> mft_;
    ComPtr<ICodecAPI> codec_api_;
    ComPtr<IMFMediaEventGenerator> evg_;
    ComPtr<IMFDXGIDeviceManager> gpu_mgr_;
    ComPtr<ID3D11Device> gpu_dev_;
    ComPtr<ID3D11VideoDevice> gpu_vdev_;
    ComPtr<ID3D11VideoContext> gpu_vctx_;
    ComPtr<ID3D11VideoProcessorEnumerator> gpu_vpenum_;
    ComPtr<ID3D11VideoProcessor> gpu_vp_;
    ID3D11Texture2D *gpu_in_tex_ = nullptr;
    ComPtr<ID3D11VideoProcessorInputView> gpu_in_view_;
    ComPtr<ID3D11Texture2D> gpu_out_tex_[4];
    ComPtr<ID3D11VideoProcessorOutputView> gpu_out_view_[4];
    uint32_t gpu_vp_sw_ = 0;
    uint32_t gpu_vp_sh_ = 0;
    uint32_t gpu_slot_ = 0;
    bool gpu_enc_active_ = false;

    ComPtr<IMFMediaBuffer> mb_pool_[4];
    size_t mb_pool_sz_ = 0;

    std::vector<uint8_t> cached_sps_;
    std::vector<uint8_t> cached_pps_;
    bool is_async_ = false;
    bool input_ready_ = false;
    bool provides_samples_ = false;
    DWORD out_buf_min_ = 524288;
    uint32_t width_ = 0;
    uint32_t height_ = 0;
    uint32_t fps_ = 60;
    uint32_t gop_seconds_ = 2;
    uint32_t bitrate_ = 10000000;
    LONGLONG frame_index_ = 0;
    bool force_keyframe_ = true;
};

// ---- WIC JPEG Encoder (v1 Fallback) ----

static bool encode_bgra_jpeg_wic(
    IWICImagingFactory *wic,
    const uint8_t *bgra,
    uint32_t w,
    uint32_t h,
    uint32_t stride,
    float quality,
    std::vector<uint8_t> &out_jpeg
) {
    if (!wic || !bgra || w == 0 || h == 0) return false;
    ComPtr<IStream> stream;
    if (FAILED(CreateStreamOnHGlobal(nullptr, TRUE, &stream))) return false;

    ComPtr<IWICBitmapEncoder> encoder;
    if (FAILED(wic->CreateEncoder(GUID_ContainerFormatJpeg, nullptr, &encoder))) return false;
    if (FAILED(encoder->Initialize(stream.Get(), WICBitmapEncoderNoCache))) return false;

    ComPtr<IWICBitmapFrameEncode> frame;
    ComPtr<IPropertyBag2> props;
    if (FAILED(encoder->CreateNewFrame(&frame, &props))) return false;
    if (props) {
        PROPBAG2 opt{};
        opt.pstrName = const_cast<LPOLESTR>(L"ImageQuality");
        VARIANT var{};
        var.vt = VT_R4;
        var.fltVal = quality;
        props->Write(1, &opt, &var);
    }
    if (FAILED(frame->Initialize(props.Get()))) return false;
    if (FAILED(frame->SetSize(w, h))) return false;
    WICPixelFormatGUID fmt = GUID_WICPixelFormat32bppBGRA;
    if (FAILED(frame->SetPixelFormat(&fmt))) return false;
    if (FAILED(frame->WritePixels(h, stride, stride * h, const_cast<BYTE *>(bgra)))) return false;
    if (FAILED(frame->Commit())) return false;
    if (FAILED(encoder->Commit())) return false;

    HGLOBAL hmem = nullptr;
    if (FAILED(GetHGlobalFromStream(stream.Get(), &hmem)) || !hmem) return false;
    SIZE_T sz = GlobalSize(hmem);
    if (sz == 0 || sz > YURI_RD_MAX_JPEG_BYTES) return false;
    void *locked = GlobalLock(hmem);
    if (!locked) return false;
    out_jpeg.assign(static_cast<const uint8_t *>(locked), static_cast<const uint8_t *>(locked) + sz);
    GlobalUnlock(hmem);
    return true;
}

// ---- Windows Remote Desktop Host Session ----

class WinRemoteDesktopSession {
public:
    WinRemoteDesktopSession(
        bool zoomed,
        uint8_t virtual_display_mode,
        bool prefer_h264,
        uint8_t cursor_mode,
        uint8_t quality_preset,
        uint32_t logical_w,
        uint32_t logical_h,
        bool hi_dpi,
        uint32_t max_pixel_w,
        uint32_t max_pixel_h,
        YuriRdReadyCb ready_cb,
        YuriRdFrameCb frame_cb,
        YuriRdVideoCb video_cb,
        YuriRdEndedCb ended_cb,
        void *user_data
    )
        : zoomed_(zoomed),
          virtual_display_mode_(virtual_display_mode),
          use_virtual_display_(virtual_display_mode != YURI_RD_VDISP_NONE),
          prefer_h264_(prefer_h264),
          use_h264_(prefer_h264),
          cursor_mode_(cursor_mode),
          quality_preset_(quality_preset),
          logical_w_(logical_w > 0 ? logical_w : 1440),
          logical_h_(logical_h > 0 ? logical_h : 900),
          hi_dpi_(hi_dpi),
          max_pixel_w_(max_pixel_w),
          max_pixel_h_(max_pixel_h),
          ready_cb_(ready_cb),
          frame_cb_(frame_cb),
          video_cb_(video_cb),
          ended_cb_(ended_cb),
          user_data_(user_data) {}

    ~WinRemoteDesktopSession() {
        stop();
    }

    void start() {
        capture_thread_ = std::thread([this]() { run_capture_loop(); });
    }

    void begin_streaming(bool use_h264) {
        std::lock_guard<std::mutex> lock(state_mu_);
        if (stopped_) return;
        if (use_h264_ != use_h264) {
            use_h264_ = use_h264;
            reconfig_pending_ = true;
        }
        streaming_ = true;
        awaiting_ack_ = false;
        force_keyframe_ = true;
    }

    void configure_v2(
        bool prefer_h264,
        uint8_t cursor_mode,
        uint8_t quality_preset,
        uint32_t logical_w,
        uint32_t logical_h,
        bool hi_dpi,
        uint32_t max_pixel_w,
        uint32_t max_pixel_h
    ) {
        std::lock_guard<std::mutex> lock(state_mu_);
        if (stopped_) return;
        prefer_h264_ = prefer_h264;
        use_h264_ = prefer_h264;
        cursor_mode_ = cursor_mode;
        quality_preset_ = quality_preset;
        if (logical_w > 0 && logical_h > 0) {
            logical_w_ = logical_w & ~1u;
            logical_h_ = logical_h & ~1u;
            hi_dpi_ = hi_dpi;
        }
        max_pixel_w_ = max_pixel_w;
        max_pixel_h_ = max_pixel_h;
        streaming_ = true;
        awaiting_ack_ = false;
        reconfig_pending_ = true;
        force_keyframe_ = true;
    }

    void resize(uint32_t logical_w, uint32_t logical_h, bool hi_dpi, uint32_t max_pixel_w, uint32_t max_pixel_h) {
        if (logical_w == 0 || logical_h == 0) return;
        std::lock_guard<std::mutex> lock(state_mu_);
        if (stopped_ || (logical_w_ == logical_w && logical_h_ == logical_h && hi_dpi_ == hi_dpi &&
            max_pixel_w_ == max_pixel_w && max_pixel_h_ == max_pixel_h)) return;
        logical_w_ = logical_w & ~1u;
        logical_h_ = logical_h & ~1u;
        hi_dpi_ = hi_dpi;
        max_pixel_w_ = max_pixel_w;
        max_pixel_h_ = max_pixel_h;
        reconfig_pending_ = true;
        force_keyframe_ = true;
    }

    void set_cursor_mode(uint8_t mode) {
        std::lock_guard<std::mutex> lock(state_mu_);
        cursor_mode_ = mode;
    }

    void set_quality(uint8_t preset, uint32_t max_pixel_w, uint32_t max_pixel_h) {
        std::lock_guard<std::mutex> lock(state_mu_);
        quality_preset_ = preset;
        if (max_pixel_w > 0 && max_pixel_h > 0) {
            max_pixel_w_ = max_pixel_w;
            max_pixel_h_ = max_pixel_h;
        }
        rate_scale_ = 1.0;
        reconfig_pending_ = true;
        force_keyframe_ = true;
    }

    void set_video_pending(bool pending, double delay) {
        std::lock_guard<std::mutex> lock(state_mu_);
        video_pending_ = pending;
        if (!pending && quality_preset_ == YURI_RD_QUALITY_AUTO) {
            double slow_thresh = relay_video_ ? 0.120 : 0.045;
            double fast_thresh = relay_video_ ? 0.070 : 0.012;
            if (delay > slow_thresh) {
                rate_scale_ = std::max(0.16, rate_scale_ * 0.8);
                last_drain_congested_ = true;
            } else {
                last_drain_congested_ = false;
                if (delay < fast_thresh) {
                    rate_scale_ = std::min(1.0, rate_scale_ + 0.004);
                }
            }
        }
    }

    void set_relay_video(bool relay) {
        std::lock_guard<std::mutex> lock(state_mu_);
        relay_video_ = relay;
    }

    void set_lock_on_disconnect(bool enabled) {
        std::lock_guard<std::mutex> lock(state_mu_);
        lock_on_disconnect_ = enabled;
    }

    void force_keyframe() {
        std::lock_guard<std::mutex> lock(state_mu_);
        force_keyframe_ = true;
    }

    void set_zoomed(bool zoomed) {
        std::lock_guard<std::mutex> lock(state_mu_);
        if (zoomed_ != zoomed) {
            zoomed_ = zoomed;
            reconfig_pending_ = true;
        }
    }

    void ack(double /*rtt_ms*/) {
        std::lock_guard<std::mutex> lock(state_mu_);
        awaiting_ack_ = false;
    }

    // ---- Win32 SendInput Injection ----

    void inject_pointer(uint32_t action, double x, double y, uint8_t button, uint8_t modifiers) {
        if (!std::isfinite(x) || !std::isfinite(y) || x < 0.0 || x > 1.0 || y < 0.0 || y > 1.0) return;
        RECT rect{};
        {
            std::lock_guard<std::mutex> lock(state_mu_);
            if (stopped_) return;
            rect = target_.rect;
        }
        int vx = GetSystemMetrics(SM_XVIRTUALSCREEN);
        int vy = GetSystemMetrics(SM_YVIRTUALSCREEN);
        int vw = std::max(1, GetSystemMetrics(SM_CXVIRTUALSCREEN) - 1);
        int vh = std::max(1, GetSystemMetrics(SM_CYVIRTUALSCREEN) - 1);

        double px = static_cast<double>(rect.left) + x * std::max(0.0, static_cast<double>(rect.right - rect.left - 1));
        double py = static_cast<double>(rect.top) + y * std::max(0.0, static_cast<double>(rect.bottom - rect.top - 1));
        LONG abs_x = static_cast<LONG>(std::llround(((px - vx) * 65535.0) / vw));
        LONG abs_y = static_cast<LONG>(std::llround(((py - vy) * 65535.0) / vh));

        std::lock_guard<std::mutex> lock(input_mu_);
        std::vector<INPUT> events;

        auto push_mouse = [&](DWORD flags, DWORD mouse_data = 0) {
            INPUT inp{};
            inp.type = INPUT_MOUSE;
            inp.mi.dx = abs_x;
            inp.mi.dy = abs_y;
            inp.mi.dwFlags = flags | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK;
            inp.mi.mouseData = mouse_data;
            events.push_back(inp);
        };

        // Always move cursor to target coordinates first.
        push_mouse(MOUSEEVENTF_MOVE);

        switch (action) {
            case 0: // move
                break;
            case 1: // down
                if (button == 1) { push_mouse(MOUSEEVENTF_MIDDLEDOWN); middle_held_ = true; }
                else if (button == 2) { push_mouse(MOUSEEVENTF_RIGHTDOWN); right_held_ = true; }
                else { push_mouse(MOUSEEVENTF_LEFTDOWN); left_held_ = true; }
                break;
            case 2: // up
                if (button == 1 && middle_held_) { push_mouse(MOUSEEVENTF_MIDDLEUP); middle_held_ = false; }
                else if (button == 2 && right_held_) { push_mouse(MOUSEEVENTF_RIGHTUP); right_held_ = false; }
                else if (left_held_) { push_mouse(MOUSEEVENTF_LEFTUP); left_held_ = false; }
                break;
            case 3: // click
                if (button == 1) {
                    push_mouse(MOUSEEVENTF_MIDDLEDOWN);
                    push_mouse(MOUSEEVENTF_MIDDLEUP);
                } else if (button == 2) {
                    push_mouse(MOUSEEVENTF_RIGHTDOWN);
                    push_mouse(MOUSEEVENTF_RIGHTUP);
                } else {
                    push_mouse(MOUSEEVENTF_LEFTDOWN);
                    push_mouse(MOUSEEVENTF_LEFTUP);
                }
                break;
            case 4: // right
                push_mouse(MOUSEEVENTF_RIGHTDOWN);
                push_mouse(MOUSEEVENTF_RIGHTUP);
                break;
            default:
                break;
        }
        (void)modifiers;
        if (!events.empty()) {
            SendInput(static_cast<UINT>(events.size()), events.data(), sizeof(INPUT));
        }
    }

    void inject_scroll(double dx, double dy, bool has_pos, double x, double y, uint8_t /*modifiers*/) {
        if (!std::isfinite(dx) || !std::isfinite(dy)) return;
        if (has_pos) {
            inject_pointer(0, x, y, 0, 0);
        }
        std::lock_guard<std::mutex> lock(input_mu_);
        std::vector<INPUT> events;
        if (std::abs(dy) >= 0.5) {
            INPUT inp{};
            inp.type = INPUT_MOUSE;
            inp.mi.dwFlags = MOUSEEVENTF_WHEEL;
            inp.mi.mouseData = static_cast<DWORD>(static_cast<int32_t>(std::llround(std::clamp(-dy * 3.0, -3000.0, 3000.0))));
            events.push_back(inp);
        }
        if (std::abs(dx) >= 0.5) {
            INPUT inp{};
            inp.type = INPUT_MOUSE;
            inp.mi.dwFlags = MOUSEEVENTF_HWHEEL;
            inp.mi.mouseData = static_cast<DWORD>(static_cast<int32_t>(std::llround(std::clamp(dx * 3.0, -3000.0, 3000.0))));
            events.push_back(inp);
        }
        if (!events.empty()) {
            SendInput(static_cast<UINT>(events.size()), events.data(), sizeof(INPUT));
        }
    }

    void inject_key(uint16_t vk_code) {
        inject_key_event(true, vk_code, 0, false);
        inject_key_event(false, vk_code, 0, false);
    }

    void inject_key_event(bool down, uint16_t vk_code, uint8_t modifiers, bool /*repeat*/) {
        if (down) {
            std::lock_guard<std::mutex> lock(state_mu_);
            last_typing_at_ = std::chrono::steady_clock::now();
            has_typing_ = true;
        }
        std::lock_guard<std::mutex> lock(input_mu_);
        INPUT inp{};
        inp.type = INPUT_KEYBOARD;
        inp.ki.wVk = vk_code;
        inp.ki.wScan = static_cast<WORD>(MapVirtualKeyW(vk_code, MAPVK_VK_TO_VSC));
        DWORD flags = down ? 0 : KEYEVENTF_KEYUP;
        if (is_extended_vk(vk_code)) {
            flags |= KEYEVENTF_EXTENDEDKEY;
        }
        inp.ki.dwFlags = flags;
        // Some viewers report Cmd/Ctrl only in the shortcut's modifier mask.
        if (down && (modifiers & 2) && (vk_code == 'C' || vk_code == 'X' || vk_code == 'V') &&
            !held_vks_.count(VK_LCONTROL) && !held_vks_.count(VK_RCONTROL) && !held_vks_.count(VK_CONTROL)) {
            INPUT chord[3]{};
            chord[0].type = INPUT_KEYBOARD;
            chord[0].ki.wVk = VK_LCONTROL;
            chord[1] = inp;
            chord[2] = chord[0];
            chord[2].ki.dwFlags = KEYEVENTF_KEYUP;
            SendInput(3, chord, sizeof(INPUT));
        } else {
            SendInput(1, &inp, sizeof(INPUT));
        }
        if (down) held_vks_.insert(vk_code);
        else held_vks_.erase(vk_code);
    }

    void inject_text(const uint16_t *utf16, size_t len) {
        if (!utf16 || len == 0 || len > 1024) return;
        {
            std::lock_guard<std::mutex> lock(state_mu_);
            last_typing_at_ = std::chrono::steady_clock::now();
            has_typing_ = true;
        }
        std::lock_guard<std::mutex> lock(input_mu_);
        std::vector<INPUT> events;
        events.reserve(len * 2);
        for (size_t i = 0; i < len; ++i) {
            INPUT down{};
            down.type = INPUT_KEYBOARD;
            down.ki.wScan = utf16[i];
            down.ki.dwFlags = KEYEVENTF_UNICODE;
            events.push_back(down);

            INPUT up{};
            up.type = INPUT_KEYBOARD;
            up.ki.wScan = utf16[i];
            up.ki.dwFlags = KEYEVENTF_UNICODE | KEYEVENTF_KEYUP;
            events.push_back(up);
        }
        if (!events.empty()) {
            SendInput(static_cast<UINT>(events.size()), events.data(), sizeof(INPUT));
        }
    }

    void inject_release() {
        std::lock_guard<std::mutex> lock(input_mu_);
        std::vector<INPUT> events;
        if (left_held_) {
            INPUT inp{};
            inp.type = INPUT_MOUSE;
            inp.mi.dwFlags = MOUSEEVENTF_LEFTUP;
            events.push_back(inp);
            left_held_ = false;
        }
        if (right_held_) {
            INPUT inp{};
            inp.type = INPUT_MOUSE;
            inp.mi.dwFlags = MOUSEEVENTF_RIGHTUP;
            events.push_back(inp);
            right_held_ = false;
        }
        if (middle_held_) {
            INPUT inp{};
            inp.type = INPUT_MOUSE;
            inp.mi.dwFlags = MOUSEEVENTF_MIDDLEUP;
            events.push_back(inp);
            middle_held_ = false;
        }
        for (uint16_t vk : held_vks_) {
            INPUT inp{};
            inp.type = INPUT_KEYBOARD;
            inp.ki.wVk = vk;
            inp.ki.wScan = static_cast<WORD>(MapVirtualKeyW(vk, MAPVK_VK_TO_VSC));
            inp.ki.dwFlags = KEYEVENTF_KEYUP | (is_extended_vk(vk) ? KEYEVENTF_EXTENDEDKEY : 0);
            events.push_back(inp);
        }
        held_vks_.clear();
        if (!events.empty()) {
            SendInput(static_cast<UINT>(events.size()), events.data(), sizeof(INPUT));
        }
    }

    void stop() {
        bool lock_host = false;
        {
            std::lock_guard<std::mutex> lock(state_mu_);
            if (stopped_) return;
            stopped_ = true;
            lock_host = streaming_ && lock_on_disconnect_;
            streaming_ = false;
        }
        {
            std::lock_guard<std::mutex> cb_lock(cb_mu_);
            ready_cb_ = nullptr;
            frame_cb_ = nullptr;
            video_cb_ = nullptr;
            ended_cb_ = nullptr;
            user_data_ = nullptr;
        }
        if (capture_thread_.joinable()) {
            capture_thread_.join();
        }
        inject_release();
        if (target_.isolated_topology) {
            restore_ccd_topology_global();
            target_.isolated_topology = false;
        }
        restore_display_mode(target_);
        if (lock_host) {
            LockWorkStation();
        }
    }

private:
    static bool is_extended_vk(uint16_t vk) {
        switch (vk) {
            case VK_LEFT: case VK_RIGHT: case VK_UP: case VK_DOWN:
            case VK_HOME: case VK_END: case VK_PRIOR: case VK_NEXT:
            case VK_INSERT: case VK_DELETE: case VK_LWIN: case VK_RWIN:
            case VK_RCONTROL: case VK_RMENU: case VK_DIVIDE:
                return true;
            default:
                return false;
        }
    }

    void emit_ready(uint32_t w, uint32_t h, uint32_t lw, uint32_t lh, double scale, uint8_t codec, bool vdisp) {
        std::lock_guard<std::mutex> lock(cb_mu_);
        if (ready_cb_ && user_data_) {
            ready_cb_(user_data_, w, h, lw, lh, scale, codec, vdisp ? 1 : 0);
        }
    }

    void emit_jpeg(const std::vector<uint8_t> &jpeg) {
        std::lock_guard<std::mutex> lock(cb_mu_);
        if (frame_cb_ && user_data_ && !jpeg.empty()) {
            frame_cb_(user_data_, jpeg.data(), jpeg.size());
        }
    }

    void emit_video(const std::vector<uint8_t> &pkt) {
        std::lock_guard<std::mutex> lock(cb_mu_);
        if (video_cb_ && user_data_ && !pkt.empty()) {
            video_cb_(user_data_, pkt.data(), pkt.size());
        }
    }

    void emit_ended(const char *code) {
        std::lock_guard<std::mutex> lock(cb_mu_);
        if (ended_cb_ && user_data_) {
            ended_cb_(user_data_, code ? code : "desktop_ended");
        }
    }

    struct WinTimerPeriodGuard {
        using TimePeriodFn = UINT (WINAPI *)(UINT);
        HMODULE winmm = nullptr;
        TimePeriodFn end_fn = nullptr;
        WinTimerPeriodGuard() {
            winmm = LoadLibraryW(L"winmm.dll");
            if (winmm) {
                auto begin_fn = reinterpret_cast<TimePeriodFn>(reinterpret_cast<void *>(GetProcAddress(winmm, "timeBeginPeriod")));
                auto ef = reinterpret_cast<TimePeriodFn>(reinterpret_cast<void *>(GetProcAddress(winmm, "timeEndPeriod")));
                if (begin_fn && ef && begin_fn(1) == 0) {
                    end_fn = ef;
                }
            }
        }
        ~WinTimerPeriodGuard() {
            if (end_fn) end_fn(1);
            if (winmm) FreeLibrary(winmm);
        }
    };

    struct PersistentGdiCapture {
        HDC mem_dc = nullptr;
        HBITMAP dib = nullptr;
        HGDIOBJ old_obj = nullptr;
        void *bits = nullptr;
        uint32_t w = 0;
        uint32_t h = 0;

        ~PersistentGdiCapture() { reset(); }

        void reset() {
            if (mem_dc && old_obj) {
                SelectObject(mem_dc, old_obj);
                old_obj = nullptr;
            }
            if (dib) {
                DeleteObject(dib);
                dib = nullptr;
            }
            if (mem_dc) {
                DeleteDC(mem_dc);
                mem_dc = nullptr;
            }
            bits = nullptr;
            w = 0;
            h = 0;
        }

        bool capture(const RECT &r, std::vector<uint8_t> &bgra, uint32_t &out_w, uint32_t &out_h, bool draw_cursor) {
            out_w = static_cast<uint32_t>(std::max<LONG>(2, r.right - r.left));
            out_h = static_cast<uint32_t>(std::max<LONG>(2, r.bottom - r.top));
            HDC screen_dc = GetDC(nullptr);
            if (!screen_dc) return false;

            if (!mem_dc || !dib || !bits || w != out_w || h != out_h) {
                reset();
                mem_dc = CreateCompatibleDC(screen_dc);
                if (!mem_dc) {
                    ReleaseDC(nullptr, screen_dc);
                    return false;
                }
                BITMAPINFO bmi{};
                bmi.bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
                bmi.bmiHeader.biWidth = static_cast<LONG>(out_w);
                bmi.bmiHeader.biHeight = -static_cast<LONG>(out_h);
                bmi.bmiHeader.biPlanes = 1;
                bmi.bmiHeader.biBitCount = 32;
                bmi.bmiHeader.biCompression = BI_RGB;
                dib = CreateDIBSection(mem_dc, &bmi, DIB_RGB_COLORS, &bits, nullptr, 0);
                if (!dib || !bits) {
                    reset();
                    ReleaseDC(nullptr, screen_dc);
                    return false;
                }
                old_obj = SelectObject(mem_dc, dib);
                w = out_w;
                h = out_h;
            }

            bool ok = false;
            if (BitBlt(mem_dc, 0, 0, static_cast<int>(out_w), static_cast<int>(out_h), screen_dc, r.left, r.top, SRCCOPY)) {
                if (draw_cursor) {
                    CURSORINFO ci{};
                    ci.cbSize = sizeof(ci);
                    if (GetCursorInfo(&ci) && (ci.flags & CURSOR_SHOWING)) {
                        DrawIconEx(mem_dc, ci.ptScreenPos.x - r.left, ci.ptScreenPos.y - r.top,
                                   ci.hCursor, 0, 0, 0, nullptr, DI_NORMAL);
                    }
                }
                bgra.resize(static_cast<size_t>(out_w) * out_h * 4);
                std::memcpy(bgra.data(), bits, bgra.size());
                ok = true;
            }
            ReleaseDC(nullptr, screen_dc);
            return ok;
        }
    };

    bool init_dxgi_duplication(
        ComPtr<ID3D11Device> &device,
        ComPtr<ID3D11DeviceContext> &ctx,
        ComPtr<IDXGIOutputDuplication> &dupl,
        ComPtr<ID3D11Texture2D> &staging,
        ComPtr<ID3D11Texture2D> &gpu_copy,
        uint32_t &out_w,
        uint32_t &out_h
    ) {
        D3D_FEATURE_LEVEL fl = D3D_FEATURE_LEVEL_11_0;
        UINT create_flags = D3D11_CREATE_DEVICE_VIDEO_SUPPORT | D3D11_CREATE_DEVICE_BGRA_SUPPORT;
        HRESULT hr = D3D11CreateDevice(nullptr, D3D_DRIVER_TYPE_HARDWARE, nullptr, create_flags, nullptr, 0,
                                       D3D11_SDK_VERSION, &device, &fl, &ctx);
        if (FAILED(hr)) {
            hr = D3D11CreateDevice(nullptr, D3D_DRIVER_TYPE_HARDWARE, nullptr, 0, nullptr, 0,
                                   D3D11_SDK_VERSION, &device, &fl, &ctx);
        }
        if (FAILED(hr) || !device || !ctx) {
            return false;
        }
        ComPtr<ID3D10Multithread> mt;
        if (SUCCEEDED(device.As(&mt)) && mt) {
            mt->SetMultithreadProtected(TRUE);
        }
        ComPtr<IDXGIDevice> dxgi_dev;
        if (FAILED(device.As(&dxgi_dev))) return false;
        ComPtr<IDXGIAdapter> adapter;
        if (FAILED(dxgi_dev->GetAdapter(&adapter))) return false;

        ComPtr<IDXGIOutput> matched_output;
        for (UINT idx = 0;; ++idx) {
            ComPtr<IDXGIOutput> out;
            if (adapter->EnumOutputs(idx, &out) == DXGI_ERROR_NOT_FOUND) break;
            DXGI_OUTPUT_DESC desc{};
            if (SUCCEEDED(out->GetDesc(&desc))) {
                if (!target_.device_name.empty() && target_.device_name == desc.DeviceName) {
                    matched_output = out;
                    break;
                }
                if (!matched_output) matched_output = out;
            }
        }
        if (!matched_output) return false;

        ComPtr<IDXGIOutput1> out1;
        if (FAILED(matched_output.As(&out1))) return false;
        if (FAILED(out1->DuplicateOutput(device.Get(), &dupl))) return false;

        DXGI_OUTDUPL_DESC dupl_desc{};
        dupl->GetDesc(&dupl_desc);
        out_w = dupl_desc.ModeDesc.Width;
        out_h = dupl_desc.ModeDesc.Height;

        D3D11_TEXTURE2D_DESC td{};
        td.Width = out_w;
        td.Height = out_h;
        td.MipLevels = 1;
        td.ArraySize = 1;
        td.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
        td.SampleDesc.Count = 1;
        td.Usage = D3D11_USAGE_STAGING;
        td.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
        if (FAILED(device->CreateTexture2D(&td, nullptr, &staging))) return false;

        // GPU-side BGRA copy texture for zero-copy VRAM VideoProcessor -> H.264 encode.
        D3D11_TEXTURE2D_DESC gtd = td;
        gtd.Usage = D3D11_USAGE_DEFAULT;
        gtd.CPUAccessFlags = 0;
        gtd.BindFlags = D3D11_BIND_SHADER_RESOURCE | D3D11_BIND_RENDER_TARGET;
        if (FAILED(device->CreateTexture2D(&gtd, nullptr, &gpu_copy))) {
            gpu_copy.Reset();
        }
        return true;
    }

    void run_capture_loop() {
        WinTimerPeriodGuard timer_guard;
        CoInitializeEx(nullptr, COINIT_MULTITHREADED);
        MFStartup(MF_VERSION);

        ComPtr<IWICImagingFactory> wic;
        CoCreateInstance(CLSID_WICImagingFactory, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(&wic));

        // 1) Resolve Virtual Display Driver (VDD) if installed, else primary display with auto-restore.
        {
            std::lock_guard<std::mutex> lock(state_mu_);
            std::wstring dev;
            if (use_virtual_display_ && find_virtual_display_device(dev)) {
                target_.device_name = dev;
                target_.is_virtual = true;
                if (virtual_display_mode_ == YURI_RD_VDISP_CURTAIN ||
                    virtual_display_mode_ == YURI_RD_VDISP_BLACKOUT) {
                    // Isolate VDD as the sole active desktop so all Windows apps consolidate onto it.
                    target_.isolated_topology = isolate_virtual_display_ccd(dev);
                }
            } else if (find_primary_display_device(dev)) {
                target_.device_name = dev;
                target_.is_virtual = false;
            }
            if (!target_.device_name.empty()) {
                target_.saved_mode.dmSize = sizeof(target_.saved_mode);
                if (EnumDisplaySettingsW(target_.device_name.c_str(), ENUM_CURRENT_SETTINGS, &target_.saved_mode)) {
                    target_.has_saved_mode = true;
                }
            }
            refresh_target_rect(target_);
            if (logical_w_ > 0 && logical_h_ > 0) {
                apply_display_mode_if_supported(target_, logical_w_, logical_h_);
            }
        }

        ComPtr<ID3D11Device> d3d_dev;
        ComPtr<ID3D11DeviceContext> d3d_ctx;
        ComPtr<IDXGIOutputDuplication> dupl;
        ComPtr<ID3D11Texture2D> staging;
        ComPtr<ID3D11Texture2D> gpu_copy;
        uint32_t dupl_w = 0, dupl_h = 0;
        bool use_dxgi = init_dxgi_duplication(d3d_dev, d3d_ctx, dupl, staging, gpu_copy, dupl_w, dupl_h);

        PersistentGdiCapture gdi_cap;
        WinH264Encoder encoder;
        uint32_t cur_stream_w = 0, cur_stream_h = 0;
        uint32_t video_seq = 0;
        std::vector<uint8_t> bgra_buf;
        std::vector<uint8_t> nv12_buf;
        std::vector<uint8_t> last_nv12;
        bool has_gpu_last_frame = false;
        bool static_refine_pending = false;
        auto last_capture = std::chrono::steady_clock::now();
        bool ready_sent = false;

        while (true) {
            bool stopped = false, streaming = false, use_h264 = false, zoomed = false;
            bool reconfig = false, force_kf = false, awaiting_ack = false, video_pending = false;
            bool congested = false, relay_video = false, has_typing = false;
            double rate_scale = 1.0;
            std::chrono::steady_clock::time_point last_typing_at{};
            uint8_t quality = YURI_RD_QUALITY_AUTO, cursor_mode = 0;
            uint32_t want_lw = 0, want_lh = 0, max_pw = 0, max_ph = 0;
            {
                std::lock_guard<std::mutex> lock(state_mu_);
                stopped = stopped_;
                streaming = streaming_;
                use_h264 = use_h264_;
                zoomed = zoomed_;
                quality = quality_preset_;
                cursor_mode = cursor_mode_;
                want_lw = logical_w_;
                want_lh = logical_h_;
                max_pw = max_pixel_w_;
                max_ph = max_pixel_h_;
                reconfig = reconfig_pending_;
                reconfig_pending_ = false;
                force_kf = force_keyframe_;
                force_keyframe_ = false;
                awaiting_ack = awaiting_ack_;
                video_pending = video_pending_;
                rate_scale = rate_scale_;
                congested = last_drain_congested_;
                relay_video = relay_video_;
                has_typing = has_typing_;
                last_typing_at = last_typing_at_;
            }
            if (stopped) break;

            if (reconfig) {
                if (want_lw > 0 && want_lh > 0) {
                    apply_display_mode_if_supported(target_, want_lw, want_lh);
                }
                encoder.reset();
                dupl.Reset();
                staging.Reset();
                gpu_copy.Reset();
                d3d_ctx.Reset();
                d3d_dev.Reset();
                has_gpu_last_frame = false;
                static_refine_pending = false;
                use_dxgi = init_dxgi_duplication(d3d_dev, d3d_ctx, dupl, staging, gpu_copy, dupl_w, dupl_h);
                ready_sent = false;
            }

            uint32_t src_w = use_dxgi && dupl_w > 0 ? dupl_w : static_cast<uint32_t>(std::max<LONG>(2, target_.rect.right - target_.rect.left));
            uint32_t src_h = use_dxgi && dupl_h > 0 ? dupl_h : static_cast<uint32_t>(std::max<LONG>(2, target_.rect.bottom - target_.rect.top));

            uint32_t sw = 0, sh = 0;
            compute_stream_dims(src_w, src_h, use_h264 || max_pw > 0, zoomed, max_pw, max_ph, sw, sh);
            double eff_scale = (quality == YURI_RD_QUALITY_AUTO) ? rate_scale : 1.0;
            uint32_t target_br = std::max<uint32_t>(400000u, static_cast<uint32_t>(std::llround(static_cast<double>(bitrate_for_quality(quality, sw, sh)) * eff_scale)));

            if (!ready_sent || sw != cur_stream_w || sh != cur_stream_h) {
                if (sw != cur_stream_w || sh != cur_stream_h) {
                    last_nv12.clear();
                    has_gpu_last_frame = false;
                }
                cur_stream_w = sw;
                cur_stream_h = sh;
                if (use_h264) {
                    encoder.update_gop_seconds(relay_video ? 6u : 2u);
                    uint32_t fps = fps_for_quality(quality);
                    if (!encoder.init(sw, sh, fps, target_br, use_dxgi ? d3d_dev.Get() : nullptr, use_dxgi ? d3d_ctx.Get() : nullptr)) {
                        use_h264 = false;
                        std::lock_guard<std::mutex> lock(state_mu_);
                        use_h264_ = false;
                    }
                }
                emit_ready(sw, sh, src_w, src_h, 1.0, use_h264 ? YURI_RD_CODEC_H264 : YURI_RD_CODEC_JPEG, target_.is_virtual);
                ready_sent = true;
            } else if (use_h264) {
                encoder.update_gop_seconds(relay_video ? 6u : 2u);
                encoder.update_bitrate(target_br);
            }

            if (!streaming || (use_h264 ? video_pending : awaiting_ack)) {
                std::this_thread::sleep_for(std::chrono::milliseconds(use_h264 ? 4 : 16));
                continue;
            }

            auto now = std::chrono::steady_clock::now();
            auto idle_ms = std::chrono::duration_cast<std::chrono::milliseconds>(now - last_capture).count();
            int64_t typing_quiet_ms = has_typing
                ? std::chrono::duration_cast<std::chrono::milliseconds>(now - last_typing_at).count()
                : 10000;
            int64_t refine_delay_ms = relay_video ? 1200 : (congested ? YURI_RD_STATIC_REFINE_CONGESTED_MS : YURI_RD_STATIC_REFINE_MS);
            bool typing_defer = relay_video && typing_quiet_ms < 2000;
            bool do_static_refine = use_h264 && static_refine_pending && !typing_defer && idle_ms >= refine_delay_ms &&
                                    (has_gpu_last_frame || !last_nv12.empty());
            int64_t keepalive_kf_ms = relay_video ? 12000 : 4000;
            if (use_h264 && (has_gpu_last_frame || !last_nv12.empty()) && idle_ms >= keepalive_kf_ms) {
                force_kf = true;
            }
            if ((force_kf || do_static_refine) && use_h264) {
                encoder.request_keyframe();
            }

            bool got_frame = false;
            bool encoded_gpu = false;
            uint32_t cap_w = 0, cap_h = 0, cap_pitch = 0;
            const uint8_t *cap_ptr = nullptr;
            D3D11_MAPPED_SUBRESOURCE mapped{};
            bool staging_mapped = false;

            if (use_dxgi && dupl) {
                DXGI_OUTDUPL_FRAME_INFO info{};
                ComPtr<IDXGIResource> res;
                DWORD wait_ms = (force_kf || do_static_refine) ? 0u : 16u;
                HRESULT hr = dupl->AcquireNextFrame(wait_ms, &info, &res);
                if (hr == DXGI_ERROR_ACCESS_LOST) {
                    dupl.Reset();
                    staging.Reset();
                    gpu_copy.Reset();
                    d3d_ctx.Reset();
                    d3d_dev.Reset();
                    encoder.reset();
                    has_gpu_last_frame = false;
                    ready_sent = false;
                    use_dxgi = init_dxgi_duplication(d3d_dev, d3d_ctx, dupl, staging, gpu_copy, dupl_w, dupl_h);
                    continue;
                }
                if (SUCCEEDED(hr) && res) {
                    ComPtr<ID3D11Texture2D> tex;
                    if (SUCCEEDED(res.As(&tex)) && tex) {
                        if (use_h264 && encoder.gpu_active() && gpu_copy) {
                            d3d_ctx->CopyResource(gpu_copy.Get(), tex.Get());
                            dupl->ReleaseFrame();
                            has_gpu_last_frame = true;
                            std::vector<uint8_t> annex_b;
                            bool is_kf = false, has_ps = false;
                            if (encoder.encode_gpu_texture(d3d_dev.Get(), d3d_ctx.Get(), gpu_copy.Get(), dupl_w, dupl_h, annex_b, is_kf, has_ps)) {
                                last_capture = std::chrono::steady_clock::now();
                                static_refine_pending = true;
                                send_yr_h264(annex_b, cur_stream_w, cur_stream_h, is_kf, has_ps, ++video_seq);
                                encoded_gpu = true;
                            } else {
                                // GPU VRAM encode failed — fall back seamlessly to CPU staging path.
                                encoder.disable_gpu();
                                d3d_ctx->CopyResource(staging.Get(), gpu_copy.Get());
                                if (SUCCEEDED(d3d_ctx->Map(staging.Get(), 0, D3D11_MAP_READ, 0, &mapped))) {
                                    staging_mapped = true;
                                    cap_ptr = static_cast<const uint8_t *>(mapped.pData);
                                    cap_w = dupl_w;
                                    cap_h = dupl_h;
                                    cap_pitch = mapped.RowPitch;
                                    got_frame = true;
                                }
                            }
                        } else {
                            d3d_ctx->CopyResource(staging.Get(), tex.Get());
                            dupl->ReleaseFrame();
                            if (SUCCEEDED(d3d_ctx->Map(staging.Get(), 0, D3D11_MAP_READ, 0, &mapped))) {
                                staging_mapped = true;
                                cap_ptr = static_cast<const uint8_t *>(mapped.pData);
                                cap_w = dupl_w;
                                cap_h = dupl_h;
                                cap_pitch = mapped.RowPitch;
                                got_frame = true;
                            }
                        }
                    } else {
                        dupl->ReleaseFrame();
                    }
                } else if ((force_kf || do_static_refine) && use_h264) {
                    if (do_static_refine) {
                        uint32_t burst_br = std::max(target_br, (static_cast<uint64_t>(cur_stream_w) * cur_stream_h > 1920ull * 1080ull) ? 20000000u : 14000000u);
                        encoder.update_bitrate(burst_br);
                    }
                    std::vector<uint8_t> annex_b;
                    bool is_kf = false, has_ps = false;
                    bool ok = false;
                    if (encoder.gpu_active() && has_gpu_last_frame && gpu_copy) {
                        ok = encoder.encode_gpu_texture(d3d_dev.Get(), d3d_ctx.Get(), gpu_copy.Get(), dupl_w, dupl_h, annex_b, is_kf, has_ps);
                    } else if (!last_nv12.empty()) {
                        ok = encoder.encode_nv12(last_nv12.data(), last_nv12.size(), annex_b, is_kf, has_ps);
                    }
                    if (do_static_refine) {
                        encoder.update_bitrate(target_br);
                        static_refine_pending = false;
                    }
                    if (ok) {
                        last_capture = std::chrono::steady_clock::now();
                        send_yr_h264(annex_b, cur_stream_w, cur_stream_h, is_kf, has_ps, ++video_seq);
                    }
                    continue;
                }
            } else {
                if (gdi_cap.capture(target_.rect, bgra_buf, cap_w, cap_h, cursor_mode == 0)) {
                    cap_ptr = bgra_buf.data();
                    cap_pitch = cap_w * 4;
                    got_frame = true;
                }
                std::this_thread::sleep_for(std::chrono::milliseconds(1000 / std::max<uint32_t>(1, fps_for_quality(quality))));
            }

            if (encoded_gpu || !got_frame || !cap_ptr) continue;

            if (use_h264) {
                size_t nv12_sz = static_cast<size_t>(cur_stream_w) * cur_stream_h * 3 / 2;
                nv12_buf.resize(nv12_sz);
                bgra_to_nv12_scaled(cap_ptr, cap_w, cap_h, cap_pitch, nv12_buf.data(), cur_stream_w, cur_stream_h);
                if (staging_mapped) {
                    d3d_ctx->Unmap(staging.Get(), 0);
                    staging_mapped = false;
                }
                last_capture = std::chrono::steady_clock::now();
                last_nv12.swap(nv12_buf);
                std::vector<uint8_t> annex_b;
                bool is_kf = false, has_ps = false;
                if (encoder.encode_nv12(last_nv12.data(), last_nv12.size(), annex_b, is_kf, has_ps)) {
                    static_refine_pending = true;
                    send_yr_h264(annex_b, cur_stream_w, cur_stream_h, is_kf, has_ps, ++video_seq);
                }
            } else {
                std::vector<uint8_t> jpeg;
                float q = zoomed ? 0.78f : 0.68f;
                if (quality == YURI_RD_QUALITY_HIGH) q = std::max(q, 0.82f);
                else if (quality == YURI_RD_QUALITY_SAVER) q = std::min(q, 0.45f);
                bool encoded = encode_bgra_jpeg_wic(wic.Get(), cap_ptr, cap_w, cap_h, cap_pitch, q, jpeg);
                if (staging_mapped) {
                    d3d_ctx->Unmap(staging.Get(), 0);
                    staging_mapped = false;
                }
                if (encoded && !jpeg.empty()) {
                    {
                        std::lock_guard<std::mutex> lock(state_mu_);
                        awaiting_ack_ = true;
                    }
                    emit_jpeg(jpeg);
                }
            }
        }

        encoder.reset();
        gdi_cap.reset();
        dupl.Reset();
        staging.Reset();
        gpu_copy.Reset();
        d3d_ctx.Reset();
        d3d_dev.Reset();
        wic.Reset();
        MFShutdown();
        CoUninitialize();
    }

    static uint64_t sample_host_caret(const RECT &r) {
        LONG w = r.right - r.left;
        LONG h = r.bottom - r.top;
        if (w <= 0 || h <= 0) return 0;
        GUITHREADINFO info{};
        info.cbSize = sizeof(info);
        if (!GetGUIThreadInfo(0, &info) || !info.hwndCaret) return 0;
        POINT pt{ info.rcCaret.left, info.rcCaret.bottom };
        if (!ClientToScreen(info.hwndCaret, &pt)) return 0;
        if (!PtInRect(&r, pt)) return 0;
        LONG ch = std::max<LONG>(0, info.rcCaret.bottom - info.rcCaret.top);
        uint32_t nx = static_cast<uint32_t>(MulDiv(pt.x - r.left, 65535, w));
        uint32_t ny = static_cast<uint32_t>(MulDiv(pt.y - r.top, 65535, h));
        uint16_t nh = static_cast<uint16_t>(std::min<int>(65535, MulDiv(ch, 65535, h)));
        return (static_cast<uint64_t>(nh) << 32) | (static_cast<uint64_t>(nx & 0xffffu) << 16) | static_cast<uint64_t>(ny & 0xffffu);
    }

    void send_yr_h264(
        const std::vector<uint8_t> &annex_b,
        uint32_t w,
        uint32_t h,
        bool is_kf,
        bool has_sps_pps,
        uint32_t seq
    ) {
        if (annex_b.empty() || 16 + annex_b.size() > YURI_RD_MAX_VIDEO_FRAME_BYTES) {
            if (!is_kf) force_keyframe();
            return;
        }
        uint64_t caret = sample_host_caret(target_.rect);
        size_t prefix = (caret != 0 && 16 + static_cast<size_t>(YURI_RD_CARET_LINE_SIZE) + annex_b.size() <= YURI_RD_MAX_VIDEO_FRAME_BYTES)
            ? static_cast<size_t>(YURI_RD_CARET_LINE_SIZE)
            : 0u;
        std::vector<uint8_t> pkt(16 + prefix + annex_b.size());
        pkt[0] = 'Y';
        pkt[1] = 'R';
        pkt[2] = 0x01;
        pkt[3] = YURI_RD_CODEC_H264;
        pkt[4] = static_cast<uint8_t>((is_kf ? 0x01 : 0x00) | (has_sps_pps ? 0x02 : 0x00) | (target_.is_virtual ? 0x04 : 0x00));
        pkt[5] = 0x00;
        pkt[6] = static_cast<uint8_t>((w >> 8) & 0xFF);
        pkt[7] = static_cast<uint8_t>(w & 0xFF);
        pkt[8] = static_cast<uint8_t>((h >> 8) & 0xFF);
        pkt[9] = static_cast<uint8_t>(h & 0xFF);
        pkt[10] = static_cast<uint8_t>((seq >> 24) & 0xFF);
        pkt[11] = static_cast<uint8_t>((seq >> 16) & 0xFF);
        pkt[12] = static_cast<uint8_t>((seq >> 8) & 0xFF);
        pkt[13] = static_cast<uint8_t>(seq & 0xFF);
        pkt[14] = 0x00;
        pkt[15] = 0x00;
        if (prefix > 0) {
            yuri_rd_write_caret_line(pkt.data() + 16, static_cast<uint32_t>(caret & 0xffffffffu), static_cast<uint16_t>(caret >> 32));
        }
        std::memcpy(pkt.data() + 16 + prefix, annex_b.data(), annex_b.size());
        emit_video(pkt);
    }

    std::mutex state_mu_;
    std::mutex cb_mu_;
    std::mutex input_mu_;
    std::thread capture_thread_;

    bool stopped_ = false;
    bool streaming_ = false;
    bool zoomed_ = false;
    uint8_t virtual_display_mode_ = YURI_RD_VDISP_CURTAIN;
    bool use_virtual_display_ = true;
    bool prefer_h264_ = true;
    bool use_h264_ = true;
    uint8_t cursor_mode_ = 0;
    uint8_t quality_preset_ = YURI_RD_QUALITY_AUTO;
    uint32_t logical_w_ = 1440;
    uint32_t logical_h_ = 900;
    bool hi_dpi_ = false;
    uint32_t max_pixel_w_ = 2560;
    uint32_t max_pixel_h_ = 1440;
    bool reconfig_pending_ = false;
    bool force_keyframe_ = true;
    bool awaiting_ack_ = false;
    bool video_pending_ = false;
    bool relay_video_ = false;
    bool has_typing_ = false;
    std::chrono::steady_clock::time_point last_typing_at_{};
    bool last_drain_congested_ = false;
    bool lock_on_disconnect_ = false;
    double rate_scale_ = 1.0;

    DisplayTarget target_;
    YuriRdReadyCb ready_cb_ = nullptr;
    YuriRdFrameCb frame_cb_ = nullptr;
    YuriRdVideoCb video_cb_ = nullptr;
    YuriRdEndedCb ended_cb_ = nullptr;
    void *user_data_ = nullptr;

    bool left_held_ = false;
    bool right_held_ = false;
    bool middle_held_ = false;
    std::set<uint16_t> held_vks_;
};

// ---- Windows Viewer Decoder (Media Foundation H.264 Decoder + WIC JPEG Decoder -> BGRA) ----

class WinViewerDecoder {
public:
    WinViewerDecoder() {
        CoInitializeEx(nullptr, COINIT_MULTITHREADED);
        MFStartup(MF_VERSION);
        CoCreateInstance(CLSID_WICImagingFactory, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(&wic_));
    }

    ~WinViewerDecoder() {
        flush_h264();
        wic_.Reset();
        MFShutdown();
        CoUninitialize();
    }

    void flush_h264() {
        std::lock_guard<std::mutex> lock(mu_);
        if (mft_) {
            mft_->ProcessMessage(MFT_MESSAGE_COMMAND_FLUSH, 0);
            mft_.Reset();
        }
        out_w_ = 0;
        out_h_ = 0;
        out_stride_ = 0;
    }

    bool decode_jpeg(const uint8_t *jpeg, size_t len, uint32_t &w, uint32_t &h, std::vector<uint8_t> &bgra) {
        std::lock_guard<std::mutex> lock(mu_);
        if (!wic_ || !jpeg || len == 0) return false;
        ComPtr<IWICStream> stream;
        if (FAILED(wic_->CreateStream(&stream))) return false;
        if (FAILED(stream->InitializeFromMemory(const_cast<BYTE *>(jpeg), static_cast<DWORD>(len)))) return false;
        ComPtr<IWICBitmapDecoder> decoder;
        if (FAILED(wic_->CreateDecoderFromStream(stream.Get(), nullptr, WICDecodeMetadataCacheOnDemand, &decoder))) return false;
        ComPtr<IWICBitmapFrameDecode> frame;
        if (FAILED(decoder->GetFrame(0, &frame))) return false;
        UINT fw = 0, fh = 0;
        if (FAILED(frame->GetSize(&fw, &fh)) || fw == 0 || fh == 0) return false;
        ComPtr<IWICFormatConverter> conv;
        if (FAILED(wic_->CreateFormatConverter(&conv))) return false;
        if (FAILED(conv->Initialize(frame.Get(), GUID_WICPixelFormat32bppBGRA, WICBitmapDitherTypeNone, nullptr, 0.0, WICBitmapPaletteTypeCustom))) return false;
        w = fw;
        h = fh;
        bgra.resize(static_cast<size_t>(fw) * fh * 4);
        return SUCCEEDED(conv->CopyPixels(nullptr, fw * 4, static_cast<UINT>(bgra.size()), bgra.data()));
    }

    bool decode_h264(const uint8_t *annex_b, size_t len, uint32_t &w, uint32_t &h, std::vector<uint8_t> &bgra) {
        std::lock_guard<std::mutex> lock(mu_);
        if (!annex_b || len < 4) return false;
        if (!mft_ && !init_h264_decoder()) return false;

        ComPtr<IMFMediaBuffer> in_buf;
        if (FAILED(MFCreateMemoryBuffer(static_cast<DWORD>(len), &in_buf))) return false;
        BYTE *dst = nullptr;
        if (FAILED(in_buf->Lock(&dst, nullptr, nullptr))) return false;
        std::memcpy(dst, annex_b, len);
        in_buf->Unlock();
        in_buf->SetCurrentLength(static_cast<DWORD>(len));

        ComPtr<IMFSample> in_sample;
        if (FAILED(MFCreateSample(&in_sample))) return false;
        in_sample->AddBuffer(in_buf.Get());
        in_sample->SetSampleTime(pts_++ * 166667LL);

        HRESULT hr = mft_->ProcessInput(0, in_sample.Get(), 0);
        if (FAILED(hr) && hr != MF_E_NOTACCEPTING) return false;

        for (int tries = 0; tries < 4; ++tries) {
            MFT_OUTPUT_STREAM_INFO osi{};
            mft_->GetOutputStreamInfo(0, &osi);
            bool provides = (osi.dwFlags & (MFT_OUTPUT_STREAM_PROVIDES_SAMPLES | MFT_OUTPUT_STREAM_CAN_PROVIDE_SAMPLES)) != 0;
            MFT_OUTPUT_DATA_BUFFER odb{};
            ComPtr<IMFSample> out_sample;
            if (!provides) {
                ComPtr<IMFMediaBuffer> ob;
                DWORD bsz = std::max<DWORD>(osi.cbSize, std::max<DWORD>(out_w_, 1920) * std::max<DWORD>(out_h_, 1080) * 2);
                if (FAILED(MFCreateMemoryBuffer(bsz, &ob)) || FAILED(MFCreateSample(&out_sample))) return false;
                out_sample->AddBuffer(ob.Get());
                odb.pSample = out_sample.Get();
            }
            DWORD status = 0;
            HRESULT ohr = mft_->ProcessOutput(0, 1, &odb, &status);
            if (odb.pEvents) odb.pEvents->Release();
            if (ohr == MF_E_TRANSFORM_STREAM_CHANGE) {
                select_nv12_output_type();
                continue;
            }
            if (ohr == MF_E_TRANSFORM_NEED_MORE_INPUT || FAILED(ohr) || !odb.pSample) {
                break;
            }
            ComPtr<IMFMediaBuffer> contig;
            bool decoded = false;
            if (SUCCEEDED(odb.pSample->ConvertToContiguousBuffer(&contig)) && contig) {
                BYTE *ptr = nullptr;
                DWORD cur_len = 0;
                if (SUCCEEDED(contig->Lock(&ptr, nullptr, &cur_len)) && ptr && out_w_ > 0 && out_h_ > 0) {
                    uint32_t stride = out_stride_ >= out_w_ ? out_stride_ : out_w_;
                    if (cur_len >= static_cast<DWORD>(stride * out_h_ * 3 / 2)) {
                        w = out_w_;
                        h = out_h_;
                        bgra.resize(static_cast<size_t>(w) * h * 4);
                        nv12_to_bgra(ptr, w, h, stride, bgra.data());
                        decoded = true;
                    }
                    contig->Unlock();
                }
            }
            if (provides && odb.pSample) odb.pSample->Release();
            if (decoded) return true;
        }
        return false;
    }

private:
    bool init_h264_decoder() {
        MFT_REGISTER_TYPE_INFO in_info{MFMediaType_Video, MFVideoFormat_H264};
        MFT_REGISTER_TYPE_INFO out_info{MFMediaType_Video, MFVideoFormat_NV12};
        IMFActivate **acts = nullptr;
        UINT32 count = 0;
        if (FAILED(MFTEnumEx(MFT_CATEGORY_VIDEO_DECODER,
                             MFT_ENUM_FLAG_SYNCMFT | MFT_ENUM_FLAG_HARDWARE | MFT_ENUM_FLAG_SORTANDFILTER,
                             &in_info, &out_info, &acts, &count))) {
            return false;
        }
        for (UINT32 i = 0; i < count; ++i) {
            ComPtr<IMFTransform> cand;
            if (SUCCEEDED(acts[i]->ActivateObject(IID_PPV_ARGS(&cand))) && cand) {
                ComPtr<IMFAttributes> attrs;
                if (SUCCEEDED(cand->GetAttributes(&attrs)) && attrs) {
                    attrs->SetUINT32(CODECAPI_AVLowLatencyMode, TRUE);
                }
                ComPtr<IMFMediaType> in_type;
                if (SUCCEEDED(MFCreateMediaType(&in_type))) {
                    in_type->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video);
                    in_type->SetGUID(MF_MT_SUBTYPE, MFVideoFormat_H264);
                    if (SUCCEEDED(cand->SetInputType(0, in_type.Get(), 0))) {
                        mft_ = cand;
                        select_nv12_output_type();
                        mft_->ProcessMessage(MFT_MESSAGE_NOTIFY_BEGIN_STREAMING, 0);
                        mft_->ProcessMessage(MFT_MESSAGE_NOTIFY_START_OF_STREAM, 0);
                        break;
                    }
                }
            }
        }
        for (UINT32 i = 0; i < count; ++i) acts[i]->Release();
        CoTaskMemFree(acts);
        return mft_ != nullptr;
    }

    void select_nv12_output_type() {
        if (!mft_) return;
        for (DWORD idx = 0;; ++idx) {
            ComPtr<IMFMediaType> mt;
            if (FAILED(mft_->GetOutputAvailableType(0, idx, &mt))) break;
            GUID sub{};
            if (SUCCEEDED(mt->GetGUID(MF_MT_SUBTYPE, &sub)) && sub == MFVideoFormat_NV12) {
                if (SUCCEEDED(mft_->SetOutputType(0, mt.Get(), 0))) {
                    UINT32 w = 0, h = 0;
                    if (SUCCEEDED(MFGetAttributeSize(mt.Get(), MF_MT_FRAME_SIZE, &w, &h))) {
                        out_w_ = w;
                        out_h_ = h;
                    }
                    UINT32 stride = 0;
                    if (SUCCEEDED(mt->GetUINT32(MF_MT_DEFAULT_STRIDE, &stride))) {
                        out_stride_ = stride;
                    } else {
                        out_stride_ = out_w_;
                    }
                    break;
                }
            }
        }
    }

    std::mutex mu_;
    ComPtr<IWICImagingFactory> wic_;
    ComPtr<IMFTransform> mft_;
    uint32_t out_w_ = 0;
    uint32_t out_h_ = 0;
    uint32_t out_stride_ = 0;
    LONGLONG pts_ = 0;
};

// ---- C-ABI Exports ----

extern "C" {

void yuri_rd_check_permissions(uint8_t *out_screen, uint8_t *out_accessibility) {
    if (out_screen) *out_screen = 1;
    if (out_accessibility) *out_accessibility = 1;
}

uint8_t yuri_rd_has_virtual_display_driver(void) {
    std::wstring dev;
    return find_virtual_display_device(dev) ? 1 : 0;
}

void yuri_rd_request_permission(uint32_t /*kind*/) {}

uint8_t *yuri_rd_local_ipv4_addrs(size_t *out_len) {
    if (out_len) *out_len = 0;
    ULONG buf_len = 16384;
    std::vector<uint8_t> buf(buf_len);
    auto *addrs = reinterpret_cast<PIP_ADAPTER_ADDRESSES>(buf.data());
    ULONG res = GetAdaptersAddresses(AF_INET, GAA_FLAG_SKIP_ANYCAST | GAA_FLAG_SKIP_MULTICAST | GAA_FLAG_SKIP_DNS_SERVER,
                                     nullptr, addrs, &buf_len);
    if (res == ERROR_BUFFER_OVERFLOW) {
        buf.resize(buf_len);
        addrs = reinterpret_cast<PIP_ADAPTER_ADDRESSES>(buf.data());
        res = GetAdaptersAddresses(AF_INET, GAA_FLAG_SKIP_ANYCAST | GAA_FLAG_SKIP_MULTICAST | GAA_FLAG_SKIP_DNS_SERVER,
                                   nullptr, addrs, &buf_len);
    }
    if (res != NO_ERROR) return nullptr;

    std::string joined;
    std::set<std::string> seen;
    for (PIP_ADAPTER_ADDRESSES cur = addrs; cur != nullptr; cur = cur->Next) {
        if (cur->OperStatus != IfOperStatusUp || cur->IfType == IF_TYPE_SOFTWARE_LOOPBACK) continue;
        for (PIP_ADAPTER_UNICAST_ADDRESS ua = cur->FirstUnicastAddress; ua != nullptr; ua = ua->Next) {
            if (!ua->Address.lpSockaddr || ua->Address.lpSockaddr->sa_family != AF_INET) continue;
            auto *sin = reinterpret_cast<sockaddr_in *>(ua->Address.lpSockaddr);
            uint32_t ip = ntohl(sin->sin_addr.s_addr);
            uint8_t a = static_cast<uint8_t>((ip >> 24) & 0xFF);
            uint8_t b = static_cast<uint8_t>((ip >> 16) & 0xFF);
            if (a == 127 || a == 0 || (a == 169 && b == 254)) continue;
            char text[INET_ADDRSTRLEN]{};
            if (inet_ntop(AF_INET, &sin->sin_addr, text, sizeof(text))) {
                std::string s(text);
                if (seen.insert(s).second) {
                    if (!joined.empty()) joined.push_back('\n');
                    joined.append(s);
                }
            }
        }
    }
    if (joined.empty()) return nullptr;
    auto *copy = static_cast<uint8_t *>(std::malloc(joined.size()));
    if (!copy) return nullptr;
    std::memcpy(copy, joined.data(), joined.size());
    if (out_len) *out_len = joined.size();
    return copy;
}

uint64_t yuri_rd_clipboard_revision() { return GetClipboardSequenceNumber(); }

// A non-null owner is required after EmptyClipboard. Create it on this worker.
static bool publish_clipboard(UINT format, HGLOBAL data, HGLOBAL png = nullptr) {
    HWND owner = CreateWindowExW(0, L"STATIC", L"", 0, 0, 0, 0, 0, HWND_MESSAGE, nullptr, nullptr, nullptr);
    bool ok = false;
    if (owner && OpenClipboard(owner)) {
        ok = EmptyClipboard() && SetClipboardData(format, data);
        if (ok && png && SetClipboardData(RegisterClipboardFormatW(L"PNG"), png)) png = nullptr;
        CloseClipboard();
    }
    if (owner) DestroyWindow(owner);
    if (!ok) GlobalFree(data);
    if (png) GlobalFree(png);
    return ok;
}

struct ClipboardWic {
    HRESULT init = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
    ComPtr<IWICImagingFactory> factory;
    ClipboardWic() {
        CoCreateInstance(CLSID_WICImagingFactory, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(&factory));
    }
    ~ClipboardWic() {
        factory.Reset();
        if (SUCCEEDED(init)) CoUninitialize();
    }
};

uint8_t *yuri_rd_clipboard_png(size_t *out_len) {
    constexpr size_t limit = 8 * 1024 * 1024;
    if (!IsClipboardFormatAvailable(CF_BITMAP) && !IsClipboardFormatAvailable(RegisterClipboardFormatW(L"PNG"))) return nullptr;
    ClipboardWic wic;
    if (!wic.factory || !OpenClipboard(nullptr)) return nullptr;
    HANDLE raw = GetClipboardData(RegisterClipboardFormatW(L"PNG"));
    if (raw && GlobalSize(raw) > 0 && GlobalSize(raw) <= limit) {
        size_t size = GlobalSize(raw);
        if (auto *bytes = GlobalLock(raw)) {
            auto *copy = static_cast<uint8_t *>(std::malloc(size));
            if (copy) std::memcpy(copy, bytes, size);
            GlobalUnlock(raw);
            CloseClipboard();
            *out_len = size;
            return copy;
        }
    }
    auto bitmap = static_cast<HBITMAP>(GetClipboardData(CF_BITMAP));
    ComPtr<IWICBitmap> source;
    if (bitmap) wic.factory->CreateBitmapFromHBITMAP(bitmap, nullptr, WICBitmapIgnoreAlpha, &source);
    CloseClipboard();
    UINT w = 0, h = 0;
    if (!source || FAILED(source->GetSize(&w, &h)) || uint64_t(w) * h > 32000000) return nullptr;
    ComPtr<IStream> stream;
    ComPtr<IWICBitmapEncoder> encoder;
    ComPtr<IWICBitmapFrameEncode> frame;
    STATSTG stat{};
    if (FAILED(CreateStreamOnHGlobal(nullptr, TRUE, &stream)) ||
        FAILED(wic.factory->CreateEncoder(GUID_ContainerFormatPng, nullptr, &encoder)) ||
        FAILED(encoder->Initialize(stream.Get(), WICBitmapEncoderNoCache)) ||
        FAILED(encoder->CreateNewFrame(&frame, nullptr)) || FAILED(frame->Initialize(nullptr)) ||
        FAILED(frame->WriteSource(source.Get(), nullptr)) || FAILED(frame->Commit()) || FAILED(encoder->Commit()) ||
        FAILED(stream->Stat(&stat, STATFLAG_NONAME)) || !stat.cbSize.QuadPart || stat.cbSize.QuadPart > limit ||
        FAILED(stream->Seek({}, STREAM_SEEK_SET, nullptr))) return nullptr;
    *out_len = stat.cbSize.LowPart;
    auto *copy = static_cast<uint8_t *>(std::malloc(*out_len));
    if (!copy || stream->Read(copy, stat.cbSize.LowPart, nullptr) != S_OK) {
        std::free(copy);
        return nullptr;
    }
    return copy;
}

bool yuri_rd_clipboard_set_png(const uint8_t *bytes, size_t len) {
    ClipboardWic wic;
    ComPtr<IWICStream> stream;
    ComPtr<IWICBitmapDecoder> decoder;
    ComPtr<IWICBitmapFrameDecode> frame;
    ComPtr<IWICFormatConverter> conv;
    UINT w = 0, h = 0;
    if (!wic.factory || FAILED(wic.factory->CreateStream(&stream)) ||
        FAILED(stream->InitializeFromMemory(const_cast<BYTE *>(bytes), static_cast<DWORD>(len))) ||
        FAILED(wic.factory->CreateDecoderFromStream(stream.Get(), nullptr, WICDecodeMetadataCacheOnDemand, &decoder)) ||
        FAILED(decoder->GetFrame(0, &frame)) || FAILED(frame->GetSize(&w, &h)) || !w || !h || uint64_t(w) * h > 32000000 ||
        FAILED(wic.factory->CreateFormatConverter(&conv)) ||
        FAILED(conv->Initialize(frame.Get(), GUID_WICPixelFormat32bppBGRA, WICBitmapDitherTypeNone, nullptr, 0, WICBitmapPaletteTypeCustom))) return false;
    HGLOBAL dib = GlobalAlloc(GHND, sizeof(BITMAPINFOHEADER) + w * h * 4);
    auto *header = static_cast<BITMAPINFOHEADER *>(GlobalLock(dib));
    if (!header) { GlobalFree(dib); return false; }
    header->biSize = sizeof(*header);
    header->biWidth = static_cast<LONG>(w);
    header->biHeight = -static_cast<LONG>(h);
    header->biPlanes = 1;
    header->biBitCount = 32;
    HRESULT hr = conv->CopyPixels(nullptr, w * 4, w * h * 4, reinterpret_cast<BYTE *>(header + 1));
    GlobalUnlock(dib);
    if (FAILED(hr)) { GlobalFree(dib); return false; }
    HGLOBAL png = GlobalAlloc(GHND, len);
    if (auto *dst = GlobalLock(png)) {
        std::memcpy(dst, bytes, len);
        GlobalUnlock(png);
    } else { GlobalFree(png); png = nullptr; }
    return publish_clipboard(CF_DIB, dib, png);
}

uint8_t *yuri_rd_clipboard_get(size_t *out_len) {
    if (out_len) *out_len = 0;
    if (!OpenClipboard(nullptr)) return nullptr;
    HANDLE data = GetClipboardData(CF_UNICODETEXT);
    std::string utf8;
    if (data) {
        auto *wide = static_cast<const wchar_t *>(GlobalLock(data));
        if (wide) {
            size_t count = wcsnlen(wide, GlobalSize(data) / sizeof(wchar_t));
            if (count && count <= YURI_RD_MAX_CLIPBOARD_BYTES) {
                int needed = WideCharToMultiByte(CP_UTF8, 0, wide, static_cast<int>(count), nullptr, 0, nullptr, nullptr);
                if (needed > 0 && static_cast<size_t>(needed) <= YURI_RD_MAX_CLIPBOARD_BYTES) {
                    utf8.resize(needed);
                    WideCharToMultiByte(CP_UTF8, 0, wide, static_cast<int>(count), utf8.data(), needed, nullptr, nullptr);
                }
            }
            GlobalUnlock(data);
        }
    }
    CloseClipboard();
    if (utf8.empty()) return nullptr;
    size_t len = std::min(utf8.size(), YURI_RD_MAX_CLIPBOARD_BYTES);
    auto *copy = static_cast<uint8_t *>(std::malloc(len));
    if (!copy) return nullptr;
    std::memcpy(copy, utf8.data(), len);
    if (out_len) *out_len = len;
    return copy;
}

bool yuri_rd_clipboard_set(const uint8_t *utf8, size_t len) {
    if (!utf8 || len > YURI_RD_MAX_CLIPBOARD_BYTES) return false;
    int wlen = MultiByteToWideChar(CP_UTF8, 0, reinterpret_cast<const char *>(utf8), static_cast<int>(len), nullptr, 0);
    if (wlen <= 0) return false;
    HGLOBAL hmem = GlobalAlloc(GMEM_MOVEABLE, static_cast<size_t>(wlen + 1) * sizeof(wchar_t));
    if (!hmem) return false;
    auto *dst = static_cast<wchar_t *>(GlobalLock(hmem));
    if (!dst) {
        GlobalFree(hmem);
        return false;
    }
    MultiByteToWideChar(CP_UTF8, 0, reinterpret_cast<const char *>(utf8), static_cast<int>(len), dst, wlen);
    dst[wlen] = L'\0';
    GlobalUnlock(hmem);
    return publish_clipboard(CF_UNICODETEXT, hmem);
}

void yuri_rd_free_bytes(void *ptr) {
    if (ptr) std::free(ptr);
}

void *yuri_rd_session_start(
    uint8_t zoomed,
    uint8_t use_virtual_display,
    uint8_t prefer_h264,
    uint8_t cursor_mode,
    uint8_t quality_preset,
    uint32_t logical_w,
    uint32_t logical_h,
    uint8_t hi_dpi,
    uint32_t max_pixel_w,
    uint32_t max_pixel_h,
    YuriRdReadyCb ready_cb,
    YuriRdFrameCb frame_cb,
    YuriRdVideoCb video_cb,
    YuriRdEndedCb ended_cb,
    void *user_data
) {
    auto *session = new WinRemoteDesktopSession(
        zoomed != 0,
        use_virtual_display,
        prefer_h264 != 0,
        cursor_mode,
        quality_preset,
        logical_w,
        logical_h,
        hi_dpi != 0,
        max_pixel_w,
        max_pixel_h,
        ready_cb,
        frame_cb,
        video_cb,
        ended_cb,
        user_data);
    session->start();
    return session;
}

void yuri_rd_session_begin_streaming(void *handle, uint8_t use_h264) {
    if (!handle) return;
    static_cast<WinRemoteDesktopSession *>(handle)->begin_streaming(use_h264 != 0);
}

void yuri_rd_session_configure_v2(
    void *handle,
    uint8_t prefer_h264,
    uint8_t cursor_mode,
    uint8_t quality_preset,
    uint32_t logical_w,
    uint32_t logical_h,
    uint8_t hi_dpi,
    uint32_t max_pixel_w,
    uint32_t max_pixel_h
) {
    if (!handle) return;
    static_cast<WinRemoteDesktopSession *>(handle)->configure_v2(
        prefer_h264 != 0, cursor_mode, quality_preset, logical_w, logical_h, hi_dpi != 0, max_pixel_w, max_pixel_h);
}

void yuri_rd_session_resize(
    void *handle,
    uint32_t logical_w,
    uint32_t logical_h,
    uint8_t hi_dpi,
    uint32_t max_pixel_w,
    uint32_t max_pixel_h
) {
    if (!handle) return;
    static_cast<WinRemoteDesktopSession *>(handle)->resize(logical_w, logical_h, hi_dpi != 0, max_pixel_w, max_pixel_h);
}

void yuri_rd_session_set_cursor_mode(void *handle, uint8_t cursor_mode) {
    if (!handle) return;
    static_cast<WinRemoteDesktopSession *>(handle)->set_cursor_mode(cursor_mode);
}

void yuri_rd_session_set_quality(void *handle, uint8_t quality_preset, uint32_t max_pixel_w, uint32_t max_pixel_h) {
    if (!handle) return;
    static_cast<WinRemoteDesktopSession *>(handle)->set_quality(quality_preset, max_pixel_w, max_pixel_h);
}

void yuri_rd_session_set_video_pending(void *handle, uint8_t pending, double delay) {
    if (!handle) return;
    static_cast<WinRemoteDesktopSession *>(handle)->set_video_pending(pending != 0, delay);
}

void yuri_rd_session_set_relay_video(void *handle, uint8_t relay) {
    if (!handle) return;
    static_cast<WinRemoteDesktopSession *>(handle)->set_relay_video(relay != 0);
}

void yuri_rd_session_set_lock_on_disconnect(void *handle, uint8_t enabled) {
    if (!handle) return;
    static_cast<WinRemoteDesktopSession *>(handle)->set_lock_on_disconnect(enabled != 0);
}

void yuri_rd_session_force_keyframe(void *handle) {
    if (!handle) return;
    static_cast<WinRemoteDesktopSession *>(handle)->force_keyframe();
}

void yuri_rd_session_set_zoomed(void *handle, uint8_t zoomed) {
    if (!handle) return;
    static_cast<WinRemoteDesktopSession *>(handle)->set_zoomed(zoomed != 0);
}

void yuri_rd_session_ack(void *handle, double rtt_ms) {
    if (!handle) return;
    static_cast<WinRemoteDesktopSession *>(handle)->ack(rtt_ms);
}

void yuri_rd_session_inject_pointer(void *handle, uint32_t action, double x, double y, uint8_t button, uint8_t modifiers) {
    if (!handle) return;
    static_cast<WinRemoteDesktopSession *>(handle)->inject_pointer(action, x, y, button, modifiers);
}

void yuri_rd_session_inject_scroll(void *handle, double dx, double dy, uint8_t has_pos, double x, double y, uint8_t modifiers) {
    if (!handle) return;
    static_cast<WinRemoteDesktopSession *>(handle)->inject_scroll(dx, dy, has_pos != 0, x, y, modifiers);
}

void yuri_rd_session_inject_key(void *handle, uint16_t key_code) {
    if (!handle) return;
    static_cast<WinRemoteDesktopSession *>(handle)->inject_key(key_code);
}

void yuri_rd_session_inject_key_event(void *handle, uint8_t down, uint16_t key_code, uint8_t modifiers, uint8_t repeat) {
    if (!handle) return;
    static_cast<WinRemoteDesktopSession *>(handle)->inject_key_event(down != 0, key_code, modifiers, repeat != 0);
}

void yuri_rd_session_inject_text(void *handle, const uint16_t *utf16, size_t len) {
    if (!handle) return;
    static_cast<WinRemoteDesktopSession *>(handle)->inject_text(utf16, len);
}

void yuri_rd_session_inject_release(void *handle) {
    if (!handle) return;
    static_cast<WinRemoteDesktopSession *>(handle)->inject_release();
}

void yuri_rd_session_stop(void *handle) {
    if (!handle) return;
    auto *session = static_cast<WinRemoteDesktopSession *>(handle);
    session->stop();
    delete session;
}

// ---- Windows Viewer Surface Decoder C-ABI ----

void *yuri_rd_win_decoder_create(void) {
    return new WinViewerDecoder();
}

uint8_t yuri_rd_win_decoder_decode_h264(
    void *dec,
    const uint8_t *annex_b,
    size_t len,
    uint32_t *out_w,
    uint32_t *out_h,
    uint8_t **out_bgra,
    size_t *out_bgra_len
) {
    if (!dec || !annex_b || len == 0 || !out_w || !out_h || !out_bgra || !out_bgra_len) return 0;
    *out_bgra = nullptr;
    *out_bgra_len = 0;
    uint32_t w = 0, h = 0;
    std::vector<uint8_t> bgra;
    if (!static_cast<WinViewerDecoder *>(dec)->decode_h264(annex_b, len, w, h, bgra) || bgra.empty()) {
        return 0;
    }
    auto *copy = static_cast<uint8_t *>(std::malloc(bgra.size()));
    if (!copy) return 0;
    std::memcpy(copy, bgra.data(), bgra.size());
    *out_w = w;
    *out_h = h;
    *out_bgra = copy;
    *out_bgra_len = bgra.size();
    return 1;
}

uint8_t yuri_rd_win_decoder_decode_jpeg(
    void *dec,
    const uint8_t *jpeg,
    size_t len,
    uint32_t *out_w,
    uint32_t *out_h,
    uint8_t **out_bgra,
    size_t *out_bgra_len
) {
    if (!dec || !jpeg || len == 0 || !out_w || !out_h || !out_bgra || !out_bgra_len) return 0;
    *out_bgra = nullptr;
    *out_bgra_len = 0;
    uint32_t w = 0, h = 0;
    std::vector<uint8_t> bgra;
    if (!static_cast<WinViewerDecoder *>(dec)->decode_jpeg(jpeg, len, w, h, bgra) || bgra.empty()) {
        return 0;
    }
    auto *copy = static_cast<uint8_t *>(std::malloc(bgra.size()));
    if (!copy) return 0;
    std::memcpy(copy, bgra.data(), bgra.size());
    *out_w = w;
    *out_h = h;
    *out_bgra = copy;
    *out_bgra_len = bgra.size();
    return 1;
}

void yuri_rd_win_decoder_flush(void *dec) {
    if (!dec) return;
    static_cast<WinViewerDecoder *>(dec)->flush_h264();
}

void yuri_rd_win_decoder_destroy(void *dec) {
    if (!dec) return;
    delete static_cast<WinViewerDecoder *>(dec);
}

} // extern "C"
