#include <jni.h>
#include <limits.h>
#include <pthread.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#include "linkshell_transport.h"

#define LS_JNI_OFFER_ANSWER_CAP 16384
#define LS_JNI_PEER_ADDR_CAP 128
#define LS_JNI_STATS_FIELD_COUNT 24

static JavaVM *g_jvm = NULL;
static pthread_once_t g_detach_key_once = PTHREAD_ONCE_INIT;
static pthread_key_t g_detach_key;

typedef struct JniTransportContext {
  LsTransport *handle;
  jobject listener_ref; /* GlobalRef to NativeTransportAndroid */
  jmethodID on_state_changed;
  jmethodID on_video_frame;
  jmethodID on_cursor_event;
  jmethodID on_audio_packet;
  jmethodID on_audio_channel_packet;
  jmethodID on_control_message;
  jmethodID on_local_candidate;
} JniTransportContext;

static void jni_thread_detach_destructor(void *unused) {
  (void)unused;
  if (g_jvm != NULL) {
    (*g_jvm)->DetachCurrentThread(g_jvm);
  }
}

static void init_detach_key(void) {
  pthread_key_create(&g_detach_key, jni_thread_detach_destructor);
}

JNIEXPORT jint JNICALL JNI_OnLoad(JavaVM *vm, void *reserved) {
  (void)reserved;
  g_jvm = vm;
  pthread_once(&g_detach_key_once, init_detach_key);
  return JNI_VERSION_1_6;
}

static JNIEnv *acquire_jni_env(void) {
  if (g_jvm == NULL) return NULL;
  JNIEnv *env = NULL;
  jint status = (*g_jvm)->GetEnv(g_jvm, (void **)&env, JNI_VERSION_1_6);
  if (status == JNI_OK) {
    return env;
  }
  if (status != JNI_EDETACHED) {
    return NULL;
  }
  JavaVMAttachArgs args;
  args.version = JNI_VERSION_1_6;
  args.name = "LinkShellTransportIO";
  args.group = NULL;
  if ((*g_jvm)->AttachCurrentThread(g_jvm, &env, &args) != JNI_OK || env == NULL) {
    return NULL;
  }
  pthread_once(&g_detach_key_once, init_detach_key);
  pthread_setspecific(g_detach_key, (void *)1);
  return env;
}

static inline void clear_pending_exception(JNIEnv *env) {
  if ((*env)->ExceptionCheck(env)) {
    (*env)->ExceptionClear(env);
  }
}

static inline JniTransportContext *ctx_from_handle(jlong ptr) {
  return (JniTransportContext *)(uintptr_t)ptr;
}

/* ── Rust I/O Thread Callbacks ───────────────────────────────────────────── */

static void cb_on_state_changed(uint32_t state, uint32_t rtt_us, uint8_t is_lan, void *user_data) {
  JniTransportContext *ctx = (JniTransportContext *)user_data;
  if (ctx == NULL || ctx->listener_ref == NULL || ctx->on_state_changed == NULL) return;
  JNIEnv *env = acquire_jni_env();
  if (env == NULL) return;
  (*env)->CallVoidMethod(
      env,
      ctx->listener_ref,
      ctx->on_state_changed,
      (jint)state,
      (jint)rtt_us,
      (jboolean)(is_lan != 0 ? JNI_TRUE : JNI_FALSE));
  clear_pending_exception(env);
}

