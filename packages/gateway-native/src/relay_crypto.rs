//! Relay Layer 2 E2EE primitives. Byte-compatible mirror of
//! `packages/web/server/lib/relay/e2ee.js`; error messages match it too.

use std::fmt;

use aes_gcm::aead::Aead;
use aes_gcm::{Aes256Gcm, KeyInit, Nonce};
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use hkdf::Hkdf;
use p256::{PublicKey, SecretKey};
use serde::{Deserialize, Serialize};
use sha2::Sha256;

pub const RELAY_PROTOCOL_VERSION: u8 = 1;
pub const RELAY_HKDF_INFO: &str = "yuri-relay-v1";
pub const ENCRYPTED_FRAME_VERSION: u8 = 1;
pub const ENCRYPTED_FRAME_IV_BYTES: usize = 12;
pub const ENCRYPTED_FRAME_HEADER_BYTES: usize = 1 + ENCRYPTED_FRAME_IV_BYTES;
pub const MAX_PLAINTEXT_FRAME_BYTES: usize = 64 * 1024;
pub const HANDSHAKE_NONCE_BYTES: usize = 16;
pub const SESSION_KEY_BYTES: usize = 32;
pub const GCM_TAG_BYTES: usize = 16;
pub const IV_PREFIX_BYTES: usize = 4;
pub const IV_COUNTER_BYTES: usize = 8;

const COORDINATE_BYTES: usize = 32;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RelayCryptoError(pub &'static str);

impl fmt::Display for RelayCryptoError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.0)
    }
}

impl std::error::Error for RelayCryptoError {}

type Result<T> = std::result::Result<T, RelayCryptoError>;

const INVALID_PUBLIC: RelayCryptoError = RelayCryptoError("invalid ECDH public key JWK");
const INVALID_PRIVATE: RelayCryptoError = RelayCryptoError("invalid ECDH private key JWK");
const RANDOM_FAILED: RelayCryptoError = RelayCryptoError("random source failed");

/// P-256 JWK. Field order matches the JS public export: `kty, crv, x, y[, d]`.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Jwk {
    pub kty: String,
    pub crv: String,
    pub x: String,
    pub y: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub d: Option<String>,
}

impl fmt::Debug for Jwk {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Jwk")
            .field("kty", &self.kty)
            .field("crv", &self.crv)
            .field("private", &self.d.is_some())
            .finish_non_exhaustive()
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KeyPair {
    pub public_jwk: Jwk,
    pub private_jwk: Jwk,
}

#[derive(Clone, PartialEq, Eq)]
pub struct SessionKeys {
    pub client_to_host: [u8; SESSION_KEY_BYTES],
    pub host_to_client: [u8; SESSION_KEY_BYTES],
}

impl fmt::Debug for SessionKeys {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("SessionKeys(redacted)")
    }
}

fn decode_component(value: &str, error: RelayCryptoError) -> Result<[u8; COORDINATE_BYTES]> {
    URL_SAFE_NO_PAD
        .decode(value)
        .ok()
        .and_then(|bytes| bytes.try_into().ok())
        .ok_or(error)
}

pub fn import_public_jwk(jwk: &Jwk) -> Result<PublicKey> {
    if jwk.kty != "EC" || jwk.crv != "P-256" {
        return Err(INVALID_PUBLIC);
    }
    let mut point = [0u8; 1 + 2 * COORDINATE_BYTES];
    point[0] = 0x04;
    point[1..33].copy_from_slice(&decode_component(&jwk.x, INVALID_PUBLIC)?);
    point[33..].copy_from_slice(&decode_component(&jwk.y, INVALID_PUBLIC)?);
    PublicKey::from_sec1_bytes(&point).map_err(|_| INVALID_PUBLIC)
}

pub fn export_public_jwk(key: &PublicKey) -> Jwk {
    // Uncompressed SEC1: 0x04 || x || y.
    let point = key.to_sec1_bytes();
    Jwk {
        kty: "EC".into(),
        crv: "P-256".into(),
        x: URL_SAFE_NO_PAD.encode(&point[1..33]),
        y: URL_SAFE_NO_PAD.encode(&point[33..65]),
        d: None,
    }
}

