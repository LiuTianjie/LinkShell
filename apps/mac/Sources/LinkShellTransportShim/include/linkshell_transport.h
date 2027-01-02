#ifndef LINKSHELL_TRANSPORT_H
#define LINKSHELL_TRANSPORT_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/* Transport lifecycle states */
typedef enum LsTransportState {
  LS_STATE_IDLE = 0,
  LS_STATE_CONNECTING = 1,
  LS_STATE_CONNECTED = 2,
  LS_STATE_DISCONNECTED = 3,
  LS_STATE_FAILED = 4
} LsTransportState;

/* Video codec identifier */
typedef enum LsVideoCodec {
  LS_CODEC_H264 = 1,
  LS_CODEC_HEVC = 2
} LsVideoCodec;

/* Video chroma subsampling identifier */
typedef enum LsChromaMode {
  LS_CHROMA_420 = 0,
  LS_CHROMA_444 = 1
} LsChromaMode;

/* Bitflags for LsVideoFrameMeta.flags */
#define LS_FRAME_FLAG_KEY         (1u << 0)
#define LS_FRAME_FLAG_LTR_REFRESH (1u << 1)
#define LS_FRAME_FLAG_LTR_MARK    (1u << 2)
#define LS_FRAME_FLAG_YUV444      (1u << 3)

/* Compact binary reliable input event kinds */
typedef enum LsInputKind {
  LS_INPUT_MOUSE_DOWN    = 1,
  LS_INPUT_MOUSE_UP      = 2,
  LS_INPUT_SCROLL        = 3,
  LS_INPUT_KEY_PRESS     = 4,
  LS_INPUT_KEY_DOWN      = 5,
  LS_INPUT_KEY_UP        = 6,
  LS_INPUT_TEXT          = 7,
  LS_INPUT_RELEASE_ALL   = 8,
  LS_INPUT_JSON_COMPAT   = 9,
  /* Payload: 1-byte reason (LS_LIVE_BARGE_IN_*); bypasses generation filtering for instant stop. */
  LS_INPUT_LIVE_BARGE_IN = 10
} LsInputKind;

/* Payload reason byte for LS_INPUT_LIVE_BARGE_IN (kind=10, 2 semantic bytes: [kind][reason]) */
#define LS_LIVE_BARGE_IN_TOUCH_OR_MOUSE 0u
#define LS_LIVE_BARGE_IN_KEYBOARD       1u
#define LS_LIVE_BARGE_IN_EMERGENCY_STOP 2u
#define LS_LIVE_BARGE_IN_SPEECH_END     3u

/* PKT_AUDIO logical stream channels carried in the u8 channel (`is_mic`) parameter */
#define LS_AUDIO_CH_DESKTOP     0u
#define LS_AUDIO_CH_VIRTUAL_MIC 1u
#define LS_AUDIO_CH_LIVE_AI     2u
#define LS_AUDIO_CH_LIVE_MIC    3u

/* Mouse button bitmasks */
#define LS_BTN_LEFT   (1u << 0)
#define LS_BTN_RIGHT  (1u << 1)
#define LS_BTN_MIDDLE (1u << 2)

/* Modifier bitmasks */
#define LS_MOD_CMD   (1u << 0)
#define LS_MOD_SHIFT (1u << 1)
#define LS_MOD_ALT   (1u << 2)
#define LS_MOD_CTRL  (1u << 3)

/* Pointer flags */
#define LS_POINTER_FLAG_REPLACEABLE (1u << 0)
#define LS_POINTER_FLAG_HAS_SCROLL  (1u << 1)

/* Recovery request reasons */
#define LS_RECOVERY_EXPIRED    1
#define LS_RECOVERY_DECODE_ERR 2
#define LS_RECOVERY_KEY_NEEDED 3

/* LinkShell identity keypair (raw 32-byte Ed25519 + X25519 secrets & publics) */
typedef struct LsIdentity {
  uint8_t sign_secret[32];
  uint8_t sign_public[32];
  uint8_t box_secret[32];
  uint8_t box_public[32];
} LsIdentity;

