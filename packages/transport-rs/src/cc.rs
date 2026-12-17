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

    fn update_is_lan(&mut self) {
        if !self.min_rtt_us.is_finite() {
            return;
        }
        // RFC1918/loopback Wi-Fi 6 LANs routinely sit at 6-15 ms RTT; public/CGNAT paths
        // still require sub-8 ms RTT to classify as LAN.
        let (min_cap, srtt_cap) = if self.peer_is_private_lan {
            (20_000.0, 40_000.0)
        } else {
            (8_000.0, 25_000.0)
        };
        self.is_lan =
            self.min_rtt_us < min_cap && (self.srtt_us <= 0.0 || self.srtt_us < srtt_cap);
    }

    fn maybe_trigger_lan_fast_start(&mut self) {
        // LAN fast-start: jump straight to high desktop clarity bitrate instead of 5s ramp.
        // Keep Wi-Fi LANs (>=4 ms) at 16 Mbps initially so first IDR doesn't spike AP queues.
        if self.is_lan && !self.lan_fast_started {
            self.lan_fast_started = true;
            let desired = if self.min_rtt_us < 4_000.0 {
                24_000_000.0_f64
            } else {
                16_000_000.0_f64
            };
            let lan_start = desired.min(self.cfg.max_bitrate_bps as f64);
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
        self.maybe_trigger_lan_fast_start();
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

        let dt_s = if self.last_feedback_us > 0 && fb.now_us > self.last_feedback_us {
            ((fb.now_us - self.last_feedback_us) as f64 / 1_000_000.0).clamp(0.005, 1.0)
        } else {
            0.02
        };
        let instant_grad = (excess_ms - self.prev_owd_excess_ms) / dt_s;
        self.owd_gradient_ms_per_s = self.owd_gradient_ms_per_s * 0.70 + instant_grad * 0.30;
        self.prev_owd_excess_ms = excess_ms;
        self.owd_excess_ms = self.owd_excess_ms * 0.4 + excess_ms * 0.6;
        self.last_feedback_us = fb.now_us;

        // 2. Delivered throughput measurement (only when meaningful traffic flowed).
        if self.last_acked_recv_us > 0
            && fb.recv_now_us > self.last_acked_recv_us
            && fb.acked_bytes_total >= self.last_acked_bytes
        {
            let delta_us = fb.recv_now_us - self.last_acked_recv_us;
            let delta_bytes = fb.acked_bytes_total - self.last_acked_bytes;
            if delta_us >= 50_000 && delta_bytes >= 1_200 {
                let bps = (delta_bytes as f64) * 8.0 * 1_000_000.0 / (delta_us as f64);
                // Only pull delivered estimate down if queue is actually building or loss occurred;
                // idle desktop periods naturally have low send rates and must NOT starve bitrate!
                if bps > self.delivered_bitrate_bps
                    || self.owd_excess_ms > 12.0
                    || fb.lost_packets > 0
                {
                    self.delivered_bitrate_bps = self.delivered_bitrate_bps * 0.65 + bps * 0.35;
                }
                self.last_acked_bytes = fb.acked_bytes_total;
                self.last_acked_recv_us = fb.recv_now_us;
            }
        } else {
            self.last_acked_bytes = fb.acked_bytes_total;
            self.last_acked_recv_us = fb.recv_now_us;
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
        } else if !queue_building && self.owd_excess_ms <= 10.0 && self.owd_gradient_ms_per_s <= 8.0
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

        // 4. Bitrate control decisions.
        let min_bps = self.cfg.min_bitrate_bps as f64;
        let max_bps = self.cfg.max_bitrate_bps as f64;
        let rtt_floor_us = self.srtt_us.clamp(25_000.0, 250_000.0) as u64;

        let severe_queue = self.owd_excess_ms > 22.0
            || (self.owd_excess_ms > 14.0 && self.owd_gradient_ms_per_s > 18.0);
        let congestion_event = severe_queue || loss_class == LossClass::Congestion;

        if congestion_event {
            self.state = CongestionState::Overusing;
            if fb.now_us.saturating_sub(self.last_decrease_us) >= rtt_floor_us {
                let reduced = (self.target_bitrate_bps * 0.80)
                    .min((self.delivered_bitrate_bps * 0.92).max(min_bps));
                self.target_bitrate_bps = reduced.clamp(min_bps, max_bps);
                self.pacing_ceiling_bps =
                    Some((self.delivered_bitrate_bps * 1.15).clamp(min_bps, max_bps * 2.5));
                // Trim burst credit on true congestion so we drain the router queue fast.
                self.burst_credit_bytes *= 0.35;
                self.last_decrease_us = fb.now_us;
            }
        } else if self.owd_excess_ms < 7.0 && self.owd_gradient_ms_per_s <= 4.0 {
            self.state = CongestionState::Normal;
            let probe_interval_us = if self.is_lan { 120_000 } else { 250_000 };
            if fb.now_us.saturating_sub(self.last_increase_us) >= probe_interval_us {
                // Note: RandomWireless loss does NOT prevent bitrate maintenance or gentle growth
                // (FEC handles it without turning crisp text blurry).
                let growth = if self.is_lan { 1.12 } else { 1.08 };
                let additive = if self.is_lan { 250_000.0 } else { 80_000.0 };
                self.target_bitrate_bps =
                    (self.target_bitrate_bps * growth + additive).min(max_bps);
                if let Some(ceil) = self.pacing_ceiling_bps {
                    let next_ceil = ceil * 1.15 + 200_000.0;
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
            self.state = CongestionState::Overusing;
        }
    }

    fn max_burst_credit_bytes(&self) -> f64 {
        // Allow up to 80 ms of bitrate (minimum 256 KB on LAN, 128 KB on WAN) as instant burst credit.
        let floor = if self.is_lan { 262_144.0 } else { 131_072.0 };
        (self.target_bitrate_bps * 0.08 / 8.0).max(floor)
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
        let bytes = wire_bytes as f64;
        let pacing_rate = if self.burst_credit_bytes >= bytes && self.state != CongestionState::Overusing
        {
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

    /// Frame admission decision before encoding a raw captured frame.
    /// Keeps pacing queue strictly under `max_queue_ms` while preventing multi-frame lockout spirals.
    pub fn admit_frame(&mut self, dirty_pct: u8, is_recovery: bool) -> bool {
        if is_recovery {
            self.consecutive_skips = 0;
            return true;
        }
        let rate = self.pacing_bitrate_bps().max(300_000.0);
        let queue_ms = (self.queued_bytes as f64) * 8.0 * 1000.0 / rate;
        // Give full-screen changes / dense edits slight extra headroom when burst credit is available.
        let effective_limit = if dirty_pct >= 60 && self.burst_credit_bytes >= 65_536.0 {
            self.cfg.max_queue_ms * 1.25
        } else {
            self.cfg.max_queue_ms
        };
        if queue_ms > effective_limit && self.consecutive_skips < 2 {
            self.consecutive_skips += 1;
            false
        } else {
            self.consecutive_skips = 0;
            true
        }
    }

    pub fn target_bitrate_bps(&self) -> u32 {
        self.target_bitrate_bps.round() as u32
    }

    pub fn delivered_bitrate_bps(&self) -> u32 {
        self.delivered_bitrate_bps.round() as u32
    }

    pub fn pacing_bitrate_bps(&self) -> f64 {
        let nominal = self.target_bitrate_bps * 2.0;
        match self.pacing_ceiling_bps {
            Some(c) => nominal.min(c).max(self.cfg.min_bitrate_bps as f64),
            None => nominal,
        }
    }

    pub fn burst_pacing_bitrate_bps(&self) -> f64 {
        let burst = self.target_bitrate_bps * 3.0;
        let cap = (self.cfg.max_bitrate_bps as f64) * 3.0;
        match self.pacing_ceiling_bps {
            Some(c) => burst.min(c * 1.5).min(cap),
            None => burst.min(cap),
        }
    }

    /// Keyframe byte budget (~140 ms at pacing rate, floored at 16 KB) so recovery frames never choke.
    pub fn keyframe_budget_bytes(&self) -> u32 {
        let bytes = (self.pacing_bitrate_bps() * 0.14 / 8.0) as u32;
        bytes.clamp(16 * 1024, 512 * 1024)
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
}
