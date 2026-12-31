/*
 * Thin JNI bridge forwarding Tandem crypto & TDL1/TDP2 framing calls directly to
 * official libtandem_sdk (tandem.h). Zero custom cryptography in this file.
 */
#include <jni.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include "tandem.h"

JNIEXPORT jint JNICALL Java_com_yee94_yuri_nsh_TandemCrypto_nativeRecordFeed(
    JNIEnv *env, jclass cls, jint format, jbyteArray input, jint offset, jint count,
    jobject scratch, jintArray state) {
    (void)cls;
    if (!input || !scratch || !state || offset < 0 || count <= 0 ||
        offset > (*env)->GetArrayLength(env, input) - count || (*env)->GetArrayLength(env, state) != 6)
        return TANDEM_ERR_INVALID_ARG;
    jlong cap = (*env)->GetDirectBufferCapacity(env, scratch);
    uint8_t *dst = (*env)->GetDirectBufferAddress(env, scratch);
    if (!dst || cap < 9) return TANDEM_ERR_INVALID_ARG;
    uint32_t words[6];
    (*env)->GetIntArrayRegion(env, state, 0, 6, (jint *)words);
    void *bytes = (*env)->GetPrimitiveArrayCritical(env, input, NULL);
    if (!bytes) return TANDEM_ERR_INVALID_ARG;
    int32_t rc = tandem_record_feed(format, (uint8_t *)bytes + offset, count, dst, cap, words, 6);
    (*env)->ReleasePrimitiveArrayCritical(env, input, bytes, JNI_ABORT);
    if (tandem_rt_last_trap_code() != 0) return TANDEM_ERR_INVALID_ARG;
    (*env)->SetIntArrayRegion(env, state, 0, 6, (jint *)words);
    return rc;
}

JNIEXPORT jbyteArray JNICALL Java_com_yee94_yuri_nsh_TandemCrypto_nativeRecordEncode(
    JNIEnv *env, jclass cls, jint format, jint kind, jint seq, jbyteArray input) {
    (void)cls;
    if (!input) return NULL;
    jsize len = (*env)->GetArrayLength(env, input);
    if (len > 4194304) return NULL;
    jsize size = len + (format ? 9 : 4);
    jbyteArray result = (*env)->NewByteArray(env, size);
    if (!result) return NULL;
    jbyte *dst = (*env)->GetByteArrayElements(env, result, NULL);
    if (!dst) return NULL;
    jbyte *src = (*env)->GetByteArrayElements(env, input, NULL);
    if (!src) { (*env)->ReleaseByteArrayElements(env, result, dst, JNI_ABORT); return NULL; }
    int32_t rc = tandem_record_encode(format, kind, seq, (uint8_t *)src, len, (uint8_t *)dst, size);
    (*env)->ReleaseByteArrayElements(env, input, src, JNI_ABORT);
    (*env)->ReleaseByteArrayElements(env, result, dst, 0);
    return rc == TANDEM_OK && tandem_rt_last_trap_code() == 0 ? result : NULL;
}

JNIEXPORT jbyteArray JNICALL Java_com_yee94_yuri_nsh_TandemCrypto_nativeCryptoOp(
    JNIEnv *env,
    jclass cls,
    jbyteArray req
) {
    (void)cls;
    if (!req) return NULL;
    jsize len = (*env)->GetArrayLength(env, req);
    jbyte *bytes = (*env)->GetByteArrayElements(env, req, NULL);
    if (!bytes) return NULL;

    size_t cap = 4096;
    uint8_t *out = (uint8_t *)malloc(cap);
    if (!out) {
        (*env)->ReleaseByteArrayElements(env, req, bytes, JNI_ABORT);
        return NULL;
    }

    uint64_t needed = 0;
    int32_t rc = tandem_crypto_op((const uint8_t *)bytes, (size_t)len, out, cap, &needed);
    if (rc == TANDEM_ERR_BUFFER_TOO_SMALL && needed > 0) {
        uint8_t *grown = (uint8_t *)realloc(out, (size_t)needed);
        if (!grown) {
            free(out);
            (*env)->ReleaseByteArrayElements(env, req, bytes, JNI_ABORT);
            return NULL;
        }
        out = grown;
        rc = tandem_crypto_op((const uint8_t *)bytes, (size_t)len, out, (size_t)needed, &needed);
    }
    (*env)->ReleaseByteArrayElements(env, req, bytes, JNI_ABORT);

    if (rc != TANDEM_OK || tandem_rt_last_trap_code() != 0) {
        free(out);
        return NULL;
    }

    jbyteArray arr = (*env)->NewByteArray(env, (jsize)needed);
    if (arr && needed > 0) {
        (*env)->SetByteArrayRegion(env, arr, 0, (jsize)needed, (const jbyte *)out);
    }
    free(out);
    return arr;
}

