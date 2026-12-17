//! Networking core: an instrumented HTTP client that measures every phase of a
//! request (DNS, TCP, TLS, TTFB, download) and captures resolver, certificate
//! and protocol detail.

pub mod authsig;
pub mod client;
pub mod cookies;
pub mod digest;
pub mod dns;
pub mod realtime;
pub mod settings;
pub mod sigv4;
pub mod stream;
pub mod tls;

pub use client::execute;
