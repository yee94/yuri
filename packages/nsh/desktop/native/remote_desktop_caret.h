#pragma once
#include <stddef.h>
#include <stdint.h>
#include <string.h>

// H.264 user_data_unregistered SEI carrying normalized remote caret position
// (and line height in v2). Hex ASCII digits never form an Annex B start code,
// so older H.264 decoders ignore this NAL cleanly with zero protocol break.
static const uint8_t yuri_rd_caret_prefix[] = {
    0, 0, 0, 1, 6, 5, 24,
    'Y', 'u', 'r', 'i', 'R', 'd', 'C', 'a', 'r', 'e', 't', 'P', 'o', 's', '0', '1',
};

enum {
    YURI_RD_CARET_SIZE = (int)sizeof(yuri_rd_caret_prefix) + 9,
    YURI_RD_CARET_LINE_SIZE = YURI_RD_CARET_SIZE + 4,
};

static inline void yuri_rd_write_caret(uint8_t *out, uint32_t point) {
    static const char hex[] = "0123456789abcdef";
    memcpy(out, yuri_rd_caret_prefix, sizeof(yuri_rd_caret_prefix));
    for (int i = 0; i < 8; i++) {
        out[sizeof(yuri_rd_caret_prefix) + (size_t)i] = (uint8_t)hex[(point >> (28 - i * 4)) & 15u];
    }
    out[YURI_RD_CARET_SIZE - 1] = 0x80;
}

static inline void yuri_rd_write_caret_line(uint8_t *out, uint32_t point, uint16_t height) {
    static const char hex[] = "0123456789abcdef";
    yuri_rd_write_caret(out, point);
    out[6] = (uint8_t)(out[6] + 4u);
    out[sizeof(yuri_rd_caret_prefix) - 1] = '2';
    for (int i = 0; i < 4; i++) {
        out[(size_t)(YURI_RD_CARET_SIZE - 1) + (size_t)i] = (uint8_t)hex[(height >> (12 - i * 4)) & 15u];
    }
    out[YURI_RD_CARET_LINE_SIZE - 1] = 0x80;
}

static inline size_t yuri_rd_parse_caret(const uint8_t *p, size_t n, uint32_t *point, uint16_t *height) {
    *point = 0;
    *height = 0;
    if (n < (size_t)YURI_RD_CARET_SIZE + 5u ||
        memcmp(p, yuri_rd_caret_prefix, 6) != 0 ||
        memcmp(p + 7, yuri_rd_caret_prefix + 7, sizeof(yuri_rd_caret_prefix) - 8) != 0) {
        return 0;
    }
    uint8_t ver = p[sizeof(yuri_rd_caret_prefix) - 1];
    int extended = (ver == '2');
    size_t size = extended ? (size_t)YURI_RD_CARET_LINE_SIZE : (size_t)YURI_RD_CARET_SIZE;
    if ((!extended && ver != '1') || p[6] != (uint8_t)(size - 8u) || n < size + 5u || p[size - 1] != 0x80) {
        return 0;
    }
    uint64_t value = 0;
    for (size_t i = 0; i < size - sizeof(yuri_rd_caret_prefix) - 1u; i++) {
        uint8_t c = p[sizeof(yuri_rd_caret_prefix) + i];
        if (c >= '0' && c <= '9') c = (uint8_t)(c - '0');
        else if (c >= 'a' && c <= 'f') c = (uint8_t)(c - 'a' + 10u);
        else return 0;
        value = (value << 4) | c;
    }
    if (extended) {
        *height = (uint16_t)(value & 0xffffu);
        value >>= 16;
    }
    *point = (uint32_t)(value & 0xffffffffu);
    return size;
}