JNIEXPORT jbyteArray JNICALL Java_com_yee94_yuri_nsh_TandemCrypto_nativeFrameSeal(
    JNIEnv *env,
    jclass cls,
    jbyteArray txKey,
    jint kind,
    jint streamId,
    jlong seq,
    jbyteArray payload
) {
    (void)cls;
    if (!txKey || !payload) return NULL;
    jsize keyLen = (*env)->GetArrayLength(env, txKey);
    jsize payloadLen = (*env)->GetArrayLength(env, payload);
    jbyte *keyBytes = (*env)->GetByteArrayElements(env, txKey, NULL);
    jbyte *payloadBytes = (*env)->GetByteArrayElements(env, payload, NULL);
    if (!keyBytes || !payloadBytes) {
        if (keyBytes) (*env)->ReleaseByteArrayElements(env, txKey, keyBytes, JNI_ABORT);
        if (payloadBytes) (*env)->ReleaseByteArrayElements(env, payload, payloadBytes, JNI_ABORT);
        return NULL;
    }

    size_t cap = (size_t)payloadLen + 128;
    uint8_t *out = (uint8_t *)malloc(cap);
    if (!out) {
        (*env)->ReleaseByteArrayElements(env, txKey, keyBytes, JNI_ABORT);
        (*env)->ReleaseByteArrayElements(env, payload, payloadBytes, JNI_ABORT);
        return NULL;
    }

    uint64_t needed = 0;
    int32_t rc = tandem_frame_seal(
        (const uint8_t *)keyBytes,
        (size_t)keyLen,
        (uint8_t)(kind & 0xff),
        (uint32_t)streamId,
        (uint64_t)seq,
        (const uint8_t *)payloadBytes,
        (size_t)payloadLen,
        out,
        cap,
        &needed
    );
    if (rc == TANDEM_ERR_BUFFER_TOO_SMALL && needed > 0) {
        uint8_t *grown = (uint8_t *)realloc(out, (size_t)needed);
        if (!grown) {
            free(out);
            (*env)->ReleaseByteArrayElements(env, txKey, keyBytes, JNI_ABORT);
            (*env)->ReleaseByteArrayElements(env, payload, payloadBytes, JNI_ABORT);
            return NULL;
        }
        out = grown;
        rc = tandem_frame_seal(
            (const uint8_t *)keyBytes,
            (size_t)keyLen,
            (uint8_t)(kind & 0xff),
            (uint32_t)streamId,
            (uint64_t)seq,
            (const uint8_t *)payloadBytes,
            (size_t)payloadLen,
            out,
            (size_t)needed,
            &needed
        );
    }
    (*env)->ReleaseByteArrayElements(env, txKey, keyBytes, JNI_ABORT);
    (*env)->ReleaseByteArrayElements(env, payload, payloadBytes, JNI_ABORT);

    if (rc != TANDEM_OK || tandem_rt_last_trap_code() != 0) {
        free(out);
        return NULL;
    }

    jbyteArray arr = (*env)->NewByteArray(env, (jsize)needed);
    if (arr && needed > 0) {
        (*env)->SetByteArrayRegion(env, arr, 0, (jsize)needed, (const jbyte *)out);
    }
    free(out);
    return arr;
}

/*
 * Returns packed buffer: [kind:1][streamId:4 BE][seq:8 BE][payload:N], or NULL on auth failure.
 */