static void cb_on_video_frame(
    const LsVideoFrameMeta *meta,
    const uint8_t *data,
    size_t len,
    void *user_data) {
  JniTransportContext *ctx = (JniTransportContext *)user_data;
  if (ctx == NULL || ctx->listener_ref == NULL || ctx->on_video_frame == NULL) return;
  if (meta == NULL || data == NULL || len == 0 || len > (size_t)INT_MAX) return;
  JNIEnv *env = acquire_jni_env();
  if (env == NULL) return;

  jbyteArray bytes = (*env)->NewByteArray(env, (jsize)len);
  if (bytes == NULL) {
    clear_pending_exception(env);
    return;
  }
  (*env)->SetByteArrayRegion(env, bytes, 0, (jsize)len, (const jbyte *)data);
  if ((*env)->ExceptionCheck(env)) {
    (*env)->ExceptionClear(env);
    (*env)->DeleteLocalRef(env, bytes);
    return;
  }

  (*env)->CallVoidMethod(
      env,
      ctx->listener_ref,
      ctx->on_video_frame,
      (jint)meta->frame_id,
      (jint)meta->ref_frame_id,
      (jint)meta->ltr_token,
      (jlong)meta->captured_us,
      (jint)meta->width,
      (jint)meta->height,
      (jint)meta->codec,
      (jint)meta->chroma,
      (jint)meta->flags,
      (jint)meta->dirty_pct,
      bytes);
  clear_pending_exception(env);
  (*env)->DeleteLocalRef(env, bytes);
}

static void cb_on_cursor_event(
    uint32_t seq,
    uint16_t x_u16,
    uint16_t y_u16,
    uint8_t flags,
    void *user_data) {
  JniTransportContext *ctx = (JniTransportContext *)user_data;
  if (ctx == NULL || ctx->listener_ref == NULL || ctx->on_cursor_event == NULL) return;
  JNIEnv *env = acquire_jni_env();
  if (env == NULL) return;
  (*env)->CallVoidMethod(
      env,
      ctx->listener_ref,
      ctx->on_cursor_event,
      (jint)seq,
      (jint)x_u16,
      (jint)y_u16,
      (jint)flags);
  clear_pending_exception(env);
}

static void cb_on_audio_packet(uint8_t is_mic, const uint8_t *data, size_t len, void *user_data) {
  JniTransportContext *ctx = (JniTransportContext *)user_data;
  if (ctx == NULL || ctx->listener_ref == NULL || (ctx->on_audio_channel_packet == NULL && ctx->on_audio_packet == NULL)) return;
  if (data == NULL || len == 0 || len > (size_t)INT_MAX) return;
  JNIEnv *env = acquire_jni_env();
  if (env == NULL) return;

  jbyteArray bytes = (*env)->NewByteArray(env, (jsize)len);
  if (bytes == NULL) {
    clear_pending_exception(env);
    return;
  }
  (*env)->SetByteArrayRegion(env, bytes, 0, (jsize)len, (const jbyte *)data);
  if ((*env)->ExceptionCheck(env)) {
    (*env)->ExceptionClear(env);
    (*env)->DeleteLocalRef(env, bytes);
    return;
  }

  if (ctx->on_audio_channel_packet != NULL) {
    (*env)->CallVoidMethod(
        env,
        ctx->listener_ref,
        ctx->on_audio_channel_packet,
        (jint)is_mic,
        bytes);
  } else {
    (*env)->CallVoidMethod(
        env,
        ctx->listener_ref,
        ctx->on_audio_packet,
        (jboolean)(is_mic != 0 ? JNI_TRUE : JNI_FALSE),
        bytes);
  }
  clear_pending_exception(env);
  (*env)->DeleteLocalRef(env, bytes);
}

static void cb_on_control_message(const uint8_t *data, size_t len, void *user_data) {
  JniTransportContext *ctx = (JniTransportContext *)user_data;
  if (ctx == NULL || ctx->listener_ref == NULL || ctx->on_control_message == NULL) return;
  if (data == NULL || len == 0 || len > (size_t)INT_MAX) return;
  JNIEnv *env = acquire_jni_env();
  if (env == NULL) return;

  jbyteArray bytes = (*env)->NewByteArray(env, (jsize)len);
  if (bytes == NULL) {
    clear_pending_exception(env);
    return;
  }
  (*env)->SetByteArrayRegion(env, bytes, 0, (jsize)len, (const jbyte *)data);
  if ((*env)->ExceptionCheck(env)) {
    (*env)->ExceptionClear(env);
    (*env)->DeleteLocalRef(env, bytes);
    return;
  }

  (*env)->CallVoidMethod(env, ctx->listener_ref, ctx->on_control_message, bytes);
  clear_pending_exception(env);
  (*env)->DeleteLocalRef(env, bytes);
}