/* Transport configuration */
typedef struct LsTransportConfig {
  /* Bind address as UTF-8 (e.g. "0.0.0.0:0", "127.0.0.1:0"); NULL defaults to "0.0.0.0:0". */
  const char *bind_addr;
  /* Comma-separated advertised local candidate IPs (UTF-8), optional; NULL uses bind IP. */
  const char *advertised_ips;
  /* Local identity (if zeroed, a fresh ephemeral identity is generated). */
  LsIdentity identity;
  uint8_t has_identity;
  /* Optional expected remote Ed25519 sign public key (if has_expected_peer == 1). */
  uint8_t expected_peer_sign_public[32];
  uint8_t has_expected_peer;
  /* Bitrate bounds in bits/sec. 0 uses sensible desktop defaults. */
  uint32_t initial_bitrate_bps;
  uint32_t min_bitrate_bps;
  uint32_t max_bitrate_bps;
  /* Handshake timeout in milliseconds (0 defaults to 2500 ms). */
  uint32_t handshake_timeout_ms;
  /* Frame lifetime deadline in milliseconds (0 defaults to 150 ms). */
  uint32_t frame_deadline_ms;
  /* Preferred codec / chroma capability flags advertised in offer/answer. */
  uint8_t supports_hevc;
  uint8_t supports_yuv444;
  uint8_t supports_ltr;
  /* Optional comma-separated STUN servers ("host:port,..."). NULL uses defaults/env; "" or "off" disables STUN. */
  const char *stun_servers;
  /* Optional JSON array of TURN servers (WebRTC iceServers / turn.credentials shape). NULL/"" disables TURN. */
  const char *turn_servers_json;
  /* Maximum video bitrate in kbps while active path is TURN-relayed (0 defaults to 6000 kbps). */
  uint32_t turn_max_kbps;
} LsTransportConfig;

/* Per-frame metadata exchanged across the C ABI */
typedef struct LsVideoFrameMeta {
  uint32_t frame_id;
  uint32_t ref_frame_id;
  uint32_t ltr_token;
  uint64_t captured_us;
  uint16_t width;
  uint16_t height;
  uint8_t codec;      /* LsVideoCodec */
  uint8_t chroma;     /* LsChromaMode */
  uint8_t flags;      /* LS_FRAME_FLAG_* */
  uint8_t dirty_pct;  /* 0..100 */
} LsVideoFrameMeta;

/* Real-time encoder advice delivered on the sender side */
typedef struct LsEncoderAdvice {
  uint32_t target_bitrate_bps;
  uint32_t keyframe_budget_bytes;
  uint32_t acked_ltr_token;
  uint8_t request_keyframe;
  uint8_t request_ltr_refresh;
  uint8_t has_acked_ltr;
  uint8_t fec_overhead_pct;
  uint8_t admit_frame;
} LsEncoderAdvice;

/* Transport telemetry snapshot */
typedef struct LsTransportStats {
  uint32_t state;
  uint8_t is_lan;
  uint32_t rtt_us;
  uint32_t min_rtt_us;
  uint32_t owd_excess_us;
  uint32_t target_bitrate_bps;
  uint32_t pacing_bitrate_bps;
  uint32_t delivered_bitrate_bps;
  uint32_t fec_overhead_pct;
  float random_loss_rate;
  float congestion_loss_rate;
  uint64_t packets_sent;
  uint64_t packets_received;
  uint64_t bytes_sent;
  uint64_t bytes_received;
  uint64_t frames_sent;
  uint64_t frames_received;
  uint64_t fec_recovered_shards;
  uint64_t nack_retransmits;
  uint64_t ltr_recoveries;
  uint64_t keyframe_recoveries;
  uint64_t replay_rejects;
  uint64_t auth_rejects;
  /* 1 if active media path is relayed via TURN, 0 if direct (LAN / WAN / Tailscale). */
  uint8_t is_relayed;
} LsTransportStats;