/// Requires `d`, and `x`/`y` must be the point that `d` generates.
pub fn import_private_jwk(jwk: &Jwk) -> Result<SecretKey> {
    let public = import_public_jwk(jwk).map_err(|_| INVALID_PRIVATE)?;
    let d = decode_component(jwk.d.as_deref().ok_or(INVALID_PRIVATE)?, INVALID_PRIVATE)?;
    let secret = SecretKey::from_slice(&d).map_err(|_| INVALID_PRIVATE)?;
    if secret.public_key() != public {
        return Err(INVALID_PRIVATE);
    }
    Ok(secret)
}

pub fn export_private_jwk(key: &SecretKey) -> Jwk {
    Jwk {
        d: Some(URL_SAFE_NO_PAD.encode(key.to_bytes())),
        ..export_public_jwk(&key.public_key())
    }
}

pub fn generate_keypair() -> Result<KeyPair> {
    let mut candidate = [0u8; COORDINATE_BYTES];
    // Rejection sampling: only ~2^-32 of 256-bit strings are outside [1, n).
    let secret = loop {
        getrandom::fill(&mut candidate).map_err(|_| RANDOM_FAILED)?;
        if let Ok(secret) = SecretKey::from_slice(&candidate) {
            break secret;
        }
    };
    Ok(KeyPair {
        public_jwk: export_public_jwk(&secret.public_key()),
        private_jwk: export_private_jwk(&secret),
    })
}

pub fn derive_session_keys(
    own_private_jwk: &Jwk,
    peer_public_jwk: &Jwk,
    handshake_nonce: &[u8],
) -> Result<SessionKeys> {
    if handshake_nonce.len() != HANDSHAKE_NONCE_BYTES {
        return Err(RelayCryptoError("invalid handshake nonce length"));
    }
    let own = import_private_jwk(own_private_jwk)?;
    let peer = import_public_jwk(peer_public_jwk)?;
    let shared = p256::ecdh::diffie_hellman(own.to_nonzero_scalar(), peer.as_affine());

    let mut material = [0u8; SESSION_KEY_BYTES * 2];
    Hkdf::<Sha256>::new(Some(handshake_nonce), shared.raw_secret_bytes())
        .expand(RELAY_HKDF_INFO.as_bytes(), &mut material)
        .map_err(|_| RelayCryptoError("key derivation failed"))?;

    let mut keys = SessionKeys {
        client_to_host: [0; SESSION_KEY_BYTES],
        host_to_client: [0; SESSION_KEY_BYTES],
    };
    keys.client_to_host
        .copy_from_slice(&material[..SESSION_KEY_BYTES]);
    keys.host_to_client
        .copy_from_slice(&material[SESSION_KEY_BYTES..]);
    Ok(keys)
}

fn cipher_for(key: &[u8]) -> Result<Aes256Gcm> {
    Aes256Gcm::new_from_slice(key).map_err(|_| RelayCryptoError("invalid session key length"))
}

fn seal(cipher: &Aes256Gcm, iv: &[u8], plaintext: &[u8]) -> Result<Vec<u8>> {
    if plaintext.len() > MAX_PLAINTEXT_FRAME_BYTES {
        return Err(RelayCryptoError("plaintext frame exceeds maximum size"));
    }
    let nonce = Nonce::try_from(iv).map_err(|_| RelayCryptoError("invalid IV length"))?;
    let ciphertext = cipher
        .encrypt(&nonce, plaintext)
        .map_err(|_| RelayCryptoError("frame encryption failed"))?;
    let mut frame = Vec::with_capacity(ENCRYPTED_FRAME_HEADER_BYTES + ciphertext.len());
    frame.push(ENCRYPTED_FRAME_VERSION);
    frame.extend_from_slice(iv);
    frame.extend_from_slice(&ciphertext);
    Ok(frame)
}