JNIEXPORT jbyteArray JNICALL Java_com_yee94_yuri_nsh_TandemCrypto_nativeFrameOpen(
    JNIEnv *env,
    jclass cls,
    jbyteArray rxKey,
    jbyteArray wire
) {
    (void)cls;
    if (!rxKey || !wire) return NULL;
    jsize keyLen = (*env)->GetArrayLength(env, rxKey);
    jsize wireLen = (*env)->GetArrayLength(env, wire);
    jbyte *keyBytes = (*env)->GetByteArrayElements(env, rxKey, NULL);
    jbyte *wireBytes = (*env)->GetByteArrayElements(env, wire, NULL);
    if (!keyBytes || !wireBytes) {
        if (keyBytes) (*env)->ReleaseByteArrayElements(env, rxKey, keyBytes, JNI_ABORT);
        if (wireBytes) (*env)->ReleaseByteArrayElements(env, wire, wireBytes, JNI_ABORT);
        return NULL;
    }

    size_t cap = (size_t)(wireLen > 64 ? wireLen : 64);
    uint8_t *out = (uint8_t *)malloc(cap);
    if (!out) {
        (*env)->ReleaseByteArrayElements(env, rxKey, keyBytes, JNI_ABORT);
        (*env)->ReleaseByteArrayElements(env, wire, wireBytes, JNI_ABORT);
        return NULL;
    }

    uint8_t kind = 0;
    uint32_t streamId = 0;
    uint64_t seq = 0;
    uint64_t needed = 0;
    int32_t rc = tandem_frame_open(
        (const uint8_t *)keyBytes,
        (size_t)keyLen,
        (const uint8_t *)wireBytes,
        (size_t)wireLen,
        &kind,
        &streamId,
        &seq,
        out,
        cap,
        &needed
    );
    if (rc == TANDEM_ERR_BUFFER_TOO_SMALL && needed > 0) {
        uint8_t *grown = (uint8_t *)realloc(out, (size_t)needed);
        if (!grown) {
            free(out);
            (*env)->ReleaseByteArrayElements(env, rxKey, keyBytes, JNI_ABORT);
            (*env)->ReleaseByteArrayElements(env, wire, wireBytes, JNI_ABORT);
            return NULL;
        }
        out = grown;
        rc = tandem_frame_open(
            (const uint8_t *)keyBytes,
            (size_t)keyLen,
            (const uint8_t *)wireBytes,
            (size_t)wireLen,
            &kind,
            &streamId,
            &seq,
            out,
            (size_t)needed,
            &needed
        );
    }
    (*env)->ReleaseByteArrayElements(env, rxKey, keyBytes, JNI_ABORT);
    (*env)->ReleaseByteArrayElements(env, wire, wireBytes, JNI_ABORT);

    if (rc != TANDEM_OK || tandem_rt_last_trap_code() != 0) {
        free(out);
        return NULL;
    }

    jsize totalLen = (jsize)(13 + needed);
    uint8_t hdr[13];
    hdr[0] = kind;
    hdr[1] = (uint8_t)((streamId >> 24) & 0xff);
    hdr[2] = (uint8_t)((streamId >> 16) & 0xff);
    hdr[3] = (uint8_t)((streamId >> 8) & 0xff);
    hdr[4] = (uint8_t)(streamId & 0xff);
    hdr[5] = (uint8_t)((seq >> 56) & 0xff);
    hdr[6] = (uint8_t)((seq >> 48) & 0xff);
    hdr[7] = (uint8_t)((seq >> 40) & 0xff);
    hdr[8] = (uint8_t)((seq >> 32) & 0xff);
    hdr[9] = (uint8_t)((seq >> 24) & 0xff);
    hdr[10] = (uint8_t)((seq >> 16) & 0xff);
    hdr[11] = (uint8_t)((seq >> 8) & 0xff);
    hdr[12] = (uint8_t)(seq & 0xff);

    jbyteArray arr = (*env)->NewByteArray(env, totalLen);
    if (arr) {
        (*env)->SetByteArrayRegion(env, arr, 0, 13, (const jbyte *)hdr);
        if (needed > 0) {
            (*env)->SetByteArrayRegion(env, arr, 13, (jsize)needed, (const jbyte *)out);
        }
    }
    free(out);
    return arr;
}
