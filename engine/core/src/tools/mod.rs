//! Every tool, one reserved line each. A tool worker edits only its own file.

use crate::tool::Def;

pub mod align;
pub mod amp;
pub mod amp_dsp;
pub mod breath;
pub mod cabinet;
pub mod chop;
pub mod chorus;
pub mod clip;
pub mod comp;
pub mod deess;
pub mod delay;
pub mod dither;
pub mod drive;
pub mod eq;
pub mod filter;
pub mod gate;
pub mod limit;
pub mod low;
pub mod media;
pub mod multiband;
pub mod picture;
pub mod reverb;
pub mod rider;
pub mod ringmod;
pub mod room;
pub mod smooth;
pub mod string_detail;
pub mod strip;
pub mod tape;
pub mod transient;
pub mod trim;
pub mod vocoder;
pub mod width;

pub const ALL: &[&[Def]] = &[
    trim::DEFS,      // paw:trim, the worked example (part A)
    eq::DEFS,        // paw:eq (part C)
    comp::DEFS,      // paw:comp (part C)
    multiband::DEFS, // paw:multiband
    gate::DEFS,      // paw:gate (part C)
    strip::DEFS,     // paw:strip (part C)
    drive::DEFS,     // paw:drive (part B)
    reverb::DEFS,    // paw:reverb (part B)
    delay::DEFS,     // paw:delay (part B)
    limit::DEFS,     // paw:limit (part A)
    room::DEFS,      // paw:room (part F)
    rider::DEFS,     // paw:rider (part E)
    // Reserved for later parts.
    clip::DEFS,
    tape::DEFS,
    dither::DEFS,
    low::DEFS,
    width::DEFS,
    smooth::DEFS,
    deess::DEFS,
    transient::DEFS,
    align::DEFS,
    breath::DEFS,
    chorus::DEFS,
    ringmod::DEFS,
    chop::DEFS,
    filter::DEFS,
    cabinet::DEFS,
    media::DEFS,
    vocoder::DEFS,
    string_detail::DEFS,
    amp::DEFS, // paw:amp, paw:bassamp
];

pub fn all() -> impl Iterator<Item = &'static Def> {
    ALL.iter().flat_map(|defs| defs.iter())
}

/// The newest sound revision. A song or stage without `sound` is revision 1.
pub const SOUND: u32 = 3;

/// (tool, version, the revision that brought it). Every version not listed was there in revision 1.
const SINCE: &[(&str, u32, u32)] = &[
    ("paw:comp", 2, 2), ("paw:multiband", 2, 2), ("paw:low", 2, 2), ("paw:width", 2, 2), ("paw:drive", 2, 2), ("paw:limit", 3, 2),
    ("paw:tape", 2, 3), ("paw:filter", 2, 3), ("paw:reverb", 2, 3), ("paw:limit", 4, 3),
];

pub fn since(kind: &str, version: u32) -> u32 {
    SINCE.iter().find(|s| s.0 == kind && s.1 == version).map_or(1, |s| s.2)
}

/// The newest version of a tool.
pub fn latest(kind: &str) -> Option<&'static Def> {
    latest_at(kind, SOUND)
}

/// The newest version of a tool that a sound revision has.
pub fn latest_at(kind: &str, sound: u32) -> Option<&'static Def> {
    all().filter(|d| d.kind == kind && since(d.kind, d.version) <= sound).max_by_key(|d| d.version)
}

pub fn find(kind: &str, version: u32) -> Option<&'static Def> {
    all().find(|d| d.kind == kind && d.version == version)
}
