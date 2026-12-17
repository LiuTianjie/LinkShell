use std::sync::OnceLock;

/// Maximum data shards per FEC stripe (larger frames split cleanly into multiple stripes).
pub const MAX_FEC_DATA_SHARDS: usize = 64;
/// Maximum parity shards per FEC stripe.
pub const MAX_FEC_PARITY_SHARDS: usize = 16;

/// GF(2^8) tables with primitive polynomial x^8 + x^4 + x^3 + x^2 + 1 (0x11D).
/// Uses compact 4-bit split tables (8 KiB total — L1d-resident & SIMD-friendly for NEON `vqtbl1q_u8` / SSSE3 `pshufb`).
struct GfTables {
    exp: [u8; 512],
    log: [u8; 256],
    split_lo: [[u8; 16]; 256],
    split_hi: [[u8; 16]; 256],
}

fn gf() -> &'static GfTables {
    static TABLES: OnceLock<GfTables> = OnceLock::new();
    TABLES.get_or_init(|| {
        let mut exp = [0u8; 512];
        let mut log = [0u8; 256];
        let mut x: u16 = 1;
        for i in 0..255usize {
            exp[i] = x as u8;
            exp[i + 255] = x as u8;
            log[x as usize] = i as u8;
            x <<= 1;
            if x & 0x100 != 0 {
                x ^= 0x11d;
            }
        }
        exp[510] = exp[0];
        exp[511] = exp[1];

        let mut split_lo = [[0u8; 16]; 256];
        let mut split_hi = [[0u8; 16]; 256];
        for a in 1..256usize {
            let log_a = log[a] as usize;
            for nibble in 1..16usize {
                split_lo[a][nibble] = exp[log_a + (log[nibble] as usize)];
                let hi_val = nibble << 4;
                split_hi[a][nibble] = exp[log_a + (log[hi_val] as usize)];
            }
        }
        GfTables {
            exp,
            log,
            split_lo,
            split_hi,
        }
    })
}

#[inline]
fn gf_mul(a: u8, b: u8) -> u8 {
    if a == 0 || b == 0 {
        return 0;
    }
    let t = gf();
    t.split_lo[a as usize][(b & 0x0f) as usize] ^ t.split_hi[a as usize][(b >> 4) as usize]
}

#[inline]
fn gf_inv(a: u8) -> u8 {
    debug_assert!(a != 0);
    let t = gf();
    t.exp[255 - (t.log[a as usize] as usize)]
}

#[inline]
fn xor_slice(dst: &mut [u8], src: &[u8]) {
    let len = dst.len().min(src.len());
    let d_chunks = dst[..len].chunks_exact_mut(8);
    let s_chunks = src[..len].chunks_exact(8);
    let d_rem_start = len - (len % 8);
    for (d, s) in d_chunks.zip(s_chunks) {
        let dv = u64::from_ne_bytes(d.try_into().unwrap());
        let sv = u64::from_ne_bytes(s.try_into().unwrap());
        d.copy_from_slice(&(dv ^ sv).to_ne_bytes());
    }
    for i in d_rem_start..len {
        dst[i] ^= src[i];
    }
}

#[inline]
fn xor_mul_scalar_split(dst: &mut [u8], src: &[u8], lo: &[u8; 16], hi: &[u8; 16]) {
    let len = dst.len().min(src.len());
    let mut i = 0usize;
    while i + 8 <= len {
        let s0 = src[i];
        let s1 = src[i + 1];
        let s2 = src[i + 2];
        let s3 = src[i + 3];
        let s4 = src[i + 4];
        let s5 = src[i + 5];
        let s6 = src[i + 6];
        let s7 = src[i + 7];
        dst[i] ^= lo[(s0 & 0x0f) as usize] ^ hi[(s0 >> 4) as usize];
        dst[i + 1] ^= lo[(s1 & 0x0f) as usize] ^ hi[(s1 >> 4) as usize];
        dst[i + 2] ^= lo[(s2 & 0x0f) as usize] ^ hi[(s2 >> 4) as usize];
        dst[i + 3] ^= lo[(s3 & 0x0f) as usize] ^ hi[(s3 >> 4) as usize];
        dst[i + 4] ^= lo[(s4 & 0x0f) as usize] ^ hi[(s4 >> 4) as usize];
        dst[i + 5] ^= lo[(s5 & 0x0f) as usize] ^ hi[(s5 >> 4) as usize];
        dst[i + 6] ^= lo[(s6 & 0x0f) as usize] ^ hi[(s6 >> 4) as usize];
        dst[i + 7] ^= lo[(s7 & 0x0f) as usize] ^ hi[(s7 >> 4) as usize];
        i += 8;
    }
    while i < len {
        let s = src[i];
        dst[i] ^= lo[(s & 0x0f) as usize] ^ hi[(s >> 4) as usize];
        i += 1;
    }
}

