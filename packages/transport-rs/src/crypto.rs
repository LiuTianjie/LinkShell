use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use chacha20poly1305::aead::{AeadInPlace, KeyInit};
use chacha20poly1305::{XChaCha20Poly1305, XNonce};
use ed25519_dalek::{Signature, Signer, SigningKey, Verifier, VerifyingKey};
use hkdf::Hkdf;
use rand_core::{OsRng, RngCore};
use sha2::{Digest, Sha256};
use zeroize::{Zeroize, ZeroizeOnDrop};

pub const PACKET_MAGIC: [u8; 4] = *b"LSU2";
pub const PROTOCOL_VERSION: u8 = 1;
pub const PACKET_HEADER_LEN: usize = 20;
pub const AEAD_TAG_LEN: usize = 16;
/// Safe WAN / Tailscale / IPv6 minimum-MTU datagram budget (1280 - 40 IPv6 - 8 UDP = 1232B).
pub const MAX_DATAGRAM_BYTES: usize = 1232;
pub const MAX_PLAINTEXT_BYTES: usize = MAX_DATAGRAM_BYTES - PACKET_HEADER_LEN - AEAD_TAG_LEN;
/// Extended confirmed-RFC1918-LAN datagram budget (well inside 1500B Ethernet/Wi-Fi MTU).
pub const LAN_DATAGRAM_BYTES: usize = 1400;
pub const LAN_PLAINTEXT_BYTES: usize = LAN_DATAGRAM_BYTES - PACKET_HEADER_LEN - AEAD_TAG_LEN;
/// Maximum datagram size accepted by the AEAD receiver (allows dynamic LAN PMTU up to 1452B).
pub const MAX_RX_DATAGRAM_BYTES: usize = 1452;
pub const MAX_RX_PLAINTEXT_BYTES: usize = MAX_RX_DATAGRAM_BYTES - PACKET_HEADER_LEN - AEAD_TAG_LEN;
/// Disjoint sequence namespace for multi-path hole-punch / roaming probes so probing unreachable
/// candidates NEVER advances the active-path CC packet sequence or creates phantom loss holes.
pub const PROBE_SEQ_BASE: u64 = 1u64 << 62;

const TRANSCRIPT_DOMAIN: &[u8] = b"linkshell/v2/media-udp";
const HKDF_INFO: &[u8] = b"linkshell/v2/media-keys";
const OFFER_DOMAIN: &[u8] = b"linkshell/v2/media-offer";
const HELLO_DOMAIN: &[u8] = b"linkshell/v2/media-hello";
const ANSWER_DOMAIN: &[u8] = b"linkshell/v2/media-answer";

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CryptoError {
    MalformedPacket,
    BadSignature,
    WeakSharedSecret,
    Replay,
    AuthFailed,
    SequenceExhausted,
    PayloadTooLarge,
}

#[derive(Clone, Zeroize, ZeroizeOnDrop)]
pub struct IdentityKeys {
    pub sign_secret: [u8; 32],
    #[zeroize(skip)]
    pub sign_public: [u8; 32],
    pub box_secret: [u8; 32],
    #[zeroize(skip)]
    pub box_public: [u8; 32],
}

impl std::fmt::Debug for IdentityKeys {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("IdentityKeys")
            .field("id", &self.id())
            .field("sign_public", &b64u_encode(&self.sign_public))
            .field("box_public", &b64u_encode(&self.box_public))
            .finish()
    }
}

impl IdentityKeys {
    pub fn generate() -> Self {
        let mut sign_secret = [0u8; 32];
        let mut box_secret = [0u8; 32];
        OsRng.fill_bytes(&mut sign_secret);
        OsRng.fill_bytes(&mut box_secret);
        Self::from_secrets(sign_secret, box_secret)
    }

    pub fn from_secrets(sign_secret: [u8; 32], box_secret: [u8; 32]) -> Self {
        let signing = SigningKey::from_bytes(&sign_secret);
        let sign_public = signing.verifying_key().to_bytes();
        let x_secret = x25519_dalek::StaticSecret::from(box_secret);
        let box_public = x25519_dalek::PublicKey::from(&x_secret).to_bytes();
        Self {
            sign_secret,
            sign_public,
            box_secret,
            box_public,
        }
    }

