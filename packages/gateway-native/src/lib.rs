pub mod ffi;
pub mod fs_scanner;
pub mod git_fast;
pub mod relay_crypto;
pub mod rpc;
pub mod tunnel_codec;

pub const VERSION: &str = env!("CARGO_PKG_VERSION");

#[cfg(test)]
mod test_util;