static void cb_on_local_candidate(const char *json_utf8, size_t len, void *user_data) {
  JniTransportContext *ctx = (JniTransportContext *)user_data;
  if (ctx == NULL || ctx->listener_ref == NULL || ctx->on_local_candidate == NULL) return;
  if (json_utf8 == NULL || len == 0 || len > (size_t)INT_MAX) return;
  JNIEnv *env = acquire_jni_env();
  if (env == NULL) return;

  jbyteArray bytes = (*env)->NewByteArray(env, (jsize)len);
  if (bytes == NULL) {
    clear_pending_exception(env);
    return;
  }
  (*env)->SetByteArrayRegion(env, bytes, 0, (jsize)len, (const jbyte *)json_utf8);
  if ((*env)->ExceptionCheck(env)) {
    (*env)->ExceptionClear(env);
    (*env)->DeleteLocalRef(env, bytes);
    return;
  }

  (*env)->CallVoidMethod(env, ctx->listener_ref, ctx->on_local_candidate, bytes);
  clear_pending_exception(env);
  (*env)->DeleteLocalRef(env, bytes);
}

/* ── JNI Native Methods for expo.modules.linkscreen.NativeTransportAndroid ── */

JNIEXPORT jlong JNICALL
Java_expo_modules_linkscreen_NativeTransportAndroid_nativeCreateReceiver(
    JNIEnv *env,
    jobject thiz,
    jstring bind_addr_j,
    jstring advertised_ips_j,
    jstring stun_servers_j,
    jstring turn_servers_json_j,
    jint turn_max_kbps,
    jint initial_bitrate_bps,
    jint min_bitrate_bps,
    jint max_bitrate_bps,
    jint handshake_timeout_ms,
    jint frame_deadline_ms,
    jboolean supports_hevc,
    jboolean supports_yuv444,
    jboolean supports_ltr) {
  if (g_jvm == NULL) {
    (*env)->GetJavaVM(env, &g_jvm);
    pthread_once(&g_detach_key_once, init_detach_key);
  }

  JniTransportContext *ctx = (JniTransportContext *)calloc(1, sizeof(JniTransportContext));
  if (ctx == NULL) return 0;

  jclass clazz = (*env)->GetObjectClass(env, thiz);
  if (clazz == NULL) {
    clear_pending_exception(env);
    free(ctx);
    return 0;
  }

  ctx->on_state_changed = (*env)->GetMethodID(env, clazz, "onNativeStateChanged", "(IIZ)V");
  ctx->on_video_frame = (*env)->GetMethodID(env, clazz, "onNativeVideoFrame", "(IIIJIIIIII[B)V");
  ctx->on_cursor_event = (*env)->GetMethodID(env, clazz, "onNativeCursorEvent", "(IIII)V");
  ctx->on_audio_channel_packet = (*env)->GetMethodID(env, clazz, "onNativeAudioChannelPacket", "(I[B)V");
  if ((*env)->ExceptionCheck(env)) {
    (*env)->ExceptionClear(env);
    ctx->on_audio_channel_packet = NULL;
  }
  ctx->on_audio_packet = (*env)->GetMethodID(env, clazz, "onNativeAudioPacket", "(Z[B)V");
  ctx->on_control_message = (*env)->GetMethodID(env, clazz, "onNativeControlMessage", "([B)V");
  ctx->on_local_candidate = (*env)->GetMethodID(env, clazz, "onNativeLocalCandidate", "([B)V");
  (*env)->DeleteLocalRef(env, clazz);

  if ((*env)->ExceptionCheck(env) ||
      ctx->on_state_changed == NULL ||
      ctx->on_video_frame == NULL ||
      ctx->on_cursor_event == NULL ||
      (ctx->on_audio_channel_packet == NULL && ctx->on_audio_packet == NULL) ||
      ctx->on_control_message == NULL ||
      ctx->on_local_candidate == NULL) {
    clear_pending_exception(env);
    free(ctx);
    return 0;
  }

  ctx->listener_ref = (*env)->NewGlobalRef(env, thiz);
  if (ctx->listener_ref == NULL) {
    clear_pending_exception(env);
    free(ctx);
    return 0;
  }

  const char *bind_addr = bind_addr_j != NULL ? (*env)->GetStringUTFChars(env, bind_addr_j, NULL) : NULL;
  const char *advertised_ips = advertised_ips_j != NULL ? (*env)->GetStringUTFChars(env, advertised_ips_j, NULL) : NULL;
  const char *stun_servers = stun_servers_j != NULL ? (*env)->GetStringUTFChars(env, stun_servers_j, NULL) : NULL;
  const char *turn_servers = turn_servers_json_j != NULL ? (*env)->GetStringUTFChars(env, turn_servers_json_j, NULL) : NULL;
  if ((*env)->ExceptionCheck(env)) {
    (*env)->ExceptionClear(env);
    if (turn_servers != NULL) (*env)->ReleaseStringUTFChars(env, turn_servers_json_j, turn_servers);
    if (stun_servers != NULL) (*env)->ReleaseStringUTFChars(env, stun_servers_j, stun_servers);
    if (advertised_ips != NULL) (*env)->ReleaseStringUTFChars(env, advertised_ips_j, advertised_ips);
    if (bind_addr != NULL) (*env)->ReleaseStringUTFChars(env, bind_addr_j, bind_addr);
    (*env)->DeleteGlobalRef(env, ctx->listener_ref);
    free(ctx);
    return 0;
  }

  LsTransportConfig cfg;
  memset(&cfg, 0, sizeof(cfg));
  cfg.bind_addr = (bind_addr != NULL && bind_addr[0] != '\0') ? bind_addr : "0.0.0.0:0";
  cfg.advertised_ips = (advertised_ips != NULL && advertised_ips[0] != '\0') ? advertised_ips : NULL;
  cfg.has_identity = 0;
  cfg.has_expected_peer = 0;
  cfg.initial_bitrate_bps = initial_bitrate_bps > 0 ? (uint32_t)initial_bitrate_bps : 0u;
  cfg.min_bitrate_bps = min_bitrate_bps > 0 ? (uint32_t)min_bitrate_bps : 0u;
  cfg.max_bitrate_bps = max_bitrate_bps > 0 ? (uint32_t)max_bitrate_bps : 0u;
  cfg.handshake_timeout_ms = handshake_timeout_ms > 0 ? (uint32_t)handshake_timeout_ms : 0u;
  cfg.frame_deadline_ms = frame_deadline_ms > 0 ? (uint32_t)frame_deadline_ms : 0u;
  cfg.supports_hevc = supports_hevc == JNI_TRUE ? 1u : 0u;
  cfg.supports_yuv444 = supports_yuv444 == JNI_TRUE ? 1u : 0u;
  cfg.supports_ltr = supports_ltr == JNI_TRUE ? 1u : 0u;
  cfg.stun_servers = stun_servers;
  cfg.turn_servers_json = (turn_servers != NULL && turn_servers[0] != '\0') ? turn_servers : NULL;
  cfg.turn_max_kbps = turn_max_kbps > 0 ? (uint32_t)turn_max_kbps : 0u;

  LsTransportCallbacks cbs;
  memset(&cbs, 0, sizeof(cbs));
  cbs.on_state_changed = cb_on_state_changed;
  cbs.on_video_frame = cb_on_video_frame;
  cbs.on_cursor_event = cb_on_cursor_event;
  cbs.on_audio_packet = cb_on_audio_packet;
  cbs.on_control_message = cb_on_control_message;
  cbs.on_local_candidate = cb_on_local_candidate;

  /* All fields of ctx used by callbacks (listener_ref + jmethodIDs) are immutable before spawn. */
  LsTransport *handle = ls_transport_create_receiver(&cfg, &cbs, ctx);

  if (turn_servers != NULL) (*env)->ReleaseStringUTFChars(env, turn_servers_json_j, turn_servers);
  if (stun_servers != NULL) (*env)->ReleaseStringUTFChars(env, stun_servers_j, stun_servers);
  if (advertised_ips != NULL) (*env)->ReleaseStringUTFChars(env, advertised_ips_j, advertised_ips);
  if (bind_addr != NULL) (*env)->ReleaseStringUTFChars(env, bind_addr_j, bind_addr);

  if (handle == NULL) {
    (*env)->DeleteGlobalRef(env, ctx->listener_ref);
    free(ctx);
    return 0;
  }

  ctx->handle = handle;
  return (jlong)(uintptr_t)ctx;
}