#[cfg(target_arch = "aarch64")]
#[inline]
fn xor_mul_neon(dst: &mut [u8], src: &[u8], lo: &[u8; 16], hi: &[u8; 16]) {
    use std::arch::aarch64::{
        vandq_u8, vdupq_n_u8, veorq_u8, vld1q_u8, vqtbl1q_u8, vshrq_n_u8, vst1q_u8,
    };
    let len = dst.len().min(src.len());
    let mut i = 0usize;
    unsafe {
        let tbl_lo = vld1q_u8(lo.as_ptr());
        let tbl_hi = vld1q_u8(hi.as_ptr());
        let mask_lo = vdupq_n_u8(0x0f);
        while i + 16 <= len {
            let s = vld1q_u8(src.as_ptr().add(i));
            let d = vld1q_u8(dst.as_ptr().add(i));
            let slo = vandq_u8(s, mask_lo);
            let shi = vshrq_n_u8::<4>(s);
            let plo = vqtbl1q_u8(tbl_lo, slo);
            let phi = vqtbl1q_u8(tbl_hi, shi);
            let res = veorq_u8(d, veorq_u8(plo, phi));
            vst1q_u8(dst.as_mut_ptr().add(i), res);
            i += 16;
        }
    }
    if i < len {
        xor_mul_scalar_split(&mut dst[i..len], &src[i..len], lo, hi);
    }
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "ssse3")]
unsafe fn xor_mul_ssse3(dst: &mut [u8], src: &[u8], lo: &[u8; 16], hi: &[u8; 16]) {
    use std::arch::x86_64::{
        __m128i, _mm_and_si128, _mm_loadu_si128, _mm_set1_epi8, _mm_shuffle_epi8, _mm_srli_epi16,
        _mm_storeu_si128, _mm_xor_si128,
    };
    let len = dst.len().min(src.len());
    let mut i = 0usize;
    let tbl_lo = _mm_loadu_si128(lo.as_ptr().cast::<__m128i>());
    let tbl_hi = _mm_loadu_si128(hi.as_ptr().cast::<__m128i>());
    let mask_lo = _mm_set1_epi8(0x0f);
    while i + 16 <= len {
        let s = _mm_loadu_si128(src.as_ptr().add(i).cast::<__m128i>());
        let d = _mm_loadu_si128(dst.as_ptr().add(i).cast::<__m128i>());
        let slo = _mm_and_si128(s, mask_lo);
        let shi = _mm_and_si128(_mm_srli_epi16::<4>(s), mask_lo);
        let plo = _mm_shuffle_epi8(tbl_lo, slo);
        let phi = _mm_shuffle_epi8(tbl_hi, shi);
        let res = _mm_xor_si128(d, _mm_xor_si128(plo, phi));
        _mm_storeu_si128(dst.as_mut_ptr().add(i).cast::<__m128i>(), res);
        i += 16;
    }
    if i < len {
        xor_mul_scalar_split(&mut dst[i..len], &src[i..len], lo, hi);
    }
}