/* Callback table invoked from transport I/O thread (must not call ls_transport_destroy inline) */
typedef struct LsTransportCallbacks {
  void (*on_state_changed)(uint32_t state, uint32_t rtt_us, uint8_t is_lan, void *user_data);
  void (*on_video_frame)(const LsVideoFrameMeta *meta, const uint8_t *data, size_t len, void *user_data);
  void (*on_encoder_advice)(const LsEncoderAdvice *advice, void *user_data);
  void (*on_pointer_event)(
      uint32_t generation,
      uint32_t seq,
      uint16_t x_u16,
      uint16_t y_u16,
      uint8_t buttons_mask,
      uint8_t mods_mask,
      int16_t scroll_dx,
      int16_t scroll_dy,
      uint8_t flags,
      void *user_data);
  void (*on_input_event)(
      uint32_t generation,
      uint32_t seq,
      uint8_t kind,
      const uint8_t *payload,
      size_t len,
      void *user_data);
  void (*on_cursor_event)(uint32_t seq, uint16_t x_u16, uint16_t y_u16, uint8_t flags, void *user_data);
  /* `is_mic` carries the 4-channel stream id (LS_AUDIO_CH_DESKTOP=0, VIRTUAL_MIC=1, LIVE_AI=2, LIVE_MIC=3). */
  void (*on_audio_packet)(uint8_t is_mic, const uint8_t *data, size_t len, void *user_data);
  void (*on_control_message)(const uint8_t *data, size_t len, void *user_data);
  /* Optional trickle callback emitted when async STUN reflexive or TURN relayed candidates arrive.
   * json_utf8 is {"ip":"...","port":12345,"relayed":true|false}. May be NULL. */
  void (*on_local_candidate)(const char *json_utf8, size_t len, void *user_data);
} LsTransportCallbacks;

typedef struct LsTransport LsTransport;

/* Generate a fresh Ed25519 + X25519 identity. Returns 0 on success. */
int32_t ls_transport_generate_identity(LsIdentity *out_identity);

/* Create sender or receiver transport instance. Returns NULL on error. */
LsTransport *ls_transport_create_sender(
    const LsTransportConfig *config,
    const LsTransportCallbacks *callbacks,
    void *user_data);

LsTransport *ls_transport_create_receiver(
    const LsTransportConfig *config,
    const LsTransportCallbacks *callbacks,
    void *user_data);

/* Returns the bound local UDP port (host byte order), or 0 on error. */
uint16_t ls_transport_local_port(const LsTransport *handle);

/* Sender: writes JSON offer ticket into out_buf (NUL-terminated). Returns byte length or <0. */
int32_t ls_transport_sender_local_offer_json(
    const LsTransport *handle,
    char *out_buf,
    size_t out_cap);

/* Sender: ingests receiver's JSON answer (remote endpoints + identity verification). Returns 0 or <0. */
int32_t ls_transport_sender_accept_answer_json(
    LsTransport *handle,
    const char *json_utf8,
    size_t json_len);

/* Receiver: ingests sender's JSON offer, immediately initiates 0-RTT UDP HELLO fanout,
 * and writes receiver's JSON answer into out_answer_buf (NUL-terminated). Returns byte length or <0. */
int32_t ls_transport_receiver_connect_offer_json(
    LsTransport *handle,
    const char *offer_json_utf8,
    size_t offer_json_len,
    char *out_answer_buf,
    size_t out_answer_cap);

/* Sender: query current encoder admission & bitrate/LTR advice before encoding a raw frame. */
int32_t ls_transport_query_encoder_advice(
    LsTransport *handle,
    uint8_t dirty_pct,
    LsEncoderAdvice *out_advice);

/* Sender: enqueue an encoded Annex-B video frame for RS-FEC + paced encrypted UDP delivery.
 * Writes the assigned transport frame_id to out_frame_id if non-NULL. Returns 0 or <0. */
int32_t ls_transport_send_video_frame(
    LsTransport *handle,
    const LsVideoFrameMeta *meta,
    const uint8_t *data,
    size_t len,
    uint32_t *out_frame_id);