fn check_header(frame: &[u8]) -> Result<()> {
    if frame.len() < ENCRYPTED_FRAME_HEADER_BYTES + GCM_TAG_BYTES {
        return Err(RelayCryptoError("encrypted frame too short"));
    }
    if frame[0] != ENCRYPTED_FRAME_VERSION {
        return Err(RelayCryptoError("unsupported encrypted frame version"));
    }
    Ok(())
}

fn open(cipher: &Aes256Gcm, frame: &[u8]) -> Result<Vec<u8>> {
    let failed = RelayCryptoError("frame decryption failed");
    let nonce = Nonce::try_from(&frame[1..ENCRYPTED_FRAME_HEADER_BYTES]).map_err(|_| failed)?;
    cipher
        .decrypt(&nonce, &frame[ENCRYPTED_FRAME_HEADER_BYTES..])
        .map_err(|_| failed)
}

/// Stateless seal. The caller owns IV uniqueness: reusing an IV under one key breaks AES-GCM.
pub fn encrypt_frame_raw(key: &[u8], iv: &[u8], plaintext: &[u8]) -> Result<Vec<u8>> {
    seal(&cipher_for(key)?, iv, plaintext)
}

/// Stateless open. Performs no replay check; use [`FrameDecryptor`] or enforce the counter upstream.
pub fn decrypt_frame_raw(key: &[u8], frame: &[u8]) -> Result<Vec<u8>> {
    check_header(frame)?;
    open(&cipher_for(key)?, frame)
}

pub struct FrameEncryptor {
    cipher: Aes256Gcm,
    iv_prefix: [u8; IV_PREFIX_BYTES],
    counter: u64,
}

impl FrameEncryptor {
    pub fn new(key: &[u8]) -> Result<Self> {
        let mut iv_prefix = [0u8; IV_PREFIX_BYTES];
        getrandom::fill(&mut iv_prefix).map_err(|_| RANDOM_FAILED)?;
        Ok(Self {
            cipher: cipher_for(key)?,
            iv_prefix,
            counter: 0,
        })
    }

    pub fn encrypt(&mut self, plaintext: &[u8]) -> Result<Vec<u8>> {
        if plaintext.len() > MAX_PLAINTEXT_FRAME_BYTES {
            return Err(RelayCryptoError("plaintext frame exceeds maximum size"));
        }
        self.counter = self
            .counter
            .checked_add(1)
            .ok_or(RelayCryptoError("frame counter exhausted"))?;
        let mut iv = [0u8; ENCRYPTED_FRAME_IV_BYTES];
        iv[..IV_PREFIX_BYTES].copy_from_slice(&self.iv_prefix);
        iv[IV_PREFIX_BYTES..].copy_from_slice(&self.counter.to_be_bytes());
        seal(&self.cipher, &iv, plaintext)
    }
}

/// Fails closed on any counter replay or regression.
pub struct FrameDecryptor {
    cipher: Aes256Gcm,
    last_counter: u64,
}

impl FrameDecryptor {
    pub fn new(key: &[u8]) -> Result<Self> {
        Ok(Self {
            cipher: cipher_for(key)?,
            last_counter: 0,
        })
    }