JNIEXPORT jbyteArray JNICALL
Java_expo_modules_linkscreen_NativeTransportAndroid_nativeConnectOfferJson(
    JNIEnv *env,
    jobject thiz,
    jlong ptr,
    jbyteArray offer_json_utf8) {
  (void)thiz;
  JniTransportContext *ctx = ctx_from_handle(ptr);
  if (ctx == NULL || ctx->handle == NULL || offer_json_utf8 == NULL) return NULL;

  jsize offer_len = (*env)->GetArrayLength(env, offer_json_utf8);
  if (offer_len <= 0) return NULL;

  jbyte *offer_bytes = (*env)->GetByteArrayElements(env, offer_json_utf8, NULL);
  if (offer_bytes == NULL) {
    clear_pending_exception(env);
    return NULL;
  }

  char *answer_buf = (char *)malloc(LS_JNI_OFFER_ANSWER_CAP);
  if (answer_buf == NULL) {
    (*env)->ReleaseByteArrayElements(env, offer_json_utf8, offer_bytes, JNI_ABORT);
    return NULL;
  }

  int32_t rc = ls_transport_receiver_connect_offer_json(
      ctx->handle,
      (const char *)offer_bytes,
      (size_t)offer_len,
      answer_buf,
      LS_JNI_OFFER_ANSWER_CAP);

  (*env)->ReleaseByteArrayElements(env, offer_json_utf8, offer_bytes, JNI_ABORT);

  if (rc <= 0 || rc >= LS_JNI_OFFER_ANSWER_CAP) {
    free(answer_buf);
    return NULL;
  }

  jbyteArray out = (*env)->NewByteArray(env, (jsize)rc);
  if (out != NULL) {
    (*env)->SetByteArrayRegion(env, out, 0, (jsize)rc, (const jbyte *)answer_buf);
    if ((*env)->ExceptionCheck(env)) {
      (*env)->ExceptionClear(env);
      (*env)->DeleteLocalRef(env, out);
      out = NULL;
    }
  } else {
    clear_pending_exception(env);
  }
  free(answer_buf);
  return out;
}