#[inline]
fn xor_mul_slice(dst: &mut [u8], src: &[u8], coeff: u8) {
    if coeff == 0 {
        return;
    }
    if coeff == 1 {
        xor_slice(dst, src);
        return;
    }
    let t = gf();
    let lo = &t.split_lo[coeff as usize];
    let hi = &t.split_hi[coeff as usize];
    #[cfg(target_arch = "aarch64")]
    {
        xor_mul_neon(dst, src, lo, hi);
    }
    #[cfg(target_arch = "x86_64")]
    {
        if std::is_x86_feature_detected!("ssse3") {
            unsafe { xor_mul_ssse3(dst, src, lo, hi) };
            return;
        }
        xor_mul_scalar_split(dst, src, lo, hi);
    }
    #[cfg(not(any(target_arch = "aarch64", target_arch = "x86_64")))]
    {
        xor_mul_scalar_split(dst, src, lo, hi);
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FecError {
    InvalidParameters,
    InsufficientShards,
    ShardLengthMismatch,
    SingularMatrix,
}

/// Computes the Cauchy coding coefficient for parity row `p` (0..m) and data col `d` (0..k).
/// When `m == 1`, returns 1 (pure XOR parity); when `m >= 2`, uses Cauchy 1 / ((k + p) ^ d).
#[inline]
fn cauchy_coeff(k: usize, m: usize, p: usize, d: usize) -> u8 {
    if m == 1 {
        1
    } else {
        let denom = ((k + p) as u8) ^ (d as u8);
        gf_inv(denom)
    }
}

/// Systematic Cauchy Reed-Solomon encoder over GF(2^8) with fast XOR path for m == 1.
/// Produces `parity_shards` buffers of length `shard_len`.
pub fn rs_encode_parity(
    data_shards: &[&[u8]],
    parity_count: usize,
) -> Result<Vec<Vec<u8>>, FecError> {
    let k = data_shards.len();
    if k == 0 || k > MAX_FEC_DATA_SHARDS || parity_count > MAX_FEC_PARITY_SHARDS {
        return Err(FecError::InvalidParameters);
    }
    if parity_count == 0 {
        return Ok(Vec::new());
    }
    let shard_len = data_shards[0].len();
    if shard_len == 0 || data_shards.iter().any(|s| s.len() != shard_len) {
        return Err(FecError::ShardLengthMismatch);
    }

    let mut parity = vec![vec![0u8; shard_len]; parity_count];
    if parity_count == 1 {
        // Ultra-fast single-parity XOR path (64-bit word chunked).
        let dst = &mut parity[0];
        for src in data_shards {
            xor_slice(dst, src);
        }
        return Ok(parity);
    }

    for (p, dst) in parity.iter_mut().enumerate() {
        for (d, src) in data_shards.iter().enumerate() {
            let c = cauchy_coeff(k, parity_count, p, d);
            xor_mul_slice(dst, src, c);
        }
    }
    Ok(parity)
}

/// Reconstructs all `k` missing data shards in-place from any `k` received shards out of `k + m`.
/// `shards` has length `k + m` where `shards[0..k]` are data shards and `shards[k..k+m]` are parity.
/// Returns the number of recovered data shards.
pub fn rs_reconstruct_data(
    shards: &mut [Option<Vec<u8>>],
    k: usize,
    m: usize,
) -> Result<usize, FecError> {
    if k == 0 || k > MAX_FEC_DATA_SHARDS || m > MAX_FEC_PARITY_SHARDS || shards.len() != k + m {
        return Err(FecError::InvalidParameters);
    }

    let missing_data: Vec<usize> = (0..k).filter(|&i| shards[i].is_none()).collect();
    if missing_data.is_empty() {
        return Ok(0);
    }
    if m == 0 || missing_data.len() > m {
        return Err(FecError::InsufficientShards);
    }

    // Collect first `k` available shard indices and verify uniform length.
    let mut present: Vec<usize> = Vec::with_capacity(k);
    let mut shard_len = None;
    for (idx, slot) in shards.iter().enumerate() {
        if let Some(buf) = slot {
            match shard_len {
                None => shard_len = Some(buf.len()),
                Some(len) if len != buf.len() => return Err(FecError::ShardLengthMismatch),
                _ => {}
            }
            if present.len() < k {
                present.push(idx);
            }
        }
    }
    if present.len() < k {
        return Err(FecError::InsufficientShards);
    }
    let shard_len = shard_len.ok_or(FecError::InsufficientShards)?;
    if shard_len == 0 {
        return Err(FecError::ShardLengthMismatch);
    }

    // Fast path: single missing data shard with XOR parity (m == 1).
    if m == 1 && missing_data.len() == 1 {
        let miss = missing_data[0];
        let mut recovered = vec![0u8; shard_len];
        for (idx, slot) in shards.iter().enumerate() {
            if idx == miss {
                continue;
            }
            if let Some(src) = slot {
                xor_slice(&mut recovered, src);
            }
        }
        shards[miss] = Some(recovered);
        return Ok(1);
    }

    // Build the k x k submatrix `A` corresponding to `present` rows of [I_k ; C]
    // and invert it using Gauss-Jordan elimination over GF(2^8).
    let mut mat = vec![0u8; k * k];
    let mut inv = vec![0u8; k * k];
    for (row_idx, &shard_idx) in present.iter().enumerate() {
        inv[row_idx * k + row_idx] = 1;
        if shard_idx < k {
            mat[row_idx * k + shard_idx] = 1;
        } else {
            let p = shard_idx - k;
            for col in 0..k {
                mat[row_idx * k + col] = cauchy_coeff(k, m, p, col);
            }
        }
    }

    for col in 0..k {
        let mut pivot = col;
        while pivot < k && mat[pivot * k + col] == 0 {
            pivot += 1;
        }
        if pivot == k {
            return Err(FecError::SingularMatrix);
        }
        if pivot != col {
            for c in 0..k {
                mat.swap(col * k + c, pivot * k + c);
                inv.swap(col * k + c, pivot * k + c);
            }
        }
        let scale = gf_inv(mat[col * k + col]);
        if scale != 1 {
            for c in 0..k {
                mat[col * k + c] = gf_mul(mat[col * k + c], scale);
                inv[col * k + c] = gf_mul(inv[col * k + c], scale);
            }
        }
        for row in 0..k {
            if row == col {
                continue;
            }
            let factor = mat[row * k + col];
            if factor != 0 {
                for c in 0..k {
                    let m_val = mat[col * k + c];
                    let i_val = inv[col * k + c];
                    mat[row * k + c] ^= gf_mul(factor, m_val);
                    inv[row * k + c] ^= gf_mul(factor, i_val);
                }
            }
        }
    }

    // Reconstruct ONLY the missing data shards using rows of `inv`.
    let mut recovered_buffers: Vec<(usize, Vec<u8>)> = Vec::with_capacity(missing_data.len());
    for &miss_row in &missing_data {
        let mut out = vec![0u8; shard_len];
        for (j, &src_idx) in present.iter().enumerate() {
            let coeff = inv[miss_row * k + j];
            if coeff != 0 {
                let src = shards[src_idx].as_ref().unwrap();
                xor_mul_slice(&mut out, src, coeff);
            }
        }
        recovered_buffers.push((miss_row, out));
    }

    let count = recovered_buffers.len();
    for (idx, buf) in recovered_buffers {
        shards[idx] = Some(buf);
    }
    Ok(count)
}

/// Adaptive frame-level FEC policy driven by the loss classifier's random wireless loss rate.
#[derive(Debug, Clone)]
pub struct AdaptiveFecPolicy {
    pub enabled: bool,
    pub max_overhead_ratio: f32,
}

impl Default for AdaptiveFecPolicy {
    fn default() -> Self {
        Self {
            enabled: true,
            max_overhead_ratio: 0.25,
        }
    }
}

impl AdaptiveFecPolicy {
    /// Returns the number of parity shards `m` (0..=MAX_FEC_PARITY_SHARDS) for a stripe of `k` data shards,
    /// strictly enforcing `<= 25%` overhead (never 100% self-DDoS on small P-frames!).
    pub fn parity_shards_for(
        &self,
        k: usize,
        random_loss_rate: f32,
        is_recovery_frame: bool,
        is_lan: bool,
    ) -> usize {
        self.parity_shards_for_network(k, random_loss_rate, 0.0, is_recovery_frame, is_lan)
    }

    /// Congestion-aware adaptive FEC: scales smoothly up to `<= 25%` on random wireless loss,
    /// and throttles back under true congestion loss so constrained links (e.g. 5.5 Mbps WAN)
    /// spend bandwidth on video pixels rather than FEC self-DDoS.
    pub fn parity_shards_for_network(
        &self,
        k: usize,
        random_loss_rate: f32,
        congestion_loss_rate: f32,
        is_recovery_frame: bool,
        is_lan: bool,
    ) -> usize {
        if !self.enabled || k == 0 {
            return 0;
        }
        let max_ratio = self.max_overhead_ratio.clamp(0.0, 0.25);
        // Hard ceiling: NEVER exceed 25% parity overhead (e.g. k < 4 => 0 parity; NACK repairs tiny frames in 1 RTT).
        let hard_cap = ((k as f32) * max_ratio).floor() as usize;
        if hard_cap == 0 {
            return 0;
        }

        // Under true router congestion, stop adding FEC to delta frames (NACK only!) and keep
        // recovery-frame FEC <= 10% so a constrained WAN uplink never spirals into self-DDoS.
        if congestion_loss_rate >= 0.02 {
            if !is_recovery_frame {
                return 0;
            }
            let cong_cap = ((k as f32) * 0.10).floor() as usize;
            return cong_cap.min(hard_cap).min(MAX_FEC_PARITY_SHARDS);
        }

        let loss = random_loss_rate.clamp(0.0, 0.5);
        // On a zero-loss LAN, keep P-frame overhead at exact 0% and add a single XOR guard
        // on recovery (IDR / LTR-refresh) frames when k >= 4 to immunize recovery against glitches.
        if loss < 0.002 {
            if is_recovery_frame && (!is_lan || k >= 4) {
                return 1usize.min(hard_cap);
            }
            return 0;
        }

        // Scale parity proportionally to random wireless loss (with burst headroom 2.5x),
        // giving recovery frames (IDR / LTR-refresh) 1.4x stronger protection, strictly <= 25%.
        let boost = if is_recovery_frame { 1.4 } else { 1.0 };
        let desired_ratio = (loss * 2.5 * boost).min(max_ratio);
        let raw = ((k as f32) * desired_ratio).ceil() as usize;
        let min_parity = if is_recovery_frame || loss >= 0.008 { 1 } else { 0 };
        raw.max(min_parity)
            .min(hard_cap)
            .min(MAX_FEC_PARITY_SHARDS)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn xor_single_parity_recovers_any_missing_shard() {
        let k = 8;
        let len = 1100;
        let data: Vec<Vec<u8>> = (0..k)
            .map(|i| (0..len).map(|j| ((i * 37 + j * 13 + 7) & 0xff) as u8).collect())
            .collect();
        let refs: Vec<&[u8]> = data.iter().map(|v| v.as_slice()).collect();
        let parity = rs_encode_parity(&refs, 1).unwrap();
        assert_eq!(parity.len(), 1);

        for drop_idx in 0..k {
            let mut slots: Vec<Option<Vec<u8>>> = data.iter().cloned().map(Some).collect();
            slots.push(Some(parity[0].clone()));
            slots[drop_idx] = None;
            let recovered = rs_reconstruct_data(&mut slots, k, 1).unwrap();
            assert_eq!(recovered, 1);
            assert_eq!(slots[drop_idx].as_ref().unwrap(), &data[drop_idx]);
        }
    }

    #[test]
    fn cauchy_rs_recovers_arbitrary_multi_shard_erasures() {
        let k = 16;
        let m = 6;
        let len = 513; // Intentionally unaligned size
        let data: Vec<Vec<u8>> = (0..k)
            .map(|i| (0..len).map(|j| ((i * 97 + j * 29 + 3) & 0xff) as u8).collect())
            .collect();
        let refs: Vec<&[u8]> = data.iter().map(|v| v.as_slice()).collect();
        let parity = rs_encode_parity(&refs, m).unwrap();
        assert_eq!(parity.len(), m);

        // Drop 6 shards across data + parity (worst-case exact m erasures).
        let patterns: &[&[usize]] = &[
            &[0, 1, 2, 3, 4, 5],
            &[0, 3, 7, 11, 14, 15],
            &[2, 5, 8, 12, 16, 20], // 4 data + 2 parity lost
            &[10, 11, 12, 13, 14, 15],
        ];
        for pattern in patterns {
            let mut slots: Vec<Option<Vec<u8>>> = data
                .iter()
                .cloned()
                .chain(parity.iter().cloned())
                .map(Some)
                .collect();
            for &drop_idx in *pattern {
                slots[drop_idx] = None;
            }
            let expected_missing_data = pattern.iter().filter(|&&i| i < k).count();
            let recovered = rs_reconstruct_data(&mut slots, k, m).unwrap();
            assert_eq!(recovered, expected_missing_data);
            for i in 0..k {
                assert_eq!(slots[i].as_ref().unwrap(), &data[i], "mismatch shard {i}");
            }
        }

        // Dropping m+1 data shards must fail cleanly with InsufficientShards.
        let mut too_few: Vec<Option<Vec<u8>>> = data
            .iter()
            .cloned()
            .chain(parity.iter().cloned())
            .map(Some)
            .collect();
        for i in 0..(m + 1) {
            too_few[i] = None;
        }
        assert_eq!(
            rs_reconstruct_data(&mut too_few, k, m),
            Err(FecError::InsufficientShards)
        );
    }

    #[test]
    fn cauchy_rs_handles_max_stripe_64_16() {
        let k = MAX_FEC_DATA_SHARDS;
        let m = MAX_FEC_PARITY_SHARDS;
        let len = 64;
        let data: Vec<Vec<u8>> = (0..k)
            .map(|i| (0..len).map(|j| ((i * 19 + j * 7) & 0xff) as u8).collect())
            .collect();
        let refs: Vec<&[u8]> = data.iter().map(|v| v.as_slice()).collect();
        let parity = rs_encode_parity(&refs, m).unwrap();
        let mut slots: Vec<Option<Vec<u8>>> = data
            .iter()
            .cloned()
            .chain(parity.iter().cloned())
            .map(Some)
            .collect();
        // Drop every 4th data shard (16 erasures = exact capacity).
        for i in (0..k).step_by(4) {
            slots[i] = None;
        }
        assert_eq!(rs_reconstruct_data(&mut slots, k, m).unwrap(), 16);
        for i in 0..k {
            assert_eq!(slots[i].as_ref().unwrap(), &data[i]);
        }
    }

    #[test]
    fn adaptive_fec_zero_overhead_on_clean_lan_and_scales_on_wifi_loss() {
        let policy = AdaptiveFecPolicy::default();
        assert_eq!(policy.parity_shards_for(12, 0.0, false, true), 0);
        assert_eq!(policy.parity_shards_for(12, 0.0, true, true), 1);
        assert!(policy.parity_shards_for(20, 0.02, false, false) >= 1);
        assert!(
            policy.parity_shards_for(20, 0.05, true, false)
                >= policy.parity_shards_for(20, 0.05, false, false)
        );
        // Overhead MUST NEVER exceed 25% (no 100% self-DDoS on 1-shard P-frames!).
        for k in 1..=64usize {
            let m = policy.parity_shards_for(k, 0.25, true, false);
            assert!(
                m * 4 <= k,
                "FEC overhead exceeded 25% cap: k={k}, m={m}"
            );
        }
        // Under real congestion loss, delta-frame FEC drops to 0% to prevent self-DDoS.
        assert_eq!(policy.parity_shards_for_network(20, 0.05, 0.05, false, false), 0);
        assert!(policy.parity_shards_for_network(20, 0.05, 0.05, true, false) <= 2);
    }

    #[test]
    fn split_table_simd_matches_reference_gf256_for_all_coefficients() {
        let mut src = Vec::with_capacity(259);
        for i in 0..259usize {
            src.push((i & 0xff) as u8);
        }
        for coeff in 0..=255u8 {
            let mut got = vec![0x5au8; src.len()];
            xor_mul_slice(&mut got, &src, coeff);
            for (i, &b) in src.iter().enumerate() {
                let expected = 0x5au8 ^ gf_mul(coeff, b);
                assert_eq!(got[i], expected, "coeff={coeff} idx={i}");
            }
        }
    }
}