    pub fn id(&self) -> String {
        id_of(&self.sign_public)
    }

    pub fn sign(&self, message: &[u8]) -> [u8; 64] {
        let signing = SigningKey::from_bytes(&self.sign_secret);
        signing.sign(message).to_bytes()
    }
}

pub fn id_of(sign_public: &[u8; 32]) -> String {
    let digest = Sha256::digest(sign_public);
    URL_SAFE_NO_PAD.encode(&digest[..16])
}

pub fn b64u_encode(bytes: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(bytes)
}

pub fn b64u_decode_32(input: &str) -> Result<[u8; 32], CryptoError> {
    let stripped = input.trim_end_matches('=');
    let raw = URL_SAFE_NO_PAD
        .decode(stripped)
        .map_err(|_| CryptoError::MalformedPacket)?;
    if raw.len() != 32 {
        return Err(CryptoError::MalformedPacket);
    }
    let mut out = [0u8; 32];
    out.copy_from_slice(&raw);
    Ok(out)
}

pub fn b64u_decode_64(input: &str) -> Result<[u8; 64], CryptoError> {
    let stripped = input.trim_end_matches('=');
    let raw = URL_SAFE_NO_PAD
        .decode(stripped)
        .map_err(|_| CryptoError::MalformedPacket)?;
    if raw.len() != 64 {
        return Err(CryptoError::MalformedPacket);
    }
    let mut out = [0u8; 64];
    out.copy_from_slice(&raw);
    Ok(out)
}

pub fn verify_ed25519(public: &[u8; 32], message: &[u8], sig: &[u8; 64]) -> Result<(), CryptoError> {
    let vk = VerifyingKey::from_bytes(public).map_err(|_| CryptoError::BadSignature)?;
    let signature = Signature::from_bytes(sig);
    vk.verify(message, &signature)
        .map_err(|_| CryptoError::BadSignature)
}

#[derive(Clone, Zeroize, ZeroizeOnDrop)]
pub struct EphemeralX25519 {
    pub secret: [u8; 32],
    #[zeroize(skip)]
    pub public: [u8; 32],
}

impl EphemeralX25519 {
    pub fn generate() -> Self {
        let mut secret = [0u8; 32];
        OsRng.fill_bytes(&mut secret);
        let static_sec = x25519_dalek::StaticSecret::from(secret);
        let public = x25519_dalek::PublicKey::from(&static_sec).to_bytes();
        Self { secret, public }
    }
}

pub fn offer_sign_message(
    session_id: u32,
    sender_box_pub: &[u8; 32],
    sender_eph_pub: &[u8; 32],
    timestamp_ms: u64,
) -> Vec<u8> {
    let mut msg = Vec::with_capacity(OFFER_DOMAIN.len() + 4 + 32 + 32 + 8);
    msg.extend_from_slice(OFFER_DOMAIN);
    msg.extend_from_slice(&session_id.to_be_bytes());
    msg.extend_from_slice(sender_box_pub);
    msg.extend_from_slice(sender_eph_pub);
    msg.extend_from_slice(&timestamp_ms.to_be_bytes());
    msg
}

pub fn answer_sign_message(
    session_id: u32,
    receiver_box_pub: &[u8; 32],
    receiver_eph_pub: &[u8; 32],
    sender_eph_pub: &[u8; 32],
) -> Vec<u8> {
    let mut msg = Vec::with_capacity(ANSWER_DOMAIN.len() + 4 + 32 * 3);
    msg.extend_from_slice(ANSWER_DOMAIN);
    msg.extend_from_slice(&session_id.to_be_bytes());
    msg.extend_from_slice(receiver_box_pub);
    msg.extend_from_slice(receiver_eph_pub);
    msg.extend_from_slice(sender_eph_pub);
    msg
}

pub fn hello_sign_message(
    session_id: u32,
    sender_sign_pub: &[u8; 32],
    sender_eph_pub: &[u8; 32],
    receiver_box_pub: &[u8; 32],
    receiver_eph_pub: &[u8; 32],
    client_time_us: u64,
) -> Vec<u8> {
    let mut msg = Vec::with_capacity(HELLO_DOMAIN.len() + 4 + 32 * 4 + 8);
    msg.extend_from_slice(HELLO_DOMAIN);
    msg.extend_from_slice(&session_id.to_be_bytes());
    msg.extend_from_slice(sender_sign_pub);
    msg.extend_from_slice(sender_eph_pub);
    msg.extend_from_slice(receiver_box_pub);
    msg.extend_from_slice(receiver_eph_pub);
    msg.extend_from_slice(&client_time_us.to_be_bytes());
    msg
}

