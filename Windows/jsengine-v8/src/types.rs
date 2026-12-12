// Shared C ABI types, constants, and low-level helpers matching Extension/Sources/JSEngine.h.

#![allow(non_camel_case_types, non_snake_case)]

use std::ffi::CStr;
use std::os::raw::c_char;
use std::ptr;
use std::sync::atomic::{AtomicU32, Ordering};

pub const JSE_MAX_CHANNELS: usize = 8;
pub const JSE_MIDI_MAX_EVENTS: usize = 256;
pub const JSE_MIDI_RECORD_SIZE: usize = 8;
#[allow(dead_code)]
pub const JSE_STATUS_CAP: usize = 2048;
pub const JSE_LOG_CAP: usize = 4096;
pub const JSE_MAX_PARAMS: usize = 64;
pub const JSE_TRANSPORT_FIELDS: usize = 6; // calls so far, playing, tempo, position, loop start, loop end
pub const JSE_MAX_PROBES: usize = 65536;
pub const JSE_PARAM_NAME_MAX: usize = 48;
pub const JSE_PARAM_UNIT_MAX: usize = 16;
pub const JSE_PARAM_CHOICES_MAX: usize = 256;
pub const JSE_MEDIA_NAME_MAX: usize = 128;
pub const JSE_MEDIA_MAX_CHANNELS: usize = 8;
pub const JSE_MEDIA_MAX_REQUESTS: usize = 32;
pub const JSE_MEDIA_MAX_PENDING_WRITES: usize = 16;
pub const JSE_MIDI_QUEUE: usize = 64;

pub const JSE_LIMIT_COMPILE: f64 = 5.0;
pub const JSE_LIMIT_BLOCK: f64 = 0.25;
pub const JSE_V8_MAX_HEAP_BYTES: usize = 256 * 1024 * 1024;
// Room above that for what is under way when the heap fills up: V8 aborts if one array (up to 1 GB,
// twice while it grows) doesn't fit.
pub const JSE_V8_HEAP_ROOM: usize = 4 * 1024 * 1024 * 1024;
// Typed arrays live outside V8's heap: their own limit, per context.
pub const JSE_MAX_ARRAY_BYTES: usize = 1024 * 1024 * 1024;

pub const JSE_WRAP_PREFIX: &str = "(function(){__rt.begin();";
pub const JSE_WRAP_SUFFIX: &str = "\n;return __rt.collect({init:typeof init==='function'?init:undefined,process:typeof process==='function'?process:undefined,processBlock:typeof processBlock==='function'?processBlock:undefined,onMidi:typeof onMidi==='function'?onMidi:undefined,reset:typeof reset==='function'?reset:undefined});})()";

// Evaluated before a save compiles: a function that puts the running version back if the save fails,
// or null when the runtime has no keep().
pub const JSE_KEEP: &str = "typeof __rt.keep==='function'?__rt.keep():null";

pub const FALLBACK_RUNTIME: &str = concat!(
    "var state = {};",
    "var __rt = {",
    "  compileCount: 0, hooks: null,",
    "  begin: function () { this.compileCount++; },",
    "  collect: function (h) {",
    "    var p = h.processBlock || h.process;",
    "    if (typeof p !== 'function') throw new Error('define a global function processBlock(inputs, outputs, frames, midi, midiCount) (no runtime loaded)');",
    "    this.hooks = { init: h.init, process: p, reset: h.reset }; return this.hooks;",
    "  },",
    "  onHostReset: function () { if (this.hooks && typeof this.hooks.reset === 'function') this.hooks.reset(); }",
    "};"
);

#[repr(C)]
#[derive(Clone, Copy)]
pub struct JSEParamDecl {
    pub used: bool,
    pub name: [c_char; JSE_PARAM_NAME_MAX],
    pub min: f32,
    pub max: f32,
    pub def: f32,
    pub step: f32,
    pub curve: u8,
    pub unit: [c_char; JSE_PARAM_UNIT_MAX],
    pub choices: [c_char; JSE_PARAM_CHOICES_MAX],
}

impl Default for JSEParamDecl {
    fn default() -> Self {
        Self {
            used: false,
            name: [0; JSE_PARAM_NAME_MAX],
            min: 0.0,
            max: 1.0,
            def: 0.0,
            step: 0.0,
            curve: 0,
            unit: [0; JSE_PARAM_UNIT_MAX],
            choices: [0; JSE_PARAM_CHOICES_MAX],
        }
    }
}

#[repr(C)]
pub struct JSEMediaWrite {
    pub next: *mut JSEMediaWrite,
    pub name: [c_char; JSE_MEDIA_NAME_MAX],
    pub channels: u32,
    pub frames: u32,
    pub sampleRate: f64,
    pub data: [*mut f32; JSE_MEDIA_MAX_CHANNELS],
}

pub fn write_cstr_buf(dst: &mut [c_char], s: &str) {
    unsafe { write_cstr_ptr(dst.as_mut_ptr(), dst.len(), s) }
}

pub unsafe fn write_cstr_ptr(dst: *mut c_char, cap: usize, s: &str) {
    if dst.is_null() || cap == 0 {
        return;
    }
    // Cut after a whole character: what reads these expects UTF-8.
    let mut n = s.len().min(cap - 1);
    while !s.is_char_boundary(n) {
        n -= 1;
    }
    ptr::copy_nonoverlapping(s.as_ptr() as *const c_char, dst, n);
    *dst.add(n) = 0;
}

pub fn cstr_buf_to_str(buf: &[c_char]) -> &str {
    let len = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
    let bytes: &[u8] = unsafe { std::slice::from_raw_parts(buf.as_ptr() as *const u8, len) };
    std::str::from_utf8(bytes).unwrap_or("")
}

pub unsafe fn cptr_to_string(p: *const c_char) -> Option<String> {
    if p.is_null() {
        None
    } else {
        Some(CStr::from_ptr(p).to_string_lossy().into_owned())
    }
}

#[inline]
pub fn load_f32(a: &AtomicU32) -> f32 {
    f32::from_bits(a.load(Ordering::Relaxed))
}

#[inline]
pub fn store_f32(a: &AtomicU32, v: f32) {
    a.store(v.to_bits(), Ordering::Relaxed);
}
