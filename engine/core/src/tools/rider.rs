//! `paw:rider`: reserved. Keeps a track at a target against the rest. Owner: part E.
//!
//! Replace this stub with the tool. Keep the `DEFS` name: `tools/mod.rs` lists it.

use crate::tool::{Auto, Def, Io, Params, Status, Tool};

struct Stub;

impl Tool for Stub {
    fn reset(&mut self) {}
    fn process(&mut self, _io: &mut Io) {}
}

fn make(_params: &Params) -> Box<dyn Tool> {
    Box::new(Stub)
}

pub const DEFS: &[Def] = &[Def {
    kind: "paw:rider",
    version: 1,
    label: "Level rider",
    status: Status::Stub,
    controls: &[],
    groups: &[],
    key: true,
    meters: &[],
    auto: Auto::NONE,
    make,
}];