fn dh_checked(secret_bytes: &[u8; 32], remote_pub: &[u8; 32]) -> Result<[u8; 32], CryptoError> {
    let s = x25519_dalek::StaticSecret::from(*secret_bytes);
    let p = x25519_dalek::PublicKey::from(*remote_pub);
    let shared = s.diffie_hellman(&p).to_bytes();
    // Reject low-order curve points (RFC 7748 contributory check).
    let mut acc = 0u8;
    for b in shared {
        acc |= b;
    }
    if acc == 0 {
        return Err(CryptoError::WeakSharedSecret);
    }
    Ok(shared)
}

#[derive(Clone, Zeroize, ZeroizeOnDrop)]
pub struct SessionKeyMaterial {
    pub send_key: [u8; 32],
    pub recv_key: [u8; 32],
    pub send_salt: [u8; 16],
    pub recv_salt: [u8; 16],
}

/// Noise-KK-style 4-DH key derivation matching LinkShell's `packages/wire/src/crypto.ts`.
/// `initiator` is true for the receiver (viewer) that initiates the 0-RTT UDP HELLO,
/// and false for the sender (screen host) that offered its ephemeral key via `/stream`.
pub fn derive_session_keys(
    initiator: bool,
    session_id: u32,
    local_identity: &IdentityKeys,
    local_eph: &EphemeralX25519,
    remote_box_pub: &[u8; 32],
    remote_eph_pub: &[u8; 32],
) -> Result<SessionKeyMaterial, CryptoError> {
    let ee = dh_checked(&local_eph.secret, remote_eph_pub)?;
    let ss = dh_checked(&local_identity.box_secret, remote_box_pub)?;
    let local_eph_remote_static = dh_checked(&local_eph.secret, remote_box_pub)?;
    let local_static_remote_eph = dh_checked(&local_identity.box_secret, remote_eph_pub)?;
    let (es, se) = if initiator {
        (local_eph_remote_static, local_static_remote_eph)
    } else {
        (local_static_remote_eph, local_eph_remote_static)
    };

    let (ie, re) = if initiator {
        (&local_eph.public, remote_eph_pub)
    } else {
        (remote_eph_pub, &local_eph.public)
    };
    let (is, rs) = if initiator {
        (&local_identity.box_public, remote_box_pub)
    } else {
        (remote_box_pub, &local_identity.box_public)
    };

    let mut transcript = Sha256::new();
    transcript.update(TRANSCRIPT_DOMAIN);
    transcript.update(ie);
    transcript.update(re);
    transcript.update(is);
    transcript.update(rs);
    transcript.update(session_id.to_be_bytes());
    let salt = transcript.finalize();

    let mut ikm = [0u8; 128];
    ikm[0..32].copy_from_slice(&ee);
    ikm[32..64].copy_from_slice(&es);
    ikm[64..96].copy_from_slice(&se);
    ikm[96..128].copy_from_slice(&ss);

    let hk = Hkdf::<Sha256>::new(Some(&salt), &ikm);
    let mut okm = [0u8; 96];
    hk.expand(HKDF_INFO, &mut okm)
        .map_err(|_| CryptoError::WeakSharedSecret)?;
    ikm.zeroize();

    let mut to_responder_key = [0u8; 32];
    let mut to_initiator_key = [0u8; 32];
    let mut to_responder_salt = [0u8; 16];
    let mut to_initiator_salt = [0u8; 16];
    to_responder_key.copy_from_slice(&okm[0..32]);
    to_initiator_key.copy_from_slice(&okm[32..64]);
    to_responder_salt.copy_from_slice(&okm[64..80]);
    to_initiator_salt.copy_from_slice(&okm[80..96]);
    okm.zeroize();

    let mat = if initiator {
        SessionKeyMaterial {
            send_key: to_responder_key,
            recv_key: to_initiator_key,
            send_salt: to_responder_salt,
            recv_salt: to_initiator_salt,
        }
    } else {
        SessionKeyMaterial {
            send_key: to_initiator_key,
            recv_key: to_responder_key,
            send_salt: to_initiator_salt,
            recv_salt: to_responder_salt,
        }
    };
    Ok(mat)
}