JNIEXPORT jint JNICALL
Java_expo_modules_linkscreen_NativeTransportAndroid_nativeEnableRelayFastStart(
    JNIEnv *env,
    jobject thiz,
    jlong ptr) {
  (void)env;
  (void)thiz;
  JniTransportContext *ctx = ctx_from_handle(ptr);
  if (ctx == NULL || ctx->handle == NULL) return -1;
  return (jint)ls_transport_enable_relay_fast_start(ctx->handle);
}

JNIEXPORT jint JNICALL
Java_expo_modules_linkscreen_NativeTransportAndroid_nativeReprobeDirect(
    JNIEnv *env,
    jobject thiz,
    jlong ptr) {
  (void)env;
  (void)thiz;
  JniTransportContext *ctx = ctx_from_handle(ptr);
  if (ctx == NULL || ctx->handle == NULL) return -1;
  return (jint)ls_transport_reprobe_direct(ctx->handle);
}

JNIEXPORT jint JNICALL
Java_expo_modules_linkscreen_NativeTransportAndroid_nativeAddRemoteCandidateJson(
    JNIEnv *env,
    jobject thiz,
    jlong ptr,
    jbyteArray candidate_json_utf8) {
  (void)thiz;
  JniTransportContext *ctx = ctx_from_handle(ptr);
  if (ctx == NULL || ctx->handle == NULL || candidate_json_utf8 == NULL) return -1;

  jsize len = (*env)->GetArrayLength(env, candidate_json_utf8);
  if (len <= 0) return -1;

  jbyte *bytes = (*env)->GetByteArrayElements(env, candidate_json_utf8, NULL);
  if (bytes == NULL) {
    clear_pending_exception(env);
    return -1;
  }

  int32_t rc = ls_transport_add_remote_candidate_json(
      ctx->handle,
      (const char *)bytes,
      (size_t)len);

  (*env)->ReleaseByteArrayElements(env, candidate_json_utf8, bytes, JNI_ABORT);
  return (jint)rc;
}

