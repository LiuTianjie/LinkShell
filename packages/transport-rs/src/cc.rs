use std::collections::VecDeque;

/// Feedback summary reported by receiver on each ack cycle (~10-20 ms or per frame).
#[derive(Debug, Clone, Copy)]
pub struct NetworkFeedback {
    pub now_us: u64,
    pub echoed_send_us: u64,
    pub recv_now_us: u64,
    pub acked_bytes_total: u64,
    pub lost_packets: u32,
    pub received_packets: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CongestionState {
    Normal,
    Overusing,
    Underusing,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LossClass {
    None,
    RandomWireless,
    Congestion,
}

#[derive(Debug, Clone)]
pub struct CcConfig {
    pub initial_bitrate_bps: u32,
    pub min_bitrate_bps: u32,
    pub max_bitrate_bps: u32,
    pub max_queue_ms: f64,
}

impl Default for CcConfig {
    fn default() -> Self {
        Self {
            initial_bitrate_bps: 12_000_000,
            min_bitrate_bps: 300_000,
            max_bitrate_bps: 55_000_000,
            max_queue_ms: 60.0,
        }
    }
}

/// Desktop-burst-aware congestion controller & microsecond pacer.
///
/// Replaces WebRTC GCC's video-call assumptions with three desktop-specific mechanisms:
/// 1. **One-way queuing delay (OWD) gradient trendline**: clock-offset invariant inter-packet
///    delay delta with windowed baseline tracking (`min_owd_us`).
/// 2. **Burst credit bucket**: lets sudden 200-400 KB IDE scrolls / window switches / keyframes
///    drain immediately at up to 3x pacing rate without misclassifying serialization time as
///    router congestion.
/// 3. **Loss classification**: correlates packet loss with simultaneous OWD excess & gradient.
///    Random Wi-Fi loss (flat OWD) keeps video bitrate high and raises adaptive RS-FEC instead
///    of slashing sharpness; true congestion loss (rising/elevated OWD) backs off immediately.
pub struct DesktopCongestionController {
    cfg: CcConfig,
    target_bitrate_bps: f64,
    delivered_bitrate_bps: f64,
    pacing_ceiling_bps: Option<f64>,

    // RTT & LAN classification
    srtt_us: f64,
    min_rtt_us: f64,
    peer_is_private_lan: bool,
    is_lan: bool,
    lan_fast_started: bool,
    /// Active on initial non-LAN connections so Frame #1 starts at a disciplined <=6 Mbps /
    /// <=96 KB keyframe budget (preventing 5.5 Mbps WAN cold-start NACK storms) and ramps
    /// cleanly to 20+ Mbps in <1.0s on healthy 25+ Mbps WAN links, exiting immediately on congestion.
    wan_startup: bool,
    wan_startup_capped: bool,
    last_measured_bps: f64,
    /// Optional bitrate ceiling enforced while active path is TURN-relayed (default 6 Mbps).
    relay_max_bitrate_bps: Option<f64>,

    // Clock-offset-invariant one-way delay baseline & trendline
    owd_samples: VecDeque<(u64, i64)>, // (now_us, raw_owd_us = recv_us - send_us)
    min_owd_us: Option<i64>,
    owd_excess_ms: f64,
    prev_owd_excess_ms: f64,
    owd_gradient_ms_per_s: f64,
    last_feedback_us: u64,
    last_acked_bytes: u64,
    last_acked_recv_us: u64,
    last_decrease_us: u64,
    last_increase_us: u64,

    // 10s windowed max-delivered-BW filter over network-limited intervals (prevents idle poisoning)
    bw_samples: VecDeque<(u64, f64)>,
    recent_net_limited_bw_bps: f64,
    net_limited_streak: u32,
    pacer_ever_used: bool,
    media_bytes_sent_window: usize,
    peak_queued_bytes_window: usize,
    last_media_tx_us: u64,

    // Wi-Fi-friendly LAN floor auto-lift tracking
    sustained_overuse_count: u32,
    consecutive_owd_spikes: u32,

    // Loss classification
    random_loss_ewma: f32,
    congestion_loss_ewma: f32,
    last_loss_class: LossClass,
    state: CongestionState,

    // Desktop burst credit & microsecond pacer
    burst_credit_bytes: f64,
    last_credit_refill_us: u64,
    next_pace_us: u64,
    queued_bytes: usize,
    consecutive_skips: u32,
}

impl DesktopCongestionController {
    pub fn new(cfg: CcConfig) -> Self {
        let initial = (cfg.initial_bitrate_bps as f64)
            .clamp(cfg.min_bitrate_bps as f64, cfg.max_bitrate_bps as f64);
        Self {
            cfg,
            target_bitrate_bps: initial,
            delivered_bitrate_bps: initial,
            pacing_ceiling_bps: None,
            srtt_us: 0.0,
            min_rtt_us: f64::MAX,
            peer_is_private_lan: false,
            is_lan: false,
            lan_fast_started: false,
            wan_startup: true,
            wan_startup_capped: false,
            last_measured_bps: 0.0,
            relay_max_bitrate_bps: None,
            owd_samples: VecDeque::with_capacity(128),
            min_owd_us: None,
            owd_excess_ms: 0.0,
            prev_owd_excess_ms: 0.0,
            owd_gradient_ms_per_s: 0.0,
            last_feedback_us: 0,
            last_acked_bytes: 0,
            last_acked_recv_us: 0,
            last_decrease_us: 0,
            last_increase_us: 0,
            bw_samples: VecDeque::with_capacity(128),
            recent_net_limited_bw_bps: 0.0,
            net_limited_streak: 0,
            pacer_ever_used: false,
            media_bytes_sent_window: 0,
            peak_queued_bytes_window: 0,
            last_media_tx_us: 0,
            sustained_overuse_count: 0,
            consecutive_owd_spikes: 0,
            random_loss_ewma: 0.0,
            congestion_loss_ewma: 0.0,
            last_loss_class: LossClass::None,
            state: CongestionState::Normal,
            burst_credit_bytes: 262_144.0,
            last_credit_refill_us: 0,
            next_pace_us: 0,
            queued_bytes: 0,
            consecutive_skips: 0,
        }
    }

    pub fn set_peer_private_lan(&mut self, private_lan: bool) {
        self.peer_is_private_lan = private_lan;
        self.update_is_lan();
        self.maybe_trigger_lan_fast_start();
    }

    /// Resets OWD and RTT baselines when `PathTable` switches to a different active peer path
    /// (e.g. dead 3ms LAN -> 40ms Tailscale/WAN failover, or Tailscale -> LAN roaming) so a
    /// stale baseline from the old path can never cause permanent false `Overusing` or stale `is_lan`.
    pub fn on_path_switched(&mut self, private_lan: bool, path_rtt_us: Option<u64>) {
        self.peer_is_private_lan = private_lan;
        self.owd_samples.clear();
        self.min_owd_us = None;
        self.owd_excess_ms = 0.0;
        self.prev_owd_excess_ms = 0.0;
        self.owd_gradient_ms_per_s = 0.0;
        self.consecutive_owd_spikes = 0;
        self.sustained_overuse_count = 0;
        self.state = CongestionState::Normal;
        if let Some(rtt_us) = path_rtt_us {
            let rtt = (rtt_us as f64).clamp(50.0, 5_000_000.0);
            self.min_rtt_us = rtt;
            self.srtt_us = rtt;
            self.update_is_lan();
            self.maybe_trigger_lan_fast_start();
        } else {
            self.min_rtt_us = f64::MAX;
            self.srtt_us = 0.0;
            self.is_lan = false;
        }
        self.burst_credit_bytes = self.burst_credit_bytes.min(self.max_burst_credit_bytes());
        if !self.is_lan {
            // Established session failing over from LAN -> WAN keeps its proven rate and adapts smoothly.
            self.wan_startup = false;
            self.wan_startup_capped = true;
        }
    }

    /// Sets or clears an active TURN relay bitrate ceiling (in bits/sec).
    /// Immediately clamps `target_bitrate_bps` when entering a relayed path, and lifts the
    /// cap cleanly when roaming up to a direct LAN/WAN path.
    pub fn set_relay_bitrate_cap(&mut self, max_bps: Option<u32>) {
        self.relay_max_bitrate_bps = max_bps.map(|b| {
            (b as f64).clamp(
                self.cfg.min_bitrate_bps as f64,
                self.cfg.max_bitrate_bps as f64,
            )
        });
        if let Some(cap) = self.relay_max_bitrate_bps {
            if self.target_bitrate_bps > cap {
                self.target_bitrate_bps = cap;
            }
            if self.delivered_bitrate_bps > cap {
                self.delivered_bitrate_bps = cap;
            }
            self.is_lan = false;
            self.burst_credit_bytes = self.burst_credit_bytes.min(self.max_burst_credit_bytes());
        }
    }

    #[inline]
    fn effective_max_bitrate_bps(&self) -> f64 {
        let base = self.cfg.max_bitrate_bps as f64;
        match self.relay_max_bitrate_bps {
            Some(cap) => base.min(cap),
            None => base,
        }
    }

    /// Applies the disciplined WAN Startup bitrate cap (<= 6 Mbps) on initial non-LAN connect
    /// so Frame #1 never blasts a speculative 20 Mbps / 500 KB IDR into a 5.5 Mbps uplink.
    pub fn apply_wan_startup_cap(&mut self) {
        if self.is_lan || self.lan_fast_started || self.wan_startup_capped {
            return;
        }
        self.wan_startup_capped = true;
        self.wan_startup = true;
        let wan_initial = 6_000_000.0_f64.clamp(
            self.cfg.min_bitrate_bps as f64,
            self.cfg.max_bitrate_bps as f64,
        );
        if self.target_bitrate_bps > wan_initial {
            self.target_bitrate_bps = wan_initial;
            self.delivered_bitrate_bps = self.delivered_bitrate_bps.min(wan_initial);
        }
        self.burst_credit_bytes = self.burst_credit_bytes.min(self.max_burst_credit_bytes());
    }

    fn update_is_lan(&mut self) {
        if self.relay_max_bitrate_bps.is_some() {
            // A TURN-relayed connection must NEVER classify as LAN even if the relay POP
            // sits in the same city at <8ms RTT.
            self.is_lan = false;
            return;
        }
        if !self.min_rtt_us.is_finite() {
            return;
        }
        // RFC1918/loopback Wi-Fi 6 LANs sit at 6-25 ms min RTT (up to ~32 ms on cold Wi-Fi ARP/PS-Poll
        // wake or mesh hops) with transient 60-100 ms scan spikes; keep `is_lan = true` while
        // `min_rtt < 35 ms`. Public/CGNAT/Tailscale paths still require sub-8 ms RTT to classify as LAN.
        let (min_cap, srtt_cap) = if self.peer_is_private_lan {
            (35_000.0, 120_000.0)
        } else {
            (8_000.0, 25_000.0)
        };
        self.is_lan =
            self.min_rtt_us < min_cap && (self.srtt_us <= 0.0 || self.srtt_us < srtt_cap);
    }

    fn lan_floor_bps(&self) -> Option<f64> {
        if self.is_lan
            && self.min_rtt_us < 35_000.0
            && self.congestion_loss_ewma < 0.02
            && self.sustained_overuse_count < 6
        {
            Some(14_000_000.0_f64.min(self.cfg.max_bitrate_bps as f64))
        } else {
            None
        }
    }

    fn maybe_trigger_lan_fast_start(&mut self) {
        // LAN fast-start: jump straight to high desktop clarity bitrate instead of slow ramp.
        // Keep Wi-Fi LANs (>=4 ms) at >=16 Mbps (or caller's higher LAN initial) and wired LAN at >=24 Mbps.
        if self.is_lan {
            self.wan_startup = false;
        }
        if self.is_lan && !self.lan_fast_started {
            self.lan_fast_started = true;
            let desired = if self.min_rtt_us < 4_000.0 {
                24_000_000.0_f64
            } else {
                16_000_000.0_f64
            };
            let cfg_init = (self.cfg.initial_bitrate_bps as f64)
                .clamp(self.cfg.min_bitrate_bps as f64, self.cfg.max_bitrate_bps as f64);
            let lan_start = desired.max(cfg_init).min(self.cfg.max_bitrate_bps as f64);
            self.target_bitrate_bps = self.target_bitrate_bps.max(lan_start);
            self.delivered_bitrate_bps = self.target_bitrate_bps;
            self.burst_credit_bytes = self.max_burst_credit_bytes();
        }
    }

    pub fn on_handshake_rtt(&mut self, rtt_us: u64, now_us: u64) {
        let rtt = (rtt_us as f64).clamp(50.0, 5_000_000.0);
        self.srtt_us = rtt;
        self.min_rtt_us = self.min_rtt_us.min(rtt);
        self.update_is_lan();
        self.last_credit_refill_us = now_us;
        self.last_feedback_us = now_us;
        self.last_increase_us = now_us;
        if self.is_lan {
            self.maybe_trigger_lan_fast_start();
        } else {
            self.apply_wan_startup_cap();
        }
    }

    /// Lightweight RTT refresh from keepalive pongs: smooths SRTT/min_rtt/is_lan
    /// without resetting burst credit refill timestamps or disabling feedback timeouts.
    pub fn on_keepalive_rtt(&mut self, rtt_us: u64) {
        let rtt = (rtt_us as f64).clamp(50.0, 5_000_000.0);
        if self.srtt_us <= 0.0 {
            self.srtt_us = rtt;
        } else {
            self.srtt_us = self.srtt_us * 0.875 + rtt * 0.125;
        }
        self.min_rtt_us = self.min_rtt_us.min(rtt);
        self.update_is_lan();
        self.maybe_trigger_lan_fast_start();
    }

    /// Loss-only update when feedback arrives without a fresh video shard timing sample
    /// (for instance, during a still desktop carrying cursor/audio/keepalive traffic).
    pub fn on_loss_only(&mut self, lost_packets: u32, received_packets: u32) {
        let total_pkts = received_packets.saturating_add(lost_packets);
        if total_pkts < 4 {
            return;
        }
        let loss_ratio = (lost_packets as f32) / (total_pkts as f32);
        if loss_ratio <= 0.0005 {
            self.random_loss_ewma *= 0.90;
            self.congestion_loss_ewma *= 0.85;
            self.last_loss_class = LossClass::None;
        } else {
            self.random_loss_ewma = self.random_loss_ewma * 0.70 + loss_ratio * 0.30;
            self.last_loss_class = LossClass::RandomWireless;
        }
    }

    pub fn on_feedback(&mut self, fb: NetworkFeedback) {
        if fb.now_us <= fb.echoed_send_us {
            return;
        }
        let rtt_us = (fb.now_us - fb.echoed_send_us) as f64;
        if rtt_us > 5_000_000.0 {
            return;
        }
        if self.srtt_us <= 0.0 {
            self.srtt_us = rtt_us;
        } else {
            self.srtt_us = self.srtt_us * 0.875 + rtt_us * 0.125;
        }
        self.min_rtt_us = self.min_rtt_us.min(rtt_us);
        self.update_is_lan();
        self.maybe_trigger_lan_fast_start();

        // 1. One-way queuing delay baseline (windowed over 10 s so clock drift never corrupts it).
        let raw_owd_us = (fb.recv_now_us as i64).wrapping_sub(fb.echoed_send_us as i64);
        self.owd_samples.push_back((fb.now_us, raw_owd_us));
        while let Some(&(ts, _)) = self.owd_samples.front() {
            if fb.now_us.saturating_sub(ts) > 10_000_000 {
                self.owd_samples.pop_front();
            } else {
                break;
            }
        }
        let min_owd = self
            .owd_samples
            .iter()
            .map(|&(_, v)| v)
            .min()
            .unwrap_or(raw_owd_us);
        self.min_owd_us = Some(min_owd);
        let excess_ms = ((raw_owd_us.saturating_sub(min_owd)) as f64 / 1000.0).max(0.0);

        let fb_gap_us = if self.last_feedback_us > 0 && fb.now_us > self.last_feedback_us {
            fb.now_us - self.last_feedback_us
        } else {
            20_000
        };
        if fb_gap_us > 250_000 {
            // Returning from an idle desktop period: don't let stale pre-idle excess distort gradient.
            self.prev_owd_excess_ms = excess_ms;
            self.owd_gradient_ms_per_s = 0.0;
            self.owd_excess_ms = excess_ms * 0.5;
        } else {
            let dt_s = (fb_gap_us as f64 / 1_000_000.0).clamp(0.005, 1.0);
            let instant_grad = (excess_ms - self.prev_owd_excess_ms) / dt_s;
            self.owd_gradient_ms_per_s = self.owd_gradient_ms_per_s * 0.70 + instant_grad * 0.30;
            self.prev_owd_excess_ms = excess_ms;
            self.owd_excess_ms = self.owd_excess_ms * 0.4 + excess_ms * 0.6;
        }
        self.last_feedback_us = fb.now_us;

        let min_bps = self.cfg.min_bitrate_bps as f64;
        let max_bps = self.effective_max_bitrate_bps();

        // 2. Delivered throughput measurement with idle-gap reset & 10s max-BW filter over
        //    network-limited intervals only (eliminates desktop stillness poisoning!).
        if self.last_acked_recv_us > 0
            && fb.recv_now_us > self.last_acked_recv_us
            && fb.acked_bytes_total >= self.last_acked_bytes
        {
            let delta_us = fb.recv_now_us - self.last_acked_recv_us;
            let delta_bytes = fb.acked_bytes_total - self.last_acked_bytes;
            if delta_us > 250_000 {
                // Idle desktop gap (>250ms): reset measurement window without lowering delivered BW!
                self.last_acked_bytes = fb.acked_bytes_total;
                self.last_acked_recv_us = fb.recv_now_us;
                self.media_bytes_sent_window = 0;
                self.peak_queued_bytes_window = self.queued_bytes;
                self.net_limited_streak = 0;
                self.last_measured_bps = 0.0;
            } else if delta_us >= 40_000 && delta_bytes >= 1_200 {
                let bps = (delta_bytes as f64) * 8.0 * 1_000_000.0 / (delta_us as f64);
                self.last_measured_bps = bps;
                let is_app_limited = if self.pacer_ever_used {
                    let expected_bytes =
                        self.target_bitrate_bps * (delta_us as f64 / 1_000_000.0) / 8.0;
                    let had_queue =
                        self.peak_queued_bytes_window >= 3_600 || self.queued_bytes >= 3_600;
                    let high_util = (self.media_bytes_sent_window as f64) >= expected_bytes * 0.45;
                    let idle_tx = self.last_media_tx_us > 0
                        && fb.now_us.saturating_sub(self.last_media_tx_us) > 80_000;
                    idle_tx || (!had_queue && !high_util)
                } else {
                    false
                };

                while let Some(&(ts, _)) = self.bw_samples.front() {
                    if fb.now_us.saturating_sub(ts) > 10_000_000 {
                        self.bw_samples.pop_front();
                    } else {
                        break;
                    }
                }

                if !is_app_limited {
                    self.net_limited_streak = self.net_limited_streak.saturating_add(1);
                    self.bw_samples.push_back((fb.now_us, bps));
                    if self.recent_net_limited_bw_bps <= 0.0 {
                        self.recent_net_limited_bw_bps = bps;
                    } else {
                        self.recent_net_limited_bw_bps =
                            self.recent_net_limited_bw_bps * 0.65 + bps * 0.35;
                    }
                    let window_max = self
                        .bw_samples
                        .iter()
                        .map(|&(_, v)| v)
                        .fold(0.0_f64, f64::max);
                    if self.state == CongestionState::Overusing {
                        self.delivered_bitrate_bps =
                            self.recent_net_limited_bw_bps.clamp(min_bps, max_bps);
                    } else {
                        self.delivered_bitrate_bps = window_max
                            .max(self.recent_net_limited_bw_bps)
                            .clamp(min_bps, max_bps);
                    }
                } else {
                    // App-limited interval: NEVER pull delivered estimate downward,
                    // only accept upward proof of available capacity!
                    self.net_limited_streak = 0;
                    if bps > self.delivered_bitrate_bps {
                        self.bw_samples.push_back((fb.now_us, bps));
                        self.delivered_bitrate_bps = bps.min(max_bps);
                    }
                }

                self.last_acked_bytes = fb.acked_bytes_total;
                self.last_acked_recv_us = fb.recv_now_us;
                self.media_bytes_sent_window = 0;
                self.peak_queued_bytes_window = self.queued_bytes;
            }
        } else {
            self.last_acked_bytes = fb.acked_bytes_total;
            self.last_acked_recv_us = fb.recv_now_us;
            self.media_bytes_sent_window = 0;
            self.peak_queued_bytes_window = self.queued_bytes;
        }

        // 3. Loss classification: separate random Wi-Fi packet loss from router bufferbloat.
        let total_pkts = fb.received_packets.saturating_add(fb.lost_packets);
        let loss_ratio = if total_pkts >= 4 {
            (fb.lost_packets as f32) / (total_pkts as f32)
        } else {
            0.0
        };

        let queue_building = self.owd_excess_ms > 15.0
            || (self.owd_excess_ms > 8.0 && self.owd_gradient_ms_per_s > 15.0);

        let loss_class = if loss_ratio <= 0.0005 {
            self.random_loss_ewma *= 0.90;
            self.congestion_loss_ewma *= 0.85;
            LossClass::None
        } else if !queue_building && self.owd_excess_ms <= 12.0 && self.owd_gradient_ms_per_s <= 10.0
        {
            // Flat OWD + packet loss => random wireless/link corruption, NOT congestion!
            self.random_loss_ewma = self.random_loss_ewma * 0.70 + loss_ratio * 0.30;
            self.congestion_loss_ewma *= 0.85;
            LossClass::RandomWireless
        } else {
            // Loss accompanied by queuing delay => true congestion loss.
            self.congestion_loss_ewma = self.congestion_loss_ewma * 0.65 + loss_ratio * 0.35;
            LossClass::Congestion
        };
        self.last_loss_class = loss_class;

        // 4. Bitrate control decisions: smooth OWD backoff (NO 16x cliff!) + Wi-Fi-friendly LAN floor.
        let rtt_floor_us = self.srtt_us.clamp(25_000.0, 250_000.0) as u64;

        let raw_owd_overuse = self.owd_excess_ms > 22.0
            || (self.owd_excess_ms > 14.0 && self.owd_gradient_ms_per_s > 18.0);
        if raw_owd_overuse {
            self.consecutive_owd_spikes = self.consecutive_owd_spikes.saturating_add(1);
        } else {
            self.consecutive_owd_spikes = 0;
        }
        // On private Wi-Fi LANs, tolerate single-sample scan/aggregation jitter blips unless
        // OWD excess is sustained (>=2 feedbacks) or accompanied by real loss.
        let severe_queue = if self.is_lan && self.peer_is_private_lan {
            self.owd_excess_ms > 32.0
                || (raw_owd_overuse && self.consecutive_owd_spikes >= 2)
        } else {
            raw_owd_overuse
        };
        let congestion_event = severe_queue || loss_class == LossClass::Congestion;

        if congestion_event {
            self.state = CongestionState::Overusing;
            // Require sustained OWD overuse (>=2 consecutive spikes) or real congestion loss
            // before exiting WAN Startup so a single transient Tailscale micro-spike at t=0.3s
            // never strands a clean 25-100 Mbps WAN at 5.5 Mbps (#108/#109).
            if self.consecutive_owd_spikes >= 2 || loss_class == LossClass::Congestion {
                self.wan_startup = false;
            }
            if self.owd_excess_ms > 35.0
                && (self.congestion_loss_ewma >= 0.015 || self.net_limited_streak >= 3)
            {
                self.sustained_overuse_count = self.sustained_overuse_count.saturating_add(1);
            }
            if fb.now_us.saturating_sub(self.last_decrease_us) >= rtt_floor_us {
                // Smooth multiplicative reduction (0.85x on OWD overuse, down to 0.75x on heavy
                // congestion loss) — NEVER cliff-drop to app-limited `delivered * 0.92`!
                let factor = if loss_class == LossClass::Congestion {
                    (0.85 - (loss_ratio as f64 * 0.5).min(0.10)).clamp(0.75, 0.85)
                } else {
                    0.85
                };
                let mut reduced = self.target_bitrate_bps * factor;
                if let Some(floor) = self.lan_floor_bps() {
                    reduced = reduced.max(floor);
                }
                self.target_bitrate_bps = reduced.clamp(min_bps, max_bps);

                // Keep pacer ceiling strictly above target bitrate (>=1.35x) so frames never
                // stall in the pacer and trigger expiry death spirals on constrained WAN links.
                let net_ref = if self.net_limited_streak >= 2 && self.recent_net_limited_bw_bps > 0.0
                {
                    self.recent_net_limited_bw_bps * 1.25
                } else {
                    self.target_bitrate_bps * 1.45
                };
                let ceil = net_ref
                    .max(self.target_bitrate_bps * 1.35)
                    .clamp(min_bps * 1.5, max_bps * 2.5);
                self.pacing_ceiling_bps = Some(ceil);
                // Trim burst credit moderately on congestion so recovery frames still clear cleanly.
                self.burst_credit_bytes *= 0.65;
                self.last_decrease_us = fb.now_us;
            }
        } else if (self.owd_excess_ms < 8.0 && self.owd_gradient_ms_per_s <= 5.0)
            || (!self.is_lan
                && !self.wan_startup
                && self.delivered_bitrate_bps > self.target_bitrate_bps * 1.5
                && self.congestion_loss_ewma < 0.005
                && self.owd_excess_ms < 10.0
                && self.owd_gradient_ms_per_s <= 5.0)
        {
            self.state = CongestionState::Normal;
            self.sustained_overuse_count = self.sustained_overuse_count.saturating_sub(1);
            let startup_active = !self.is_lan
                && self.wan_startup
                && self.congestion_loss_ewma < 0.005
                && self.last_measured_bps >= self.target_bitrate_bps * 0.35;
            let wan_clean_headroom = !self.is_lan
                && !startup_active
                && self.delivered_bitrate_bps > self.target_bitrate_bps * 1.5
                && self.congestion_loss_ewma < 0.005
                && self.owd_excess_ms < 10.0;
            let probe_interval_us = if startup_active {
                (self.srtt_us as u64).clamp(75_000, 120_000)
            } else if self.is_lan {
                120_000
            } else if wan_clean_headroom {
                180_000
            } else {
                250_000
            };
            if fb.now_us.saturating_sub(self.last_increase_us) >= probe_interval_us {
                // Note: RandomWireless loss does NOT prevent bitrate maintenance or gentle growth
                // (FEC handles it without turning crisp text blurry).
                let (growth, additive) = if startup_active {
                    (1.25, 150_000.0)
                } else if self.is_lan {
                    (1.12, 250_000.0)
                } else if wan_clean_headroom {
                    (1.15, 150_000.0)
                } else {
                    (1.07, 80_000.0)
                };
                let mut next = (self.target_bitrate_bps * growth + additive).min(max_bps);
                if startup_active && self.delivered_bitrate_bps > self.target_bitrate_bps {
                    // Adopt empirically proven delivered headroom cleanly during WAN Startup.
                    next = next.max((self.delivered_bitrate_bps * 0.90).min(max_bps));
                }
                if let Some(floor) = self.lan_floor_bps() {
                    next = next.max(floor);
                }
                self.target_bitrate_bps = next;
                if self.wan_startup && (next >= 20_000_000.0 || next >= max_bps * 0.95) {
                    self.wan_startup = false;
                }
                if let Some(ceil) = self.pacing_ceiling_bps {
                    let next_ceil = (ceil * 1.15 + 200_000.0).max(self.target_bitrate_bps * 1.5);
                    self.pacing_ceiling_bps = if next_ceil >= max_bps * 2.5 {
                        None
                    } else {
                        Some(next_ceil)
                    };
                }
                self.last_increase_us = fb.now_us;
            }
        } else {
            self.state = CongestionState::Underusing;
        }
    }

    pub fn on_feedback_timeout(&mut self, now_us: u64, has_inflight: bool) {
        if !has_inflight || self.last_feedback_us == 0 {
            return;
        }
        let timeout_us = (self.srtt_us * 4.0).clamp(150_000.0, 1_000_000.0) as u64;
        if now_us.saturating_sub(self.last_feedback_us) > timeout_us
            && now_us.saturating_sub(self.last_decrease_us) > timeout_us
        {
            self.target_bitrate_bps =
                (self.target_bitrate_bps * 0.75).max(self.cfg.min_bitrate_bps as f64);
            self.burst_credit_bytes *= 0.25;
            self.last_decrease_us = now_us;
            self.wan_startup = false;
            self.state = CongestionState::Overusing;
        }
    }

    fn max_burst_credit_bytes(&self) -> f64 {
        // LAN gets generous 256 KB burst credit for instant 4K page flips; WAN stays modest (32 KB)
        // so ISP uplink buffers (~50-85 ms) never suffer micro-burst tail-drops.
        if self.is_lan {
            (self.target_bitrate_bps * 0.08 / 8.0).max(262_144.0)
        } else {
            (self.target_bitrate_bps * 0.03 / 8.0).clamp(16_384.0, 48_000.0)
        }
    }

    fn refill_burst_credit(&mut self, now_us: u64) {
        if self.last_credit_refill_us == 0 {
            self.last_credit_refill_us = now_us;
            return;
        }
        if now_us > self.last_credit_refill_us {
            let dt_s = ((now_us - self.last_credit_refill_us) as f64 / 1_000_000.0).min(0.5);
            let max_credit = self.max_burst_credit_bytes();
            let refill = (self.target_bitrate_bps / 8.0) * dt_s * 0.5;
            self.burst_credit_bytes = (self.burst_credit_bytes + refill).min(max_credit);
            self.last_credit_refill_us = now_us;
        }
    }

    pub fn set_queued_bytes(&mut self, bytes: usize) {
        self.queued_bytes = bytes;
        if bytes > self.peak_queued_bytes_window {
            self.peak_queued_bytes_window = bytes;
        }
    }

    /// True if a paced media packet may be transmitted at `now_us`.
    pub fn pacer_ready(&self, now_us: u64) -> bool {
        now_us + 100 >= self.next_pace_us
    }

    pub fn next_pace_us(&self) -> u64 {
        self.next_pace_us
    }

    /// Advances the microsecond pacing clock after transmitting a packet of `wire_bytes`.
    /// Uses desktop burst credit to drain page flips & keyframes at up to 3x bitrate without stalling.
    pub fn on_packet_sent(&mut self, wire_bytes: usize, now_us: u64, is_priority: bool) {
        self.refill_burst_credit(now_us);
        if is_priority {
            return;
        }
        self.pacer_ever_used = true;
        self.media_bytes_sent_window = self.media_bytes_sent_window.saturating_add(wire_bytes);
        self.last_media_tx_us = now_us;
        let bytes = wire_bytes as f64;
        // On WAN links that have seen congestion (`pacing_ceiling_bps.is_some()`), drain smoothly
        // at nominal pacing rate without micro-burst spikes that overflow ISP router queues.
        let allow_burst = self.burst_credit_bytes >= bytes
            && self.state != CongestionState::Overusing
            && (self.is_lan || self.pacing_ceiling_bps.is_none());
        let pacing_rate = if allow_burst {
            self.burst_credit_bytes -= bytes;
            self.burst_pacing_bitrate_bps()
        } else {
            self.pacing_bitrate_bps()
        };
        let tx_us = (bytes * 8.0 * 1_000_000.0 / pacing_rate.max(200_000.0)) as u64;
        // Bounded catch-up prevents a suspended thread from dumping an unbounded burst on wake.
        let base = self.next_pace_us.max(now_us.saturating_sub(2_000));
        self.next_pace_us = base.saturating_add(tx_us);
    }

    /// Read-only frame admission preview used by feedback callbacks (NEVER mutates state).
    /// Strictly enforces `queue_ms <= max_queue_ms` for delta frames so constrained links never
    /// force-admit delta frames behind an in-flight IDR or into an already-saturated pacer queue.
    pub fn peek_admit_frame(&self, dirty_pct: u8, is_recovery: bool, queued_bytes: usize) -> bool {
        if is_recovery {
            return true;
        }
        let rate = self.pacing_bitrate_bps().max(300_000.0);
        let queue_ms = (queued_bytes as f64) * 8.0 * 1000.0 / rate;
        let effective_limit = if dirty_pct >= 60 && self.burst_credit_bytes >= 65_536.0 {
            self.cfg.max_queue_ms * 1.25
        } else {
            self.cfg.max_queue_ms
        };
        queue_ms <= effective_limit
    }

    /// Frame admission decision before encoding a raw captured frame.
    /// Keeps pacing queue strictly under `max_queue_ms` without force-admitting stale deltas.
    pub fn admit_frame(&mut self, dirty_pct: u8, is_recovery: bool) -> bool {
        if is_recovery {
            self.consecutive_skips = 0;
            return true;
        }
        let admit = self.peek_admit_frame(dirty_pct, false, self.queued_bytes);
        if !admit {
            self.consecutive_skips = self.consecutive_skips.saturating_add(1);
            false
        } else {
            self.consecutive_skips = 0;
            true
        }
    }

    pub fn target_bitrate_bps(&self) -> u32 {
        self.target_bitrate_bps
            .min(self.effective_max_bitrate_bps())
            .round() as u32
    }

    pub fn delivered_bitrate_bps(&self) -> u32 {
        self.delivered_bitrate_bps.round() as u32
    }

    pub fn pacing_bitrate_bps(&self) -> f64 {
        let gain = if self.is_lan { 2.0 } else { 1.25 };
        let eff_target = self.target_bitrate_bps.min(self.effective_max_bitrate_bps());
        let nominal = eff_target * gain;
        let floor = (eff_target * 1.15).max(self.cfg.min_bitrate_bps as f64);
        match self.pacing_ceiling_bps {
            Some(c) => nominal.min(c).max(floor),
            None => nominal.max(floor),
        }
    }

    pub fn burst_pacing_bitrate_bps(&self) -> f64 {
        let gain = if self.is_lan { 3.0 } else { 1.5 };
        let eff_target = self.target_bitrate_bps.min(self.effective_max_bitrate_bps());
        let burst = eff_target * gain;
        let cap = self.effective_max_bitrate_bps() * gain;
        let floor = self.pacing_bitrate_bps();
        match self.pacing_ceiling_bps {
            Some(c) => burst.min(c * if self.is_lan { 1.5 } else { 1.15 }).min(cap).max(floor),
            None => burst.min(cap).max(floor),
        }
    }

    /// Keyframe byte budget (~160 ms at pacing rate on LAN; capped <= 96 KB during initial WAN
    /// Startup before link capacity is proven so Frame #1 never triggers a 5.5 Mbps NACK storm).
    pub fn keyframe_budget_bytes(&self) -> u32 {
        if !self.is_lan && self.wan_startup {
            let bytes = (self.target_bitrate_bps * 0.13 / 8.0) as u32;
            return bytes.clamp(32 * 1024, 96 * 1024);
        }
        let window_s = if self.is_lan { 0.16 } else { 0.13 };
        let cap = if self.is_lan { 512 * 1024 } else { 256 * 1024 };
        let bytes = (self.pacing_bitrate_bps() * window_s / 8.0) as u32;
        bytes.clamp(32 * 1024, cap)
    }

    pub fn is_lan(&self) -> bool {
        self.is_lan
    }

    pub fn rtt_us(&self) -> u32 {
        self.srtt_us.round().clamp(0.0, u32::MAX as f64) as u32
    }

    pub fn min_rtt_us(&self) -> u32 {
        if self.min_rtt_us.is_finite() && self.min_rtt_us < u32::MAX as f64 {
            self.min_rtt_us.round() as u32
        } else {
            0
        }
    }

    pub fn owd_excess_us(&self) -> u32 {
        (self.owd_excess_ms * 1000.0).round().clamp(0.0, u32::MAX as f64) as u32
    }

    pub fn random_loss_rate(&self) -> f32 {
        self.random_loss_ewma
    }

    pub fn congestion_loss_rate(&self) -> f32 {
        self.congestion_loss_ewma
    }

    pub fn last_loss_class(&self) -> LossClass {
        self.last_loss_class
    }

    pub fn state(&self) -> CongestionState {
        self.state
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lan_fast_start_and_random_wifi_loss_does_not_slash_bitrate() {
        let mut cc = DesktopCongestionController::new(CcConfig::default());
        cc.on_handshake_rtt(1_200, 1_000_000);
        assert!(cc.is_lan());
        let initial = cc.target_bitrate_bps();
        assert!(initial >= 24_000_000, "expected LAN fast-start >= 24 Mbps, got {initial}");

        // Simulate 2.5% random Wi-Fi loss with flat 1.2 ms OWD (zero queuing).
        let mut bytes = 0u64;
        for step in 1..=20u64 {
            let now = 1_000_000 + step * 50_000;
            let send = now - 1_200;
            let recv = send + 600; // flat 0.6ms OWD
            bytes += 120_000;
            cc.on_feedback(NetworkFeedback {
                now_us: now,
                echoed_send_us: send,
                recv_now_us: recv,
                acked_bytes_total: bytes,
                lost_packets: 2,
                received_packets: 80,
            });
        }
        assert_eq!(cc.last_loss_class(), LossClass::RandomWireless);
        assert!(cc.random_loss_rate() > 0.015);
        assert!(
            cc.target_bitrate_bps() >= initial,
            "random Wi-Fi loss must not slash bitrate: before={initial} after={}",
            cc.target_bitrate_bps()
        );
    }

    #[test]
    fn congestion_with_rising_owd_backs_off_and_recovers() {
        let mut cc = DesktopCongestionController::new(CcConfig {
            initial_bitrate_bps: 20_000_000,
            min_bitrate_bps: 300_000,
            max_bitrate_bps: 40_000_000,
            max_queue_ms: 60.0,
        });
        cc.on_handshake_rtt(10_000, 1_000_000);

        // Baseline clean feedback.
        cc.on_feedback(NetworkFeedback {
            now_us: 1_050_000,
            echoed_send_us: 1_040_000,
            recv_now_us: 1_045_000,
            acked_bytes_total: 100_000,
            lost_packets: 0,
            received_packets: 100,
        });

        // Simulate router queue building to +45 ms excess OWD with delivered rate ~2 Mbps.
        let mut bytes = 100_000u64;
        for step in 1..=12u64 {
            let now = 1_050_000 + step * 60_000;
            let send = now - (10_000 + step * 4_000);
            let recv = send + 5_000 + step * 4_000; // OWD rising +4ms per step -> +48ms
            bytes += 15_000; // ~2 Mbps
            cc.on_feedback(NetworkFeedback {
                now_us: now,
                echoed_send_us: send,
                recv_now_us: recv,
                acked_bytes_total: bytes,
                lost_packets: 4,
                received_packets: 40,
            });
        }
        let backed_off = cc.target_bitrate_bps();
        assert_eq!(cc.last_loss_class(), LossClass::Congestion);
        assert!(
            backed_off < 6_000_000,
            "expected rapid congestion backoff below 6 Mbps, got {backed_off}"
        );

        // Now queue drains back to baseline OWD and throughput returns: bitrate must recover!
        for step in 1..=20u64 {
            let now = 2_000_000 + step * 260_000;
            let send = now - 10_000;
            let recv = send + 5_000; // back to baseline OWD
            bytes += 400_000;
            cc.on_feedback(NetworkFeedback {
                now_us: now,
                echoed_send_us: send,
                recv_now_us: recv,
                acked_bytes_total: bytes,
                lost_packets: 0,
                received_packets: 300,
            });
        }
        assert!(
            cc.target_bitrate_bps() > backed_off * 2,
            "expected bitrate recovery: backed_off={backed_off} recovered={}",
            cc.target_bitrate_bps()
        );
    }

    #[test]
    fn desktop_burst_credit_drains_page_flip_fast_without_starvation() {
        let mut cc = DesktopCongestionController::new(CcConfig::default());
        cc.on_handshake_rtt(1_000, 100_000);
        // Simulate sending a 200 KB burst (167 packets x 1200 B).
        let mut t = 100_000u64;
        for _ in 0..167 {
            cc.on_packet_sent(1200, t, false);
            t = cc.next_pace_us();
        }
        let elapsed_ms = (t - 100_000) as f64 / 1000.0;
        // At 24 Mbps x 3x burst credit = 72 Mbps -> 200 KB takes ~22 ms (well under 60 ms).
        assert!(
            elapsed_ms < 35.0,
            "expected burst credit to drain 200 KB in <35ms, took {elapsed_ms:.1}ms"
        );
    }

    #[test]
    fn private_subnet_wifi_lan_classifies_as_lan_while_public_12ms_stays_wan() {
        let mut wifi_lan = DesktopCongestionController::new(CcConfig::default());
        wifi_lan.set_peer_private_lan(true);
        wifi_lan.on_handshake_rtt(12_000, 100_000);
        assert!(wifi_lan.is_lan(), "12 ms RFC1918 Wi-Fi peer must classify as LAN");
        assert!(
            wifi_lan.target_bitrate_bps() >= 16_000_000,
            "Wi-Fi LAN fast-start should start >= 16 Mbps, got {}",
            wifi_lan.target_bitrate_bps()
        );

        let mut wan_peer = DesktopCongestionController::new(CcConfig::default());
        wan_peer.set_peer_private_lan(false);
        wan_peer.on_handshake_rtt(12_000, 100_000);
        assert!(!wan_peer.is_lan(), "12 ms public/CGNAT peer must stay non-LAN");
    }

    #[test]
    fn idle_gap_and_app_limited_stillness_never_poison_bitrate_or_cause_cliff() {
        // Reproduces exact #7 P0-3 & #14 Scenario 06 post-idle bitrate collapse:
        // 25 Mbps WAN scrolls -> 3s stillness -> sudden post-idle scroll with 25ms Wi-Fi jitter.
        let mut cc = DesktopCongestionController::new(CcConfig {
            initial_bitrate_bps: 16_000_000,
            min_bitrate_bps: 350_000,
            max_bitrate_bps: 40_000_000,
            max_queue_ms: 60.0,
        });
        cc.set_peer_private_lan(false);
        cc.on_handshake_rtt(36_000, 1_000_000);

        // Phase A: Active network-limited scroll at ~20 Mbps for 500ms.
        let mut bytes = 0u64;
        for step in 1..=10u64 {
            let now = 1_000_000 + step * 50_000;
            cc.set_queued_bytes(12_000);
            for _ in 0..100 {
                cc.on_packet_sent(1200, now - 10_000, false);
            }
            bytes += 125_000; // 20 Mbps over 50ms
            cc.on_feedback(NetworkFeedback {
                now_us: now,
                echoed_send_us: now - 36_000,
                recv_now_us: now - 18_000,
                acked_bytes_total: bytes,
                lost_packets: 0,
                received_packets: 100,
            });
        }
        let pre_idle_target = cc.target_bitrate_bps();
        assert!(pre_idle_target >= 16_000_000);

        // Phase C: 3.5 seconds of dead-still desktop!
        cc.set_queued_bytes(0);

        // Phase D: First scroll burst after 3.5s stillness arrives with a +28ms jitter blip!
        let wake_now = 5_000_000u64;
        cc.on_packet_sent(1200, wake_now - 40_000, false);
        bytes += 12_000; // tiny initial burst
        cc.on_feedback(NetworkFeedback {
            now_us: wake_now,
            echoed_send_us: wake_now - 64_000, // +28ms jitter spike!
            recv_now_us: wake_now - 18_000,
            acked_bytes_total: bytes,
            lost_packets: 0,
            received_packets: 10,
        });

        // Previously this cliff-dropped to ~350 kbps (16x drop)!
        // Now idle gap resets baseline and backoff is smooth (~0.85x max), never a cliff!
        assert!(
            cc.delivered_bitrate_bps() >= 15_000_000,
            "idle gap must NOT poison delivered_bitrate_bps: got {}",
            cc.delivered_bitrate_bps()
        );
        assert!(
            cc.target_bitrate_bps() >= (pre_idle_target as f64 * 0.80) as u32,
            "post-idle jitter must NOT cliff-drop bitrate: pre={pre_idle_target} post={}",
            cc.target_bitrate_bps()
        );
    }

    #[test]
    fn wifi_lan_floor_holds_through_scan_jitter_and_auto_lifts_on_real_congestion() {
        let mut cc = DesktopCongestionController::new(CcConfig {
            initial_bitrate_bps: 16_000_000,
            min_bitrate_bps: 350_000,
            max_bitrate_bps: 50_000_000,
            max_queue_ms: 60.0,
        });
        cc.set_peer_private_lan(true);
        cc.on_handshake_rtt(7_000, 1_000_000);
        assert!(cc.is_lan());

        // Establish clean 3.5ms baseline OWD first.
        cc.on_feedback(NetworkFeedback {
            now_us: 1_050_000,
            echoed_send_us: 1_050_000 - 7_000,
            recv_now_us: 1_050_000 - 3_500,
            acked_bytes_total: 100_000,
            lost_packets: 0,
            received_packets: 80,
        });

        // Single Wi-Fi scan jitter spike (+55ms, 0% loss) must NOT collapse LAN bitrate or flip is_lan!
        cc.on_feedback(NetworkFeedback {
            now_us: 1_100_000,
            echoed_send_us: 1_100_000 - 62_000,
            recv_now_us: 1_100_000 - 3_500,
            acked_bytes_total: 200_000,
            lost_packets: 0,
            received_packets: 150,
        });
        assert!(cc.is_lan(), "transient Wi-Fi scan spike must not clear is_lan");
        assert!(
            cc.target_bitrate_bps() >= 14_000_000,
            "LAN floor must protect against transient Wi-Fi scan spike: got {}",
            cc.target_bitrate_bps()
        );

        // Real sustained congestion (+60ms OWD + 9% congestion loss over 14 RTTs) MUST auto-lift floor!
        let mut bytes = 200_000u64;
        for step in 1..=14u64 {
            let now = 1_100_000 + step * 80_000;
            bytes += 30_000;
            cc.on_feedback(NetworkFeedback {
                now_us: now,
                echoed_send_us: now - 70_000,
                recv_now_us: now - 3_500,
                acked_bytes_total: bytes,
                lost_packets: 6,
                received_packets: 60,
            });
        }
        assert!(
            cc.target_bitrate_bps() < 12_000_000,
            "LAN floor must auto-lift under real sustained congestion: got {}",
            cc.target_bitrate_bps()
        );
    }

    #[test]
    fn peek_admit_frame_does_not_mutate_consecutive_skips() {
        let mut cc = DesktopCongestionController::new(CcConfig::default());
        cc.on_handshake_rtt(10_000, 100_000);
        cc.set_queued_bytes(5_000_000); // Massive queue -> must never force-admit deltas!
        // Calling peek 20 times (like 15ms PKT_FEEDBACK) must keep rejecting deltas.
        for _ in 0..20 {
            assert!(!cc.peek_admit_frame(50, false, 5_000_000));
        }
        // Real admit calls MUST NOT force-admit delta frames while queue_ms > max_queue_ms (#74 P0-2).
        for _ in 0..10 {
            assert!(!cc.admit_frame(50, false));
        }
        // Recovery frames are still admitted, and delta admission resumes immediately once queue drains.
        assert!(cc.admit_frame(50, true));
        cc.set_queued_bytes(0);
        assert!(cc.admit_frame(50, false));
    }

    #[test]
    fn lan_to_wan_path_failover_resets_owd_and_avoids_false_overusing() {
        let mut cc = DesktopCongestionController::new(CcConfig {
            initial_bitrate_bps: 16_000_000,
            min_bitrate_bps: 350_000,
            max_bitrate_bps: 40_000_000,
            max_queue_ms: 60.0,
        });
        cc.set_peer_private_lan(true);
        cc.on_handshake_rtt(3_000, 1_000_000);
        assert!(cc.is_lan());

        // Establish 1.5ms LAN OWD baseline.
        let mut bytes = 0u64;
        for step in 1..=5u64 {
            let now = 1_000_000 + step * 40_000;
            bytes += 80_000;
            cc.on_feedback(NetworkFeedback {
                now_us: now,
                echoed_send_us: now - 3_000,
                recv_now_us: now - 1_500,
                acked_bytes_total: bytes,
                lost_packets: 0,
                received_packets: 80,
            });
        }
        let pre_failover_bps = cc.target_bitrate_bps();

        // Active path fails over from dead 3ms LAN -> clean 40ms Tailscale/WAN path!
        cc.on_path_switched(false, Some(40_000));
        assert!(!cc.is_lan(), "40ms Tailscale/WAN path must clear is_lan");
        assert_eq!(cc.rtt_us(), 40_000);
        assert_eq!(cc.min_rtt_us(), 40_000);

        // Clean steady 40ms WAN traffic (20ms OWD) must NOT falsely trigger Overusing!
        for step in 1..=10u64 {
            let now = 2_000_000 + step * 50_000;
            bytes += 100_000; // 16 Mbps
            cc.on_feedback(NetworkFeedback {
                now_us: now,
                echoed_send_us: now - 40_000,
                recv_now_us: now - 20_000,
                acked_bytes_total: bytes,
                lost_packets: 0,
                received_packets: 100,
            });
        }
        assert_eq!(
            cc.state(),
            CongestionState::Normal,
            "clean failover WAN path must not falsely enter Overusing (owd_excess_us={})",
            cc.owd_excess_us()
        );
        assert!(
            cc.target_bitrate_bps() >= pre_failover_bps,
            "clean 40ms failover path must keep bitrate high: pre={pre_failover_bps} post={}",
            cc.target_bitrate_bps()
        );
    }

    #[test]
    fn wan_startup_caps_initial_bitrate_and_key_budget_while_ramping_to_20m_under_1s() {
        // Verifies #95 item 2:
        // 1. Non-LAN WAN starts capped <= 6 Mbps and keyframe_budget_bytes <= 100 KB even when
        //    config specifies initial_bitrate_bps = 20-30 Mbps (prevents 500 KB Frame #1 bomb on 5.5M WAN).
        let mut wan = DesktopCongestionController::new(CcConfig {
            initial_bitrate_bps: 25_000_000,
            min_bitrate_bps: 350_000,
            max_bitrate_bps: 35_000_000,
            max_queue_ms: 60.0,
        });
        wan.set_peer_private_lan(false);
        wan.on_handshake_rtt(38_000, 1_000_000);
        assert!(!wan.is_lan());
        assert!(
            wan.target_bitrate_bps() <= 6_000_000,
            "WAN initial bitrate must cap <= 6 Mbps, got {}",
            wan.target_bitrate_bps()
        );
        assert!(
            wan.keyframe_budget_bytes() <= 100 * 1024,
            "WAN Startup keyframe budget must stay <= 100 KB, got {}",
            wan.keyframe_budget_bytes()
        );

        // 2. On a healthy 25 Mbps WAN (38ms RTT, clean OWD), Startup ramps from 6 Mbps -> >=20 Mbps in <1.0s!
        let mut bytes = 0u64;
        for step in 1..=18u64 {
            let now = 1_000_000 + step * 50_000; // up to +900 ms (< 1.0 s)
            let send_bytes = ((wan.target_bitrate_bps() as u64) * 50 / 8_000).max(30_000);
            wan.set_queued_bytes(8_000);
            wan.on_packet_sent(send_bytes as usize, now - 10_000, false);
            bytes += send_bytes;
            wan.on_feedback(NetworkFeedback {
                now_us: now,
                echoed_send_us: now - 38_000,
                recv_now_us: now - 19_000,
                acked_bytes_total: bytes,
                lost_packets: 0,
                received_packets: 60,
            });
        }
        assert!(
            wan.target_bitrate_bps() >= 20_000_000,
            "healthy 25M WAN must ramp 6M -> >=20M in <1.0s, got {}",
            wan.target_bitrate_bps()
        );

        // 3. Still desktop on WAN (app-limited 200 kbps) must NOT blindly inflate Startup to 20M!
        let mut still_wan = DesktopCongestionController::new(CcConfig {
            initial_bitrate_bps: 20_000_000,
            min_bitrate_bps: 350_000,
            max_bitrate_bps: 35_000_000,
            max_queue_ms: 60.0,
        });
        still_wan.set_peer_private_lan(false);
        still_wan.on_handshake_rtt(38_000, 1_000_000);
        let mut sbytes = 0u64;
        for step in 1..=18u64 {
            let now = 1_000_000 + step * 50_000;
            sbytes += 1_500; // ~240 kbps still desktop
            still_wan.on_packet_sent(1_500, now - 10_000, false);
            still_wan.on_feedback(NetworkFeedback {
                now_us: now,
                echoed_send_us: now - 38_000,
                recv_now_us: now - 19_000,
                acked_bytes_total: sbytes,
                lost_packets: 0,
                received_packets: 4,
            });
        }
        assert!(
            still_wan.target_bitrate_bps() <= 9_000_000,
            "still desktop on WAN must not blindly ramp Startup to 20M, got {}",
            still_wan.target_bitrate_bps()
        );

        // 4. LAN fast-start (20-30 Mbps) stays completely untouched!
        let mut lan = DesktopCongestionController::new(CcConfig {
            initial_bitrate_bps: 25_000_000,
            min_bitrate_bps: 350_000,
            max_bitrate_bps: 50_000_000,
            max_queue_ms: 60.0,
        });
        lan.set_peer_private_lan(true);
        lan.on_handshake_rtt(6_000, 1_000_000);
        assert!(lan.is_lan());
        assert!(
            lan.target_bitrate_bps() >= 25_000_000,
            "LAN fast-start must stay untouched at >=25 Mbps, got {}",
            lan.target_bitrate_bps()
        );
        assert!(
            lan.keyframe_budget_bytes() >= 400 * 1024,
            "LAN keyframe budget must remain high, got {}",
            lan.keyframe_budget_bytes()
        );
    }

    #[test]
    fn wan_startup_tolerates_single_owd_spike_and_relay_cap_clamps_and_lifts() {
        let mut cc = DesktopCongestionController::new(CcConfig {
            min_bitrate_bps: 300_000,
            max_bitrate_bps: 40_000_000,
            initial_bitrate_bps: 16_000_000,
            max_queue_ms: 60.0,
        });
        cc.set_peer_private_lan(false);
        cc.on_handshake_rtt(24_000, 100_000);
        assert_eq!(cc.target_bitrate_bps(), 6_000_000);

        let mut now = 100_000u64;
        let mut acked = 0u64;
        // 1. Establish clean OWD baseline during initial WAN Startup (~7 Mbps initial stream).
        for _ in 0..3 {
            now += 50_000;
            acked += 43_750; // ~7 Mbps
            cc.on_feedback(NetworkFeedback {
                now_us: now,
                echoed_send_us: now - 24_000,
                recv_now_us: now - 12_000,
                acked_bytes_total: acked,
                lost_packets: 0,
                received_packets: 40,
            });
        }
        assert!(cc.wan_startup, "should still be in wan_startup around 7-8M");
        // 2. Single transient Tailscale OWD micro-spike (+35ms, 0% loss) must NOT exit wan_startup!
        now += 50_000;
        acked += 43_750;
        cc.on_feedback(NetworkFeedback {
            now_us: now,
            echoed_send_us: now - 59_000,
            recv_now_us: now - 12_000 + 35_000,
            acked_bytes_total: acked,
            lost_packets: 0,
            received_packets: 40,
        });
        assert!(
            cc.wan_startup,
            "single zero-loss OWD micro-spike must not prematurely exit wan_startup"
        );

        // 3. Subsequent clean feedbacks recover rapidly past 18 Mbps.
        for _ in 0..10 {
            now += 50_000;
            acked += 156_250;
            cc.on_feedback(NetworkFeedback {
                now_us: now,
                echoed_send_us: now - 24_000,
                recv_now_us: now - 12_000,
                acked_bytes_total: acked,
                lost_packets: 0,
                received_packets: 80,
            });
        }
        assert!(
            cc.target_bitrate_bps() >= 18_000_000,
            "25M WAN must still ramp cleanly past 18M after single OWD spike (got {})",
            cc.target_bitrate_bps()
        );

        // 4. Active TURN relay cap clamps target & pacing cleanly, then lifts on roam-up.
        cc.set_relay_bitrate_cap(Some(4_500_000));
        assert!(cc.target_bitrate_bps() <= 4_500_000);
        assert!(cc.pacing_bitrate_bps() <= 4_500_000.0 * 2.5);
        cc.set_relay_bitrate_cap(None);
        // Steady-state clean headroom (`delivered > target * 1.5 && owd < 10ms`) climbs at 1.15x / 180ms!
        for _ in 0..20 {
            now += 100_000;
            acked += 312_500; // 25 Mbps
            cc.on_feedback(NetworkFeedback {
                now_us: now,
                echoed_send_us: now - 24_000,
                recv_now_us: now - 12_000 + 8_500, // 8.5ms (<10ms)
                acked_bytes_total: acked,
                lost_packets: 0,
                received_packets: 120,
            });
        }
        assert!(
            cc.target_bitrate_bps() >= 15_000_000,
            "clean steady-state WAN headroom must reclaim >=15M rapidly after relay lift (got {})",
            cc.target_bitrate_bps()
        );
    }
}
