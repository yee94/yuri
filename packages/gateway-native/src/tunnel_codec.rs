//! Relay Layer 3 tunnel mux codec. Byte-compatible mirror of
//! `packages/web/server/lib/relay/tunnel-codec.js`; error messages match it too.
//! Frame layout: `[1B frameType (high bit = fragment-continues)][4B BE streamId][payload]`.

use std::fmt;
use std::io::{Read, Write};

use flate2::Compression;
use flate2::read::GzDecoder;
use flate2::write::GzEncoder;

use crate::relay_crypto::MAX_PLAINTEXT_FRAME_BYTES;

pub const TUNNEL_FRAME_HEADER_BYTES: usize = 5;
pub const TUNNEL_FRAGMENT_FLAG: u8 = 0x80;
pub const BATCH_CONTAINER_TAG_SINGLE: u8 = 0x00;
pub const BATCH_CONTAINER_TAG_BATCH: u8 = 0x01;
pub const BATCH_FRAME_LENGTH_BYTES: usize = 4;
pub const BATCH_ENVELOPE_RESERVED_BYTES: usize = 1 + BATCH_FRAME_LENGTH_BYTES;
pub const MAX_TUNNEL_PAYLOAD_BYTES: usize =
    MAX_PLAINTEXT_FRAME_BYTES - TUNNEL_FRAME_HEADER_BYTES - BATCH_ENVELOPE_RESERVED_BYTES;
/// Same threshold `tunnel-host.js` applies to JSON response bodies.
pub const GZIP_MIN_BYTES: usize = 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum TunnelFrameType {
    HttpRequest = 1,
    HttpBody = 2,
    HttpResponse = 3,
    StreamEnd = 4,
    StreamAbort = 5,
    WsOpen = 6,
    WsOpened = 7,
    WsText = 8,
    WsBinary = 9,
    WsClose = 10,
    Ping = 11,
    Pong = 12,
}

impl TryFrom<u8> for TunnelFrameType {
    type Error = TunnelCodecError;