JNIEXPORT jint JNICALL
Java_expo_modules_linkscreen_NativeTransportAndroid_nativeSendPointer(
    JNIEnv *env,
    jobject thiz,
    jlong ptr,
    jint generation,
    jint x_u16,
    jint y_u16,
    jint buttons_mask,
    jint mods_mask,
    jshort scroll_dx,
    jshort scroll_dy,
    jint flags) {
  (void)env;
  (void)thiz;
  JniTransportContext *ctx = ctx_from_handle(ptr);
  if (ctx == NULL || ctx->handle == NULL) return -1;
  return (jint)ls_transport_send_pointer(
      ctx->handle,
      (uint32_t)generation,
      (uint16_t)(x_u16 & 0xFFFF),
      (uint16_t)(y_u16 & 0xFFFF),
      (uint8_t)(buttons_mask & 0xFF),
      (uint8_t)(mods_mask & 0xFF),
      (int16_t)scroll_dx,
      (int16_t)scroll_dy,
      (uint8_t)(flags & 0xFF));
}

JNIEXPORT jint JNICALL
Java_expo_modules_linkscreen_NativeTransportAndroid_nativeSendInput(
    JNIEnv *env,
    jobject thiz,
    jlong ptr,
    jint generation,
    jint kind,
    jbyteArray payload) {
  (void)thiz;
  JniTransportContext *ctx = ctx_from_handle(ptr);
  if (ctx == NULL || ctx->handle == NULL) return -1;

  if (payload == NULL) {
    return (jint)ls_transport_send_input_event(
        ctx->handle, (uint32_t)generation, (uint8_t)(kind & 0xFF), NULL, 0);
  }
  jsize len = (*env)->GetArrayLength(env, payload);
  if (len <= 0) {
    return (jint)ls_transport_send_input_event(
        ctx->handle, (uint32_t)generation, (uint8_t)(kind & 0xFF), NULL, 0);
  }

  jbyte *bytes = (*env)->GetByteArrayElements(env, payload, NULL);
  if (bytes == NULL) {
    clear_pending_exception(env);
    return -1;
  }

  int32_t rc = ls_transport_send_input_event(
      ctx->handle,
      (uint32_t)generation,
      (uint8_t)(kind & 0xFF),
      (const uint8_t *)bytes,
      (size_t)len);

  (*env)->ReleaseByteArrayElements(env, payload, bytes, JNI_ABORT);
  return (jint)rc;
}

static jint send_audio(JNIEnv *env, jlong ptr, uint8_t channel, jbyteArray data) {
  JniTransportContext *ctx = ctx_from_handle(ptr);
  if (ctx == NULL || ctx->handle == NULL || data == NULL) return -1;

  jsize len = (*env)->GetArrayLength(env, data);
  if (len <= 0) return -1;

  jbyte *bytes = (*env)->GetByteArrayElements(env, data, NULL);
  if (bytes == NULL) {
    clear_pending_exception(env);
    return -1;
  }

  int32_t rc = ls_transport_send_audio(
      ctx->handle,
      channel,
      (const uint8_t *)bytes,
      (size_t)len);

  (*env)->ReleaseByteArrayElements(env, data, bytes, JNI_ABORT);
  return (jint)rc;
}

