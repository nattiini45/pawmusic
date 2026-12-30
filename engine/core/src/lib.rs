//! pawmusic's sound core. One WebAssembly file runs Live in the browser and the
//! render in Python. The interface is plain functions; see `engine/CONTRACT.md`.

#![allow(clippy::needless_range_loop)]

pub mod auto;
pub mod clipmix;
pub mod collide;
pub mod data;
pub mod delay;
pub mod duck;
pub mod graph;
pub mod json;
pub mod key;
pub mod lane;
pub mod math;
pub mod meter;
pub mod pitch;
pub mod repair;
pub mod session;
pub mod stft;
pub mod stretch;
pub mod strings;
pub mod synth;
pub mod tool;
pub mod toolnode;
pub mod tools;
pub mod warp;

#[cfg(any(test, feature = "testkit"))]
pub mod testkit;

mod abi;
mod clipabi;
mod stringsabi;
mod synthabi;
pub use abi::describe;

#[cfg(test)]
pub(crate) mod graph_tests;