    pub fn decrypt(&mut self, frame: &[u8]) -> Result<Vec<u8>> {
        check_header(frame)?;
        let mut counter_bytes = [0u8; IV_COUNTER_BYTES];
        counter_bytes
            .copy_from_slice(&frame[1 + IV_PREFIX_BYTES..ENCRYPTED_FRAME_HEADER_BYTES]);
        let counter = u64::from_be_bytes(counter_bytes);
        if counter <= self.last_counter {
            return Err(RelayCryptoError("frame counter regression"));
        }
        let plaintext = open(&self.cipher, frame)?;
        self.last_counter = counter;
        Ok(plaintext)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn session() -> (SessionKeys, SessionKeys) {
        let host = generate_keypair().unwrap();
        let client = generate_keypair().unwrap();
        let nonce = [9u8; HANDSHAKE_NONCE_BYTES];
        (
            derive_session_keys(&host.private_jwk, &client.public_jwk, &nonce).unwrap(),
            derive_session_keys(&client.private_jwk, &host.public_jwk, &nonce).unwrap(),
        )
    }

    #[test]
    fn both_sides_derive_the_same_directional_keys() {
        let (host, client) = session();
        assert!(host == client);
        assert_ne!(host.client_to_host, host.host_to_client);
    }

    #[test]
    fn jwk_round_trips_unpadded() {
        let pair = generate_keypair().unwrap();
        assert_eq!(pair.public_jwk.x.len(), 43);
        assert!(!pair.public_jwk.x.contains('='));
        let secret = import_private_jwk(&pair.private_jwk).unwrap();
        assert_eq!(export_private_jwk(&secret), pair.private_jwk);
        let json = serde_json::to_string(&pair.public_jwk).unwrap();
        assert!(json.starts_with(r#"{"kty":"EC","crv":"P-256","x":""#));
        assert!(!json.contains(r#""d""#));
    }

    #[test]
    fn rejects_invalid_keys_and_nonce() {
        let pair = generate_keypair().unwrap();
        let other = generate_keypair().unwrap();

        let mut off_curve = pair.public_jwk.clone();
        off_curve.y = off_curve.x.clone();
        assert_eq!(import_public_jwk(&off_curve).unwrap_err(), INVALID_PUBLIC);

        let mut mismatched = pair.private_jwk.clone();
        mismatched.d = other.private_jwk.d.clone();
        assert!(import_private_jwk(&mismatched).is_err());
        assert!(import_private_jwk(&pair.public_jwk).is_err());

        assert!(derive_session_keys(&pair.private_jwk, &other.public_jwk, &[0; 15]).is_err());
    }

    #[test]
    fn frames_round_trip_with_incrementing_counter() {
        let (keys, _) = session();
        let mut encryptor = FrameEncryptor::new(&keys.client_to_host).unwrap();
        let mut decryptor = FrameDecryptor::new(&keys.client_to_host).unwrap();
        for (counter, message) in [&b""[..], b"hello", &[7u8; MAX_PLAINTEXT_FRAME_BYTES]]
            .into_iter()
            .enumerate()
        {
            let frame = encryptor.encrypt(message).unwrap();
            assert_eq!(frame.len(), message.len() + 29);
            assert_eq!(frame[0], 1);
            assert_eq!(frame[5..13], (counter as u64 + 1).to_be_bytes());
            assert_eq!(decryptor.decrypt(&frame).unwrap(), message);
        }
        assert!(
            encryptor
                .encrypt(&vec![0; MAX_PLAINTEXT_FRAME_BYTES + 1])
                .is_err()
        );
    }

    #[test]
    fn rejects_replay_regression_and_tampering() {
        let (keys, _) = session();
        let mut encryptor = FrameEncryptor::new(&keys.host_to_client).unwrap();
        let mut decryptor = FrameDecryptor::new(&keys.host_to_client).unwrap();
        let first = encryptor.encrypt(b"one").unwrap();
        let second = encryptor.encrypt(b"two").unwrap();

        let mut tampered = second.clone();
        *tampered.last_mut().unwrap() ^= 1;
        assert_eq!(
            decryptor.decrypt(&tampered).unwrap_err().0,
            "frame decryption failed"
        );
        // A failed frame must not advance the counter.
        assert_eq!(decryptor.decrypt(&second).unwrap(), b"two");
        for replayed in [&second, &first] {
            assert_eq!(
                decryptor.decrypt(replayed).unwrap_err().0,
                "frame counter regression"
            );
        }

        assert_eq!(
            decryptor.decrypt(&first[..28]).unwrap_err().0,
            "encrypted frame too short"
        );
        let mut wrong_version = first;
        wrong_version[0] = 2;
        assert_eq!(
            decryptor.decrypt(&wrong_version).unwrap_err().0,
            "unsupported encrypted frame version"
        );
    }
}