JNIEXPORT jint JNICALL
Java_expo_modules_linkscreen_NativeTransportAndroid_nativeSendAudio(
    JNIEnv *env,
    jobject thiz,
    jlong ptr,
    jboolean is_mic,
    jbyteArray data) {
  (void)thiz;
  return send_audio(env, ptr, is_mic == JNI_TRUE ? 1u : 0u, data);
}

JNIEXPORT jint JNICALL
Java_expo_modules_linkscreen_NativeTransportAndroid_nativeSendAudioChannel(
    JNIEnv *env,
    jobject thiz,
    jlong ptr,
    jint channel,
    jbyteArray data) {
  (void)thiz;
  return send_audio(env, ptr, (uint8_t)(channel & 0xFF), data);
}

JNIEXPORT jint JNICALL
Java_expo_modules_linkscreen_NativeTransportAndroid_nativeSendControl(
    JNIEnv *env,
    jobject thiz,
    jlong ptr,
    jbyteArray data) {
  (void)thiz;
  JniTransportContext *ctx = ctx_from_handle(ptr);
  if (ctx == NULL || ctx->handle == NULL || data == NULL) return -1;

  jsize len = (*env)->GetArrayLength(env, data);
  if (len <= 0) return -1;

  jbyte *bytes = (*env)->GetByteArrayElements(env, data, NULL);
  if (bytes == NULL) {
    clear_pending_exception(env);
    return -1;
  }

  int32_t rc = ls_transport_send_control(ctx->handle, (const uint8_t *)bytes, (size_t)len);

  (*env)->ReleaseByteArrayElements(env, data, bytes, JNI_ABORT);
  return (jint)rc;
}

JNIEXPORT jint JNICALL
Java_expo_modules_linkscreen_NativeTransportAndroid_nativeNotifyFrameDecodedStatus(
    JNIEnv *env,
    jobject thiz,
    jlong ptr,
    jint frame_id,
    jint ltr_token,
    jint decode_ok) {
  (void)env;
  (void)thiz;
  JniTransportContext *ctx = ctx_from_handle(ptr);
  if (ctx == NULL || ctx->handle == NULL) return -1;
  return (jint)ls_transport_notify_frame_decoded(
      ctx->handle,
      (uint32_t)frame_id,
      (uint32_t)ltr_token,
      (uint8_t)(decode_ok & 0xFF));
}

JNIEXPORT jint JNICALL
Java_expo_modules_linkscreen_NativeTransportAndroid_nativeResetRecovery(
    JNIEnv *env,
    jobject thiz,
    jlong ptr) {
  (void)env;
  (void)thiz;
  JniTransportContext *ctx = ctx_from_handle(ptr);
  if (ctx == NULL || ctx->handle == NULL) return -1;
  return (jint)ls_transport_reset_recovery(ctx->handle);
}