/// 1024-packet sliding replay window (handles high-fps LAN reordering without false drops).
#[derive(Debug, Default, Clone)]
pub struct ReplayWindow {
    highest: u64,
    words: [u64; 16],
}

impl ReplayWindow {
    pub const WINDOW_BITS: u64 = 1024;

    pub fn is_new(&self, seq: u64) -> bool {
        if seq == 0 {
            return false;
        }
        if seq > self.highest {
            return true;
        }
        let dist = self.highest - seq;
        if dist >= Self::WINDOW_BITS {
            return false;
        }
        let idx = (dist / 64) as usize;
        let bit = dist % 64;
        (self.words[idx] & (1u64 << bit)) == 0
    }

    pub fn mark(&mut self, seq: u64) {
        if !self.is_new(seq) {
            return;
        }
        if seq > self.highest {
            let shift = seq - self.highest;
            if shift >= Self::WINDOW_BITS {
                self.words = [0u64; 16];
            } else {
                let whole = (shift / 64) as usize;
                let bits = (shift % 64) as u32;
                let old = self.words;
                for i in 0..16 {
                    let mut val = if i >= whole {
                        old[i - whole].wrapping_shl(bits)
                    } else {
                        0
                    };
                    if bits > 0 && i > whole {
                        val |= old[i - whole - 1] >> (64 - bits);
                    }
                    self.words[i] = val;
                }
            }
            self.highest = seq;
        }
        let dist = self.highest - seq;
        let idx = (dist / 64) as usize;
        let bit = dist % 64;
        self.words[idx] |= 1u64 << bit;
    }