/* Receiver: report hardware decode result for frame_id (drives ACK-based LTR recovery loop!).
 * decode_ok == 1 acknowledges frame_id / ltr_token as cleanly decoded;
 * decode_ok == 0 reports a hard hardware decode error (invalidates LTR DPB and forces a true IDR);
 * decode_ok == 2 reports a soft discontinuity (e.g. decode queue shed or ref_frame_id gap without
 *                corrupting hardware DPB: requests LTR-preserving RECOVERY_EXPIRED). */
int32_t ls_transport_notify_frame_decoded(
    LsTransport *handle,
    uint32_t frame_id,
    uint32_t ltr_token,
    uint8_t decode_ok);

/* Receiver -> Sender: latest-state pointer overwrite (compact fixed binary, zero JSON). */
int32_t ls_transport_send_pointer(
    LsTransport *handle,
    uint32_t generation,
    uint16_t x_u16,
    uint16_t y_u16,
    uint8_t buttons_mask,
    uint8_t mods_mask,
    int16_t scroll_dx,
    int16_t scroll_dy,
    uint8_t flags);

/* Receiver -> Sender: reliable sequenced input event (piggybacked in recent bundles for 0-RTT loss recovery). */
int32_t ls_transport_send_input_event(
    LsTransport *handle,
    uint32_t generation,
    uint8_t kind,
    const uint8_t *payload,
    size_t len);

/* Sender -> Receiver: compact binary cursor position update. */
int32_t ls_transport_send_cursor(
    LsTransport *handle,
    uint32_t seq,
    uint16_t x_u16,
    uint16_t y_u16,
    uint8_t flags);

/* Bidirectional: binary audio packet on stream channel (`is_mic`: LS_AUDIO_CH_DESKTOP=0,
 * LS_AUDIO_CH_VIRTUAL_MIC=1, LS_AUDIO_CH_LIVE_AI=2, LS_AUDIO_CH_LIVE_MIC=3). */
int32_t ls_transport_send_audio(
    LsTransport *handle,
    uint8_t is_mic,
    const uint8_t *data,
    size_t len);

/* Bidirectional: reliable sequenced control message (e.g. cursor shape, reconfigure metadata). */
int32_t ls_transport_send_control(
    LsTransport *handle,
    const uint8_t *data,
    size_t len);

/* Sender: update active screen input generation gate (older events are dropped). */
int32_t ls_transport_set_input_generation(
    LsTransport *handle,
    uint32_t generation,
    uint8_t enabled);

/* Reset LTR/recovery state on display/resolution/codec/chroma change (next frame must be IDR). */
int32_t ls_transport_reset_recovery(LsTransport *handle);

/* Snapshot current transport statistics. Returns 0 on success. */
int32_t ls_transport_get_stats(
    const LsTransport *handle,
    LsTransportStats *out_stats);

/* Writes the currently selected active peer endpoint ("ip:port", or "turn:ip:port" when relayed,
 * NUL-terminated) into out_buf. Returns byte length (>0), 0 if no active peer yet, or <0 on error. */
int32_t ls_transport_active_peer_addr(
    const LsTransport *handle,
    char *out_buf,
    size_t out_cap);

/* Hint that the previous session used TURN relay: punch TURN and direct in parallel from t=0
 * for instant first-frame reuse while still letting direct paths race and upgrade if better. */
int32_t ls_transport_enable_relay_fast_start(LsTransport *handle);

/* Trigger an immediate zero-cooldown background direct-path reprobe (local LAN/IPv6 re-scan +
 * fresh Dual-STUN reflexive discovery + PathTable probe burst) without disrupting active media. */
int32_t ls_transport_reprobe_direct(LsTransport *handle);

/* Ingest a trickled remote candidate JSON ({"ip":"...","port":12345,"relayed":true|false} or
 * {"endpoint":"ip:port","relayed":true|false}). Returns 0 on success or <0 on error. */
int32_t ls_transport_add_remote_candidate_json(
    LsTransport *handle,
    const char *json_utf8,
    size_t json_len);

/* Stop I/O thread, close socket, zeroize keys, and free handle. Safe with NULL. */
void ls_transport_destroy(LsTransport *handle);

#ifdef __cplusplus
}
#endif

#endif /* LINKSHELL_TRANSPORT_H */