JNIEXPORT jboolean JNICALL
Java_expo_modules_linkscreen_NativeTransportAndroid_nativeGetStats(
    JNIEnv *env,
    jobject thiz,
    jlong ptr,
    jlongArray out_fields) {
  (void)thiz;
  JniTransportContext *ctx = ctx_from_handle(ptr);
  if (ctx == NULL || ctx->handle == NULL || out_fields == NULL) return JNI_FALSE;
  if ((*env)->GetArrayLength(env, out_fields) < LS_JNI_STATS_FIELD_COUNT) return JNI_FALSE;

  LsTransportStats st;
  memset(&st, 0, sizeof(st));
  if (ls_transport_get_stats(ctx->handle, &st) != 0) {
    return JNI_FALSE;
  }

  uint32_t rand_loss_bits = 0;
  uint32_t cong_loss_bits = 0;
  memcpy(&rand_loss_bits, &st.random_loss_rate, sizeof(rand_loss_bits));
  memcpy(&cong_loss_bits, &st.congestion_loss_rate, sizeof(cong_loss_bits));

  jlong buf[LS_JNI_STATS_FIELD_COUNT];
  buf[0] = (jlong)st.state;
  buf[1] = (jlong)st.is_lan;
  buf[2] = (jlong)st.rtt_us;
  buf[3] = (jlong)st.min_rtt_us;
  buf[4] = (jlong)st.owd_excess_us;
  buf[5] = (jlong)st.target_bitrate_bps;
  buf[6] = (jlong)st.pacing_bitrate_bps;
  buf[7] = (jlong)st.delivered_bitrate_bps;
  buf[8] = (jlong)st.fec_overhead_pct;
  buf[9] = (jlong)rand_loss_bits;
  buf[10] = (jlong)cong_loss_bits;
  buf[11] = (jlong)st.packets_sent;
  buf[12] = (jlong)st.packets_received;
  buf[13] = (jlong)st.bytes_sent;
  buf[14] = (jlong)st.bytes_received;
  buf[15] = (jlong)st.frames_sent;
  buf[16] = (jlong)st.frames_received;
  buf[17] = (jlong)st.fec_recovered_shards;
  buf[18] = (jlong)st.nack_retransmits;
  buf[19] = (jlong)st.ltr_recoveries;
  buf[20] = (jlong)st.keyframe_recoveries;
  buf[21] = (jlong)st.replay_rejects;
  buf[22] = (jlong)st.auth_rejects;
  buf[23] = (jlong)st.is_relayed;

  (*env)->SetLongArrayRegion(env, out_fields, 0, LS_JNI_STATS_FIELD_COUNT, buf);
  if ((*env)->ExceptionCheck(env)) {
    (*env)->ExceptionClear(env);
    return JNI_FALSE;
  }
  return JNI_TRUE;
}

JNIEXPORT jstring JNICALL
Java_expo_modules_linkscreen_NativeTransportAndroid_nativeActivePeerAddr(
    JNIEnv *env,
    jobject thiz,
    jlong ptr) {
  (void)thiz;
  JniTransportContext *ctx = ctx_from_handle(ptr);
  if (ctx == NULL || ctx->handle == NULL) return NULL;

  char addr_buf[LS_JNI_PEER_ADDR_CAP];
  memset(addr_buf, 0, sizeof(addr_buf));
  int32_t rc = ls_transport_active_peer_addr(ctx->handle, addr_buf, sizeof(addr_buf));
  if (rc <= 0) return NULL;
  jstring result = (*env)->NewStringUTF(env, addr_buf);
  if ((*env)->ExceptionCheck(env)) {
    (*env)->ExceptionClear(env);
    return NULL;
  }
  return result;
}

JNIEXPORT jint JNICALL
Java_expo_modules_linkscreen_NativeTransportAndroid_nativeLocalPort(
    JNIEnv *env,
    jobject thiz,
    jlong ptr) {
  (void)env;
  (void)thiz;
  JniTransportContext *ctx = ctx_from_handle(ptr);
  if (ctx == NULL || ctx->handle == NULL) return 0;
  return (jint)ls_transport_local_port(ctx->handle);
}

JNIEXPORT void JNICALL
Java_expo_modules_linkscreen_NativeTransportAndroid_nativeDestroy(
    JNIEnv *env,
    jobject thiz,
    jlong ptr) {
  (void)thiz;
  JniTransportContext *ctx = ctx_from_handle(ptr);
  if (ctx == NULL) return;

  /* Join the Rust I/O thread strictly BEFORE releasing JNI GlobalRef so no callback can race teardown. */
  if (ctx->handle != NULL) {
    ls_transport_destroy(ctx->handle);
    ctx->handle = NULL;
  }
  if (ctx->listener_ref != NULL) {
    (*env)->DeleteGlobalRef(env, ctx->listener_ref);
    ctx->listener_ref = NULL;
  }
  free(ctx);
}