    fn try_from(value: u8) -> Result<Self, Self::Error> {
        Ok(match value {
            1 => Self::HttpRequest,
            2 => Self::HttpBody,
            3 => Self::HttpResponse,
            4 => Self::StreamEnd,
            5 => Self::StreamAbort,
            6 => Self::WsOpen,
            7 => Self::WsOpened,
            8 => Self::WsText,
            9 => Self::WsBinary,
            10 => Self::WsClose,
            11 => Self::Ping,
            12 => Self::Pong,
            other => {
                return Err(TunnelCodecError(format!(
                    "unknown tunnel frame type {other}"
                )));
            }
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TunnelCodecError(pub String);

impl fmt::Display for TunnelCodecError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for TunnelCodecError {}

fn error(message: &str) -> TunnelCodecError {
    TunnelCodecError(message.to_owned())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TunnelFrame<'a> {
    pub frame_type: TunnelFrameType,
    pub stream_id: u32,
    pub has_more_fragments: bool,
    pub payload: &'a [u8],
}

pub fn encode_tunnel_frame(
    frame_type: TunnelFrameType,
    stream_id: u32,
    payload: &[u8],
    has_more_fragments: bool,
) -> Result<Vec<u8>, TunnelCodecError> {
    if payload.len() > MAX_TUNNEL_PAYLOAD_BYTES {
        return Err(error("tunnel payload exceeds maximum size"));
    }
    let flag = if has_more_fragments {
        TUNNEL_FRAGMENT_FLAG
    } else {
        0
    };
    let mut frame = Vec::with_capacity(TUNNEL_FRAME_HEADER_BYTES + payload.len());
    frame.push(frame_type as u8 | flag);
    frame.extend_from_slice(&stream_id.to_be_bytes());
    frame.extend_from_slice(payload);
    Ok(frame)
}

pub fn decode_tunnel_frame(frame: &[u8]) -> Result<TunnelFrame<'_>, TunnelCodecError> {
    let Some((header, payload)) = frame.split_first_chunk::<TUNNEL_FRAME_HEADER_BYTES>() else {
        return Err(error("tunnel frame too short"));
    };
    Ok(TunnelFrame {
        frame_type: TunnelFrameType::try_from(header[0] & !TUNNEL_FRAGMENT_FLAG)?,
        stream_id: u32::from_be_bytes([header[1], header[2], header[3], header[4]]),
        has_more_fragments: header[0] & TUNNEL_FRAGMENT_FLAG != 0,
        payload,
    })
}

pub fn encode_batch<F: AsRef<[u8]>>(frames: &[F]) -> Result<Vec<u8>, TunnelCodecError> {
    let too_large = || error("frame batch exceeds maximum plaintext size");
    match frames {
        [] => Err(error("cannot encode an empty frame batch")),
        [frame] => {
            let frame = frame.as_ref();
            if 1 + frame.len() > MAX_PLAINTEXT_FRAME_BYTES {
                return Err(too_large());
            }
            let mut out = Vec::with_capacity(1 + frame.len());
            out.push(BATCH_CONTAINER_TAG_SINGLE);
            out.extend_from_slice(frame);
            Ok(out)
        }
        _ => {
            let total = 1 + frames
                .iter()
                .map(|frame| BATCH_FRAME_LENGTH_BYTES + frame.as_ref().len())
                .sum::<usize>();
            if total > MAX_PLAINTEXT_FRAME_BYTES {
                return Err(too_large());
            }
            let mut out = Vec::with_capacity(total);
            out.push(BATCH_CONTAINER_TAG_BATCH);
            for frame in frames {
                let frame = frame.as_ref();
                out.extend_from_slice(&(frame.len() as u32).to_be_bytes());
                out.extend_from_slice(frame);
            }
            Ok(out)
        }
    }
}

pub fn decode_batch(plaintext: &[u8]) -> Result<Vec<&[u8]>, TunnelCodecError> {
    let Some((&tag, mut rest)) = plaintext.split_first() else {
        return Err(error("empty batch plaintext"));
    };
    match tag {
        BATCH_CONTAINER_TAG_SINGLE => return Ok(vec![rest]),
        BATCH_CONTAINER_TAG_BATCH => {}
        other => {
            return Err(TunnelCodecError(format!(
                "unknown batch container tag {other}"
            )));
        }
    }
    let mut frames = Vec::new();
    while !rest.is_empty() {
        let Some((length, body)) = rest.split_first_chunk::<BATCH_FRAME_LENGTH_BYTES>() else {
            return Err(error("truncated batch frame length"));
        };
        let Some((frame, tail)) = body.split_at_checked(u32::from_be_bytes(*length) as usize)
        else {
            return Err(error("truncated batch frame body"));
        };
        frames.push(frame);
        rest = tail;
    }
    if frames.is_empty() {
        return Err(error("empty frame batch"));
    }
    Ok(frames)
}

pub fn gzip_compress(bytes: &[u8]) -> Result<Vec<u8>, TunnelCodecError> {
    let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
    encoder
        .write_all(bytes)
        .and_then(|()| encoder.finish())
        .map_err(|_| error("gzip compression failed"))
}

/// `max_bytes` bounds the output so a hostile stream cannot exhaust memory.
pub fn gzip_decompress(bytes: &[u8], max_bytes: usize) -> Result<Vec<u8>, TunnelCodecError> {
    let mut out = Vec::new();
    GzDecoder::new(bytes)
        .take((max_bytes as u64).saturating_add(1))
        .read_to_end(&mut out)
        .map_err(|_| error("malformed gzip payload"))?;
    if out.len() > max_bytes {
        return Err(error("gzip payload exceeds maximum size"));
    }
    Ok(out)
}

/// Compresses a JSON body of at least [`GZIP_MIN_BYTES`]; `None` means send it as is.
pub fn gzip_json_payload(json: &[u8]) -> Result<Option<Vec<u8>>, TunnelCodecError> {
    if json.len() < GZIP_MIN_BYTES {
        return Ok(None);
    }
    gzip_compress(json).map(Some)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frame_layout_matches_the_js_codec() {
        assert_eq!(MAX_TUNNEL_PAYLOAD_BYTES, 65526);
        let frame =
            encode_tunnel_frame(TunnelFrameType::HttpBody, 0x0102_0304, b"ab", true).unwrap();
        assert_eq!(frame, [0x82, 1, 2, 3, 4, b'a', b'b']);
        let decoded = decode_tunnel_frame(&frame).unwrap();
        assert_eq!(decoded.frame_type, TunnelFrameType::HttpBody);
        assert_eq!(decoded.stream_id, 0x0102_0304);
        assert!(decoded.has_more_fragments);
        assert_eq!(decoded.payload, b"ab");
    }

    #[test]
    fn all_frame_types_round_trip() {
        for value in 1..=12u8 {
            let frame_type = TunnelFrameType::try_from(value).unwrap();
            let frame = encode_tunnel_frame(frame_type, u32::MAX, &[], false).unwrap();
            assert_eq!(
                decode_tunnel_frame(&frame).unwrap().frame_type as u8,
                value
            );
        }
        assert!(TunnelFrameType::try_from(0).is_err());
        assert!(TunnelFrameType::try_from(13).is_err());
    }

    #[test]
    fn rejects_malformed_frames() {
        assert!(decode_tunnel_frame(&[1, 0, 0, 0]).is_err());
        assert_eq!(
            decode_tunnel_frame(&[0x8d, 0, 0, 0, 1]).unwrap_err().0,
            "unknown tunnel frame type 13"
        );
        let oversized = vec![0; MAX_TUNNEL_PAYLOAD_BYTES + 1];
        assert!(encode_tunnel_frame(TunnelFrameType::WsBinary, 1, &oversized, false).is_err());
    }

    #[test]
    fn batch_round_trips() {
        let single = encode_batch(&[b"abc"]).unwrap();
        assert_eq!(single, [0, b'a', b'b', b'c']);
        assert_eq!(decode_batch(&single).unwrap(), [b"abc"]);

        let many = encode_batch(&[&b"a"[..], b"bc"]).unwrap();
        assert_eq!(many, [1, 0, 0, 0, 1, b'a', 0, 0, 0, 2, b'b', b'c']);
        assert_eq!(decode_batch(&many).unwrap(), [&b"a"[..], b"bc"]);

        let largest = encode_tunnel_frame(
            TunnelFrameType::HttpBody,
            1,
            &vec![0; MAX_TUNNEL_PAYLOAD_BYTES],
            false,
        )
        .unwrap();
        assert!(encode_batch(std::slice::from_ref(&largest)).is_ok());
        assert!(encode_batch(&[&largest, &largest]).is_err());
    }

    #[test]
    fn rejects_malformed_batches() {
        assert!(encode_batch::<&[u8]>(&[]).is_err());
        for bad in [
            &[][..],
            &[2],
            &[1],
            &[1, 0, 0],
            &[1, 0, 0, 0, 2, 9],
            &[1, 0xff, 0xff, 0xff, 0xff],
        ] {
            assert!(decode_batch(bad).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn gzip_applies_to_large_json_only_and_is_bounded() {
        assert!(
            gzip_json_payload(&[b' '; GZIP_MIN_BYTES - 1])
                .unwrap()
                .is_none()
        );
        let json = format!("\"{}\"", "x".repeat(5000));
        let compressed = gzip_json_payload(json.as_bytes()).unwrap().unwrap();
        assert!(compressed.len() < json.len());
        assert_eq!(
            gzip_decompress(&compressed, json.len()).unwrap(),
            json.as_bytes()
        );
        assert!(gzip_decompress(&compressed, json.len() - 1).is_err());
        assert!(gzip_decompress(b"not gzip", 100).is_err());
    }
}