    pub fn highest(&self) -> u64 {
        self.highest
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PacketHeader {
    pub pkt_type: u8,
    pub flags: u16,
    pub session_id: u32,
    pub packet_seq: u64,
}

impl PacketHeader {
    pub fn write_to(&self, out: &mut [u8]) {
        debug_assert!(out.len() >= PACKET_HEADER_LEN);
        out[0..4].copy_from_slice(&PACKET_MAGIC);
        out[4] = PROTOCOL_VERSION;
        out[5] = self.pkt_type;
        out[6..8].copy_from_slice(&self.flags.to_be_bytes());
        out[8..12].copy_from_slice(&self.session_id.to_be_bytes());
        out[12..20].copy_from_slice(&self.packet_seq.to_be_bytes());
    }

    pub fn parse(raw: &[u8]) -> Result<Self, CryptoError> {
        if raw.len() < PACKET_HEADER_LEN {
            return Err(CryptoError::MalformedPacket);
        }
        if raw[0..4] != PACKET_MAGIC || raw[4] != PROTOCOL_VERSION {
            return Err(CryptoError::MalformedPacket);
        }
        let pkt_type = raw[5];
        let flags = u16::from_be_bytes([raw[6], raw[7]]);
        let session_id = u32::from_be_bytes([raw[8], raw[9], raw[10], raw[11]]);
        let packet_seq = u64::from_be_bytes([
            raw[12], raw[13], raw[14], raw[15], raw[16], raw[17], raw[18], raw[19],
        ]);
        Ok(Self {
            pkt_type,
            flags,
            session_id,
            packet_seq,
        })
    }
}

pub struct PacketCipher {
    session_id: u32,
    send_cipher: XChaCha20Poly1305,
    recv_cipher: XChaCha20Poly1305,
    send_salt: [u8; 16],
    recv_salt: [u8; 16],
    next_seq: u64,
    next_probe_seq: u64,
    replay: ReplayWindow,
    probe_replay: ReplayWindow,
}

impl PacketCipher {
    pub fn new(session_id: u32, mat: &SessionKeyMaterial) -> Self {
        Self {
            session_id,
            send_cipher: XChaCha20Poly1305::new((&mat.send_key).into()),
            recv_cipher: XChaCha20Poly1305::new((&mat.recv_key).into()),
            send_salt: mat.send_salt,
            recv_salt: mat.recv_salt,
            next_seq: 0,
            next_probe_seq: 0,
            replay: ReplayWindow::default(),
            probe_replay: ReplayWindow::default(),
        }
    }

    pub fn session_id(&self) -> u32 {
        self.session_id
    }

    pub fn highest_received_seq(&self) -> u64 {
        self.replay.highest()
    }

    pub fn current_send_seq(&self) -> u64 {
        self.next_seq
    }

    #[inline]
    pub fn is_probe_seq(seq: u64) -> bool {
        seq >= PROBE_SEQ_BASE
    }

    fn make_nonce(salt: &[u8; 16], seq: u64) -> XNonce {
        let mut nonce = [0u8; 24];
        nonce[0..16].copy_from_slice(salt);
        nonce[16..24].copy_from_slice(&seq.to_be_bytes());
        *XNonce::from_slice(&nonce)
    }

    fn seal_with_seq(
        &self,
        seq: u64,
        pkt_type: u8,
        flags: u16,
        plaintext: &[u8],
        out: &mut Vec<u8>,
    ) -> Result<u64, CryptoError> {
        if plaintext.len() > MAX_RX_PLAINTEXT_BYTES {
            return Err(CryptoError::PayloadTooLarge);
        }
        let header = PacketHeader {
            pkt_type,
            flags,
            session_id: self.session_id,
            packet_seq: seq,
        };

        out.clear();
        out.reserve(PACKET_HEADER_LEN + plaintext.len() + AEAD_TAG_LEN);
        let mut hdr_bytes = [0u8; PACKET_HEADER_LEN];
        header.write_to(&mut hdr_bytes);
        out.extend_from_slice(&hdr_bytes);
        out.extend_from_slice(plaintext);

        let nonce = Self::make_nonce(&self.send_salt, seq);
        let tag = self
            .send_cipher
            .encrypt_in_place_detached(&nonce, &hdr_bytes, &mut out[PACKET_HEADER_LEN..])
            .map_err(|_| CryptoError::AuthFailed)?;
        out.extend_from_slice(&tag);
        Ok(seq)
    }

    /// Seals plaintext with the next active-path sequence WITHOUT committing `next_seq`.
    /// Call `commit_seq(seq)` ONLY after `socket.send_to` succeeds so `EAGAIN`/`ENOBUFS`
    /// never burns a sequence number or creates a phantom loss gap.
    pub fn seal_preview_into(
        &self,
        pkt_type: u8,
        flags: u16,
        plaintext: &[u8],
        out: &mut Vec<u8>,
    ) -> Result<u64, CryptoError> {
        if self.next_seq >= PROBE_SEQ_BASE - 1 {
            return Err(CryptoError::SequenceExhausted);
        }
        let seq = self.next_seq + 1;
        self.seal_with_seq(seq, pkt_type, flags, plaintext, out)
    }

    #[inline]
    pub fn commit_seq(&mut self, seq: u64) {
        if seq > self.next_seq && seq < PROBE_SEQ_BASE {
            self.next_seq = seq;
        }
    }

    /// Seals a multi-path probe packet using the disjoint probe sequence namespace (`>= PROBE_SEQ_BASE`),
    /// leaving active-path `next_seq` completely untouched.
    pub fn seal_probe_preview_into(
        &self,
        pkt_type: u8,
        flags: u16,
        plaintext: &[u8],
        out: &mut Vec<u8>,
    ) -> Result<u64, CryptoError> {
        if self.next_probe_seq == (u64::MAX - PROBE_SEQ_BASE) {
            return Err(CryptoError::SequenceExhausted);
        }
        let seq = PROBE_SEQ_BASE + self.next_probe_seq + 1;
        self.seal_with_seq(seq, pkt_type, flags, plaintext, out)
    }

    #[inline]
    pub fn commit_probe_seq(&mut self, seq: u64) {
        if seq >= PROBE_SEQ_BASE {
            let rel = seq - PROBE_SEQ_BASE;
            if rel > self.next_probe_seq {
                self.next_probe_seq = rel;
            }
        }
    }

    /// Seals plaintext into `out` as `[20-byte AAD header][ciphertext][16-byte Poly1305 tag]`
    /// and immediately commits `next_seq`.
    pub fn seal_into(
        &mut self,
        pkt_type: u8,
        flags: u16,
        plaintext: &[u8],
        out: &mut Vec<u8>,
    ) -> Result<u64, CryptoError> {
        let seq = self.seal_preview_into(pkt_type, flags, plaintext, out)?;
        self.commit_seq(seq);
        Ok(seq)
    }

    /// Authenticates and decrypts an incoming datagram into `out_plain`.
    /// Replay window advances ONLY AFTER Poly1305 verification succeeds.
    pub fn open_into(
        &mut self,
        datagram: &[u8],
        out_plain: &mut Vec<u8>,
    ) -> Result<PacketHeader, CryptoError> {
        if datagram.len() < PACKET_HEADER_LEN + AEAD_TAG_LEN
            || datagram.len() > MAX_RX_DATAGRAM_BYTES
        {
            return Err(CryptoError::MalformedPacket);
        }
        let header = PacketHeader::parse(datagram)?;
        if header.session_id != self.session_id {
            return Err(CryptoError::AuthFailed);
        }
        let is_probe = Self::is_probe_seq(header.packet_seq);
        let check_seq = if is_probe {
            header.packet_seq - PROBE_SEQ_BASE
        } else {
            header.packet_seq
        };
        let is_new = if is_probe {
            self.probe_replay.is_new(check_seq)
        } else {
            self.replay.is_new(check_seq)
        };
        if !is_new {
            return Err(CryptoError::Replay);
        }
        let aad = &datagram[0..PACKET_HEADER_LEN];
        let body_end = datagram.len() - AEAD_TAG_LEN;
        let ciphertext = &datagram[PACKET_HEADER_LEN..body_end];
        let tag = chacha20poly1305::Tag::from_slice(&datagram[body_end..]);

        out_plain.clear();
        out_plain.extend_from_slice(ciphertext);
        let nonce = Self::make_nonce(&self.recv_salt, header.packet_seq);
        self.recv_cipher
            .decrypt_in_place_detached(&nonce, aad, out_plain, tag)
            .map_err(|_| {
                out_plain.clear();
                CryptoError::AuthFailed
            })?;

        if is_probe {
            self.probe_replay.mark(check_seq);
        } else {
            self.replay.mark(check_seq);
        }
        Ok(header)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn noise_kk_key_agreement_and_aead_roundtrip() {
        let sender_id = IdentityKeys::generate();
        let recv_id = IdentityKeys::generate();
        let sender_eph = EphemeralX25519::generate();
        let recv_eph = EphemeralX25519::generate();
        let session_id = 0x1234_5678;

        let sender_mat = derive_session_keys(
            false,
            session_id,
            &sender_id,
            &sender_eph,
            &recv_id.box_public,
            &recv_eph.public,
        )
        .unwrap();
        let recv_mat = derive_session_keys(
            true,
            session_id,
            &recv_id,
            &recv_eph,
            &sender_id.box_public,
            &sender_eph.public,
        )
        .unwrap();

        let mut sender = PacketCipher::new(session_id, &sender_mat);
        let mut recv = PacketCipher::new(session_id, &recv_mat);

        let mut pkt = Vec::new();
        let seq = sender.seal_into(0x03, 0x0005, b"hello-desktop-frame", &mut pkt).unwrap();
        assert_eq!(seq, 1);

        let mut plain = Vec::new();
        let hdr = recv.open_into(&pkt, &mut plain).unwrap();
        assert_eq!(hdr.pkt_type, 0x03);
        assert_eq!(hdr.flags, 0x0005);
        assert_eq!(hdr.packet_seq, 1);
        assert_eq!(plain, b"hello-desktop-frame");

        // Replay must be rejected.
        assert_eq!(recv.open_into(&pkt, &mut plain), Err(CryptoError::Replay));

        // Tampered AAD header must fail auth without advancing replay window.
        let mut pkt2 = Vec::new();
        sender.seal_into(0x03, 0x0001, b"second", &mut pkt2).unwrap();
        let mut tampered = pkt2.clone();
        tampered[6] ^= 0xff;
        assert_eq!(
            recv.open_into(&tampered, &mut plain),
            Err(CryptoError::AuthFailed)
        );
        // Authentic packet 2 still opens cleanly after tampered attempt.
        let hdr2 = recv.open_into(&pkt2, &mut plain).unwrap();
        assert_eq!(hdr2.packet_seq, 2);
        assert_eq!(plain, b"second");
    }

    #[test]
    fn replay_window_handles_1024_reordering_and_rejects_old() {
        let mut w = ReplayWindow::default();
        assert!(!w.is_new(0));
        w.mark(100);
        assert!(w.is_new(1));
        w.mark(1);
        assert!(!w.is_new(1));
        w.mark(1200);
        assert!(!w.is_new(100)); // > 1024 behind
        assert!(w.is_new(177)); // 1200 - 177 = 1023 < 1024
        assert!(!w.is_new(176)); // 1200 - 176 = 1024 == WINDOW_BITS
        w.mark(177);
        assert!(!w.is_new(177));
    }

    #[test]
    fn low_order_x25519_key_is_rejected() {
        let sender_id = IdentityKeys::generate();
        let sender_eph = EphemeralX25519::generate();
        let zeros = [0u8; 32];
        let res = derive_session_keys(false, 1, &sender_id, &sender_eph, &zeros, &zeros);
        assert!(matches!(res, Err(CryptoError::WeakSharedSecret)));
    }

    #[test]
    fn uncommitted_preview_never_burns_seq_and_probe_namespace_is_isolated() {
        let sender_id = IdentityKeys::generate();
        let recv_id = IdentityKeys::generate();
        let sender_eph = EphemeralX25519::generate();
        let recv_eph = EphemeralX25519::generate();
        let session_id = 0x55aa_1234;
        let s_mat = derive_session_keys(false, session_id, &sender_id, &sender_eph, &recv_id.box_public, &recv_eph.public).unwrap();
        let r_mat = derive_session_keys(true, session_id, &recv_id, &recv_eph, &sender_id.box_public, &sender_eph.public).unwrap();

        let mut sender = PacketCipher::new(session_id, &s_mat);
        let mut recv = PacketCipher::new(session_id, &r_mat);

        // Uncommitted preview (e.g. socket returned EAGAIN/ENOBUFS) must NOT advance next_seq.
        let mut pkt = Vec::new();
        let seq1_preview = sender.seal_preview_into(0x03, 0, b"video-1", &mut pkt).unwrap();
        assert_eq!(seq1_preview, 1);
        assert_eq!(sender.current_send_seq(), 0);

        // Retrying after EAGAIN reuses seq 1 cleanly and commits on success.
        let seq1_retry = sender.seal_preview_into(0x03, 0, b"video-1", &mut pkt).unwrap();
        assert_eq!(seq1_retry, 1);
        sender.commit_seq(seq1_retry);
        assert_eq!(sender.current_send_seq(), 1);

        let mut plain = Vec::new();
        let hdr1 = recv.open_into(&pkt, &mut plain).unwrap();
        assert_eq!(hdr1.packet_seq, 1);

        // Sending probes to unreachable candidates must NEVER advance active-path next_seq.
        let mut probe_pkt = Vec::new();
        for _ in 0..5 {
            let pseq = sender.seal_probe_preview_into(0x0a, 0x8000, b"probe", &mut probe_pkt).unwrap();
            assert!(PacketCipher::is_probe_seq(pseq));
            sender.commit_probe_seq(pseq);
        }
        assert_eq!(sender.current_send_seq(), 1);
        // Probe packet decrypts cleanly without polluting active replay window.
        let phdr = recv.open_into(&probe_pkt, &mut plain).unwrap();
        assert!(PacketCipher::is_probe_seq(phdr.packet_seq));
        assert_eq!(recv.highest_received_seq(), 1);

        // Next active video packet is contiguous seq=2 (zero phantom hole!) and supports LAN PMTU (1364B plaintext).
        let lan_payload = vec![0x77u8; LAN_PLAINTEXT_BYTES];
        let seq2 = sender.seal_into(0x03, 0, &lan_payload, &mut pkt).unwrap();
        assert_eq!(seq2, 2);
        assert_eq!(pkt.len(), LAN_DATAGRAM_BYTES);
        let hdr2 = recv.open_into(&pkt, &mut plain).unwrap();
        assert_eq!(hdr2.packet_seq, 2);
        assert_eq!(plain, lan_payload);
    }
}
