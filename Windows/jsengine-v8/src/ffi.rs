// Public C ABI exports matching Extension/Sources/JSEngine.h.

#![allow(non_snake_case, clippy::missing_safety_doc)]

use std::os::raw::{c_char, c_void};
use std::ptr;
use std::sync::atomic::{AtomicBool, AtomicPtr, AtomicU32, AtomicU64, AtomicUsize, Ordering};
use std::sync::{mpsc, Mutex, OnceLock};
use std::thread;

use crate::runtime::*;
use crate::types::*;
use crate::watchdog::*;

#[no_mangle]
pub extern "C" fn JSEngineCreate() -> *mut JSEngine {
    ensure_v8_initialized();
    let worker = V8Worker::spawn();
    let watchdog = WatchdogShared::new();
    let watchdog_thread = spawn_watchdog(watchdog.clone());

    let engine = Box::new(JSEngine {
        worker,
        watchdog,
        watchdog_thread: Some(watchdog_thread),
        v8rt: V8Runtime::default(),
        ctx_usable: false,
        process_valid: false,
        needs_rebuild: false,
        muted: false,
        allocated: false,
        ctx_compiles: 0,
        load_recent: AtomicU32::new(0),
        load_peak: AtomicU32::new(0),
        current_source: None,
        runtime_source: None,
        library_source: None,
        library_name: None,
        library_own_error: String::new(),
        library_refused: false,
        media_files_json: None,
        sample_rate: 0.0,
        max_frames: 0,
        in_chans: 0,
        out_chans: 0,
        in_buf: std::array::from_fn(|_| Vec::new()),
        out_buf: std::array::from_fn(|_| Vec::new()),
        midi_buf: Vec::new(),
        midi_count: 0,
        staging_decls: [JSEParamDecl::default(); JSE_MAX_PARAMS],
        decls_open: false,
        staging_values: [0.0; JSE_MAX_PARAMS],
        prev_names: std::array::from_fn(|_| String::new()),
        prev_values: [0.0; JSE_MAX_PARAMS],
        pending: Mutex::new(PendingRequests::default()),
        media_deliveries: Mutex::new(Vec::new()),
        pending_media_files: Mutex::new(None),
        media_writes: AtomicPtr::new(ptr::null_mut()),
        pending_media_writes_count: AtomicUsize::new(0),
        pending_host_reset: AtomicBool::new(false),
        requested_compile: AtomicU64::new(0),
        serial: NEXT_ENGINE_SERIAL.fetch_add(1, Ordering::Relaxed),
        taken_compile: 0,
        completed_compile: AtomicU64::new(0),
        block_taken: TakenRequests::default(),
        result_due: false,
        midi_producer_lock: Mutex::new(()),
        midi_queue: [[0; 4]; JSE_MIDI_QUEUE],
        midi_queue_head: AtomicU32::new(0),
        midi_queue_tail: AtomicU32::new(0),
        param_values: std::array::from_fn(|_| AtomicU32::new(0)),
        transport: [0.0; JSE_TRANSPORT_FIELDS],
        probe_store: Mutex::new(None),
        status: Mutex::new(StatusState::default()),
    });

    Box::into_raw(engine)
}

#[no_mangle]
pub unsafe extern "C" fn JSEngineDestroy(e: *mut JSEngine) {
    if e.is_null() {
        return;
    }
    let mut engine = Box::from_raw(e);
    let raw_ptr = &mut *engine as *mut JSEngine as usize;
    engine.worker.shutdown(raw_ptr);
    engine.watchdog.stop.store(true, Ordering::Release);
    if let Some(t) = engine.watchdog_thread.take() {
        let _ = t.join();
    }
    let mut w = engine.media_writes.swap(ptr::null_mut(), Ordering::AcqRel);
    engine.pending_media_writes_count.store(0, Ordering::Release);
    while !w.is_null() {
        let next = (*w).next;
        JSEngineFreeMediaWrite(w);
        w = next;
    }
}

#[no_mangle]
pub unsafe extern "C" fn JSEngineSetRuntimeSource(e: *mut JSEngine, utf8Runtime: *const c_char) {
    if !e.is_null() {
        (*e).runtime_source = cptr_to_string(utf8Runtime);
    }
}

#[no_mangle]
pub unsafe extern "C" fn JSEngineSetLibrarySource(
    e: *mut JSEngine,
    utf8Source: *const c_char,
    utf8Name: *const c_char,
) {
    if e.is_null() {
        return;
    }
    let source = cptr_to_string(utf8Source).unwrap_or_default();
    let name = cptr_to_string(utf8Name)
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "library.js".to_string());
    let eng = &*e;
    let mut g = eng.pending.lock().unwrap_or_else(|p| p.into_inner());
    let request = number_request(eng);
    g.library = Some(PendingLibrary { source, name, request });
}

// Engine serials start at 1: 0 in LAST_REQUESTS means "none".
static NEXT_ENGINE_SERIAL: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

// How many engines a thread remembers its newest request to: one per plug-in instance it saved to,
// the least recently asked forgotten first (its next lookup gives 0, as for no request).
const LAST_REQUEST_SLOTS: usize = 16;

thread_local! {
    // (engine serial, number) per engine: the newest request this thread made to it, newest first.
    static LAST_REQUESTS: std::cell::Cell<[(u64, u64); LAST_REQUEST_SLOTS]> =
        const { std::cell::Cell::new([(0, 0); LAST_REQUEST_SLOTS]) };
}

/// Under `pending`, with the request in place (nothing reads it before the lock is let go).
fn number_request(e: &JSEngine) -> u64 {
    let n = e.requested_compile.fetch_add(1, Ordering::AcqRel) + 1;
    LAST_REQUESTS.with(|c| {
        let mut slots = c.get();
        // This engine's slot, else the oldest: everything before it moves down one, it goes first.
        let at = slots.iter().position(|s| s.0 == e.serial).unwrap_or(LAST_REQUEST_SLOTS - 1);
        slots.copy_within(0..at, 1);
        slots[0] = (e.serial, n);
        c.set(slots);
    });
    n
}

/// Windows/include/JSEngineWin.h: the number of this thread's newest request to this engine.
#[no_mangle]
pub unsafe extern "C" fn JSEngineLastRequestFromThisThread(e: *mut JSEngine) -> u64 {
    if e.is_null() {
        return 0;
    }
    let serial = (*e).serial;
    LAST_REQUESTS.with(|c| c.get().iter().find(|s| s.0 == serial).map_or(0, |s| s.1))
}

pub const JSE_COMPILE_PENDING: i32 = 0;
pub const JSE_COMPILE_DONE: i32 = 1;
pub const JSE_COMPILE_REPLACED: i32 = 2;
pub const JSE_COMPILE_FORGOTTEN: i32 = 3;

/// Windows/include/JSEngineWin.h: what request `request` came to.
#[no_mangle]
pub unsafe extern "C" fn JSEngineCopyCompileResult(
    e: *mut JSEngine,
    request: u64,
    status: *mut c_char,
    statusCap: usize,
    isError: *mut bool,
    library: *mut c_char,
    libraryCap: usize,
) -> i32 {
    write_cstr_ptr(status, statusCap, "");
    write_cstr_ptr(library, libraryCap, "");
    if !isError.is_null() {
        *isError = false;
    }
    if e.is_null() || request == 0 {
        return JSE_COMPILE_PENDING;
    }
    let st = (*e).status.lock().unwrap_or_else(|p| p.into_inner());
    if request > st.results_last {
        return JSE_COMPILE_PENDING;
    }
    for r in st.results.iter() {
        let t = &r.taken;
        if t.first <= request && request <= t.last {
            write_cstr_ptr(status, statusCap, &r.status);
            write_cstr_ptr(library, libraryCap, &r.library);
            if !isError.is_null() {
                *isError = r.is_error;
            }
            let ran = request == t.source || request == t.library || request == t.reset;
            return if ran { JSE_COMPILE_DONE } else { JSE_COMPILE_REPLACED };
        }
    }
    JSE_COMPILE_FORGOTTEN
}

#[no_mangle]
pub unsafe extern "C" fn JSEngineSetPendingSourceWithDecls(
    e: *mut JSEngine,
    utf8Source: *const c_char,
    decls: *const JSEParamDecl,
) {
    if e.is_null() {
        return;
    }
    let source = cptr_to_string(utf8Source).unwrap_or_default();
    let decls_arr = if decls.is_null() {
        None
    } else {
        let mut arr = [JSEParamDecl::default(); JSE_MAX_PARAMS];
        ptr::copy_nonoverlapping(decls, arr.as_mut_ptr(), JSE_MAX_PARAMS);
        Some(arr)
    };
    let eng = &*e;
    let mut g = eng.pending.lock().unwrap_or_else(|p| p.into_inner());
    let request = number_request(eng);
    g.source = Some(PendingSource { source, decls: decls_arr, request });
}

#[no_mangle]
pub unsafe extern "C" fn JSEngineSetPendingSource(e: *mut JSEngine, utf8Source: *const c_char) {
    JSEngineSetPendingSourceWithDecls(e, utf8Source, ptr::null());
}

#[no_mangle]
pub unsafe extern "C" fn JSEngineSetPendingSourceResettingParams(
    e: *mut JSEngine,
    utf8Source: *const c_char,
) {
    let none = [JSEParamDecl::default(); JSE_MAX_PARAMS];
    JSEngineSetPendingSourceWithDecls(e, utf8Source, none.as_ptr());
}

/// Render thread, before JSEngineProcess: the host's transport at the start of this block.
#[no_mangle]
pub unsafe extern "C" fn JSEngineSetTransport(
    e: *mut JSEngine,
    playing: bool,
    bpm: f64,
    quarter_notes: f64,
    loop_start: f64,
    loop_end: f64,
) {
    if !e.is_null() {
        let calls = (*e).transport[0] + 1.0;
        (*e).transport = [calls, if playing { 1.0 } else { 0.0 }, bpm, quarter_notes, loop_start, loop_end];
    }
}

#[no_mangle]
pub unsafe extern "C" fn JSEngineSetParamValue(e: *mut JSEngine, index: u32, value: f32) {
    if !e.is_null() && (index as usize) < JSE_MAX_PARAMS {
        store_f32(&(*e).param_values[index as usize], value);
    }
}

#[no_mangle]
pub unsafe extern "C" fn JSEngineGetParamValue(e: *mut JSEngine, index: u32) -> f32 {
    if e.is_null() || (index as usize) >= JSE_MAX_PARAMS {
        return 0.0;
    }
    load_f32(&(*e).param_values[index as usize])
}

#[no_mangle]
pub unsafe extern "C" fn JSEngineCopyParamValues(e: *mut JSEngine, out: *mut f32) {
    if e.is_null() || out.is_null() {
        return;
    }
    for i in 0..JSE_MAX_PARAMS {
        *out.add(i) = load_f32(&(*e).param_values[i]);
    }
}

#[no_mangle]
pub unsafe extern "C" fn JSEngineCopyProbeValues(e: *mut JSEngine, out: *mut f32) {
    if e.is_null() || out.is_null() {
        return;
    }
    let store = (*e).probe_store.lock().ok().and_then(|g| g.clone());
    if let Some(bs) = store {
        if let Some(p) = bs.data() {
            // The patch may be writing these right now. Each is a number of its own for the UI, so
            // relaxed reads of the live store do (as on macOS) and the worker pays nothing.
            let live = std::slice::from_raw_parts(p.as_ptr() as *const AtomicU32, JSE_MAX_PROBES);
            for (i, v) in live.iter().enumerate() {
                *out.add(i) = load_f32(v);
            }
            return;
        }
    }
    ptr::write_bytes(out, 0, JSE_MAX_PROBES);
}

#[no_mangle]
pub unsafe extern "C" fn JSEngineCopyMediaRequests(
    e: *mut JSEngine,
    out: *mut [c_char; JSE_MEDIA_NAME_MAX],
    cap: u32,
) -> u32 {
    if e.is_null() || out.is_null() || cap == 0 {
        return 0;
    }
    let mut st = match (*e).status.lock() {
        Ok(g) => g,
        Err(_) => return 0,
    };
    let n = st.media_requests.len().min(cap as usize);
    // The rest stays for the next call: the patch asks for a file only once.
    for (i, name) in st.media_requests.drain(..n).enumerate() {
        write_cstr_buf(&mut *out.add(i), &name);
    }
    n as u32
}

#[no_mangle]
pub unsafe extern "C" fn JSEngineDeliverMedia(
    e: *mut JSEngine,
    name: *const c_char,
    channels: u32,
    frames: u32,
    sampleRate: f64,
    data: *const *const f32,
    error: *const c_char,
) {
    if e.is_null() {
        return;
    }
    let name_s = cptr_to_string(name).unwrap_or_default();
    let err_s = cptr_to_string(error).unwrap_or_default();
    let ch = if !err_s.is_empty() {
        0
    } else {
        channels.min(JSE_MEDIA_MAX_CHANNELS as u32)
    };
    let mut chan_vecs = Vec::with_capacity(ch as usize);
    for c in 0..(ch as usize) {
        let mut v = vec![0.0f32; frames as usize];
        if !data.is_null() {
            let src = *data.add(c);
            if !src.is_null() && frames > 0 {
                ptr::copy_nonoverlapping(src, v.as_mut_ptr(), frames as usize);
            }
        }
        chan_vecs.push(v);
    }
    if let Ok(mut q) = (*e).media_deliveries.lock() {
        q.push(MediaDelivery {
            name: name_s,
            error: err_s,
            channels: ch,
            frames,
            sample_rate: sampleRate,
            data: chan_vecs,
        });
    }
}

#[no_mangle]
pub unsafe extern "C" fn JSEngineSetMediaFiles(e: *mut JSEngine, json: *const c_char) {
    if e.is_null() {
        return;
    }
    let s = cptr_to_string(json).unwrap_or_else(|| "[]".to_string());
    if let Ok(mut g) = (*e).pending_media_files.lock() {
        *g = Some(s);
    }
}

#[no_mangle]
pub unsafe extern "C" fn JSEngineTakeMediaWrites(e: *mut JSEngine) -> *mut JSEMediaWrite {
    if e.is_null() {
        return ptr::null_mut();
    }
    let list = (*e).media_writes.swap(ptr::null_mut(), Ordering::AcqRel);
    // Only these: the patch may be adding one right now.
    let (mut n, mut w) = (0, list);
    while !w.is_null() {
        n += 1;
        w = (*w).next;
    }
    (*e).pending_media_writes_count.fetch_sub(n, Ordering::AcqRel);
    list
}

#[no_mangle]
pub unsafe extern "C" fn JSEngineFreeMediaWrite(w: *mut JSEMediaWrite) {
    if w.is_null() {
        return;
    }
    for c in 0..JSE_MEDIA_MAX_CHANNELS {
        if !(*w).data[c].is_null() {
            libc::free((*w).data[c] as *mut c_void);
            (*w).data[c] = ptr::null_mut();
        }
    }
    libc::free(w as *mut c_void);
}

#[no_mangle]
pub unsafe extern "C" fn JSEngineCopyParamDecls(
    e: *mut JSEngine,
    out: *mut JSEParamDecl,
    valuesChanged: *mut bool,
) -> bool {
    if e.is_null() {
        return false;
    }
    let mut st = match (*e).status.lock() {
        Ok(g) => g,
        Err(_) => return false,
    };
    if !st.decls_dirty {
        return false;
    }
    if !out.is_null() {
        ptr::copy_nonoverlapping(st.published_decls.as_ptr(), out, JSE_MAX_PARAMS);
    }
    if !valuesChanged.is_null() {
        *valuesChanged = st.decls_values_changed;
    }
    st.decls_dirty = false;
    st.decls_values_changed = false;
    true
}

#[no_mangle]
pub unsafe extern "C" fn JSEngineRequestReset(e: *mut JSEngine) {
    if !e.is_null() {
        let eng = &*e;
        let mut g = eng.pending.lock().unwrap_or_else(|p| p.into_inner());
        g.reset = number_request(eng);
    }
}

/// Windows/include/JSEngineWin.h: which request a status answers.
#[no_mangle]
pub unsafe extern "C" fn JSEngineRequestedCompile(e: *mut JSEngine) -> u64 {
    if e.is_null() {
        return 0;
    }
    (*e).requested_compile.load(Ordering::Acquire)
}

#[no_mangle]
pub unsafe extern "C" fn JSEngineCompletedCompile(e: *mut JSEngine) -> u64 {
    if e.is_null() {
        return 0;
    }
    (*e).completed_compile.load(Ordering::Acquire)
}

#[no_mangle]
pub unsafe extern "C" fn JSEngineRequestHostReset(e: *mut JSEngine) {
    if !e.is_null() {
        (*e).pending_host_reset.store(true, Ordering::Release);
    }
}

#[no_mangle]
pub unsafe extern "C" fn JSEngineAllocate(
    e: *mut JSEngine,
    sampleRate: f64,
    maxFrames: u32,
    inChannels: u32,
    outChannels: u32,
) {
    if e.is_null() {
        return;
    }
    let eng = &mut *e;
    eng.teardown_context();

    let mf = maxFrames.max(1);
    let ic = inChannels.min(JSE_MAX_CHANNELS as u32);
    let oc = outChannels.min(JSE_MAX_CHANNELS as u32);

    eng.sample_rate = sampleRate;
    eng.max_frames = mf;
    eng.in_chans = ic;
    eng.out_chans = oc;

    for ch in 0..JSE_MAX_CHANNELS {
        if (ch as u32) < ic {
            eng.in_buf[ch] = vec![0.0f32; mf as usize];
        } else {
            eng.in_buf[ch].clear();
        }
        if (ch as u32) < oc {
            eng.out_buf[ch] = vec![0.0f32; mf as usize];
        } else {
            eng.out_buf[ch].clear();
        }
    }
    eng.midi_buf = vec![0u8; JSE_MIDI_MAX_EVENTS * JSE_MIDI_RECORD_SIZE];
    eng.midi_count = 0;
    eng.allocated = true;
    eng.needs_rebuild = true;
}

#[no_mangle]
pub unsafe extern "C" fn JSEngineDeallocate(e: *mut JSEngine) {
    if e.is_null() {
        return;
    }
    let eng = &mut *e;
    eng.teardown_context();
    for ch in 0..JSE_MAX_CHANNELS {
        eng.in_buf[ch].clear();
        eng.out_buf[ch].clear();
    }
    eng.midi_buf.clear();
    eng.allocated = false;
}

#[no_mangle]
pub unsafe extern "C" fn JSEngineInputChannel(e: *mut JSEngine, channel: u32) -> *mut f32 {
    if e.is_null() || channel >= (*e).in_chans {
        return ptr::null_mut();
    }
    (*e).in_buf[channel as usize].as_mut_ptr()
}

#[no_mangle]
pub unsafe extern "C" fn JSEngineOutputChannel(e: *mut JSEngine, channel: u32) -> *mut f32 {
    if e.is_null() || channel >= (*e).out_chans {
        return ptr::null_mut();
    }
    (*e).out_buf[channel as usize].as_mut_ptr()
}

#[no_mangle]
pub unsafe extern "C" fn JSEngineZeroInputs(e: *mut JSEngine, frames: u32) {
    if e.is_null() {
        return;
    }
    let eng = &mut *e;
    let n = frames.min(eng.max_frames) as usize;
    for ch in 0..(eng.in_chans as usize) {
        eng.in_buf[ch][..n].fill(0.0);
    }
}

#[no_mangle]
pub unsafe extern "C" fn JSEngineZeroOutputs(e: *mut JSEngine, frames: u32) {
    if e.is_null() {
        return;
    }
    let eng = &mut *e;
    let n = frames.min(eng.max_frames) as usize;
    for ch in 0..(eng.out_chans as usize) {
        eng.out_buf[ch][..n].fill(0.0);
    }
}

#[no_mangle]
pub unsafe extern "C" fn JSEngineClearMIDI(e: *mut JSEngine) {
    if !e.is_null() {
        (*e).midi_count = 0;
    }
}

#[no_mangle]
pub unsafe extern "C" fn JSEngineQueueMIDI(e: *mut JSEngine, data: *const u8, length: u32) {
    JSEngineTryQueueMIDI(e, data, length);
}

/// Windows/include/JSEngineWin.h: false when the event got no place.
#[no_mangle]
pub unsafe extern "C" fn JSEngineTryQueueMIDI(e: *mut JSEngine, data: *const u8, length: u32) -> bool {
    if e.is_null() || data.is_null() || length == 0 || length > 3 {
        return false;
    }
    let eng = &mut *e;
    // Serialize multiple producers (UI keyboard + ControlServer MCP) without blocking render thread
    let _guard = match eng.midi_producer_lock.lock() {
        Ok(g) => g,
        Err(_) => return false,
    };
    let head = eng.midi_queue_head.load(Ordering::Relaxed);
    let tail = eng.midi_queue_tail.load(Ordering::Acquire);
    if head.wrapping_sub(tail) >= JSE_MIDI_QUEUE as u32 {
        return false;
    }
    let slot = (head as usize) % JSE_MIDI_QUEUE;
    eng.midi_queue[slot][0] = length as u8;
    eng.midi_queue[slot][1] = *data;
    eng.midi_queue[slot][2] = if length > 1 { *data.add(1) } else { 0 };
    eng.midi_queue[slot][3] = if length > 2 { *data.add(2) } else { 0 };
    eng.midi_queue_head
        .store(head.wrapping_add(1), Ordering::Release);
    true
}

#[no_mangle]
pub unsafe extern "C" fn JSEngineDrainQueuedMIDI(e: *mut JSEngine) {
    if e.is_null() {
        return;
    }
    let eng = &mut *e;
    let mut tail = eng.midi_queue_tail.load(Ordering::Relaxed);
    let head = eng.midi_queue_head.load(Ordering::Acquire);
    // What doesn't fit in this block stays queued for the next one.
    while tail != head && JSEngineMIDIRoom(e) > 0 {
        let slot = (tail as usize) % JSE_MIDI_QUEUE;
        let len = eng.midi_queue[slot][0] as u32;
        let bytes = [
            eng.midi_queue[slot][1],
            eng.midi_queue[slot][2],
            eng.midi_queue[slot][3],
        ];
        JSEnginePushMIDI(e, 0, bytes.as_ptr(), len);
        tail = tail.wrapping_add(1);
    }
    eng.midi_queue_tail.store(tail, Ordering::Release);
}

/// Windows/include/JSEngineWin.h: how many more events JSEnginePushMIDI takes.
#[no_mangle]
pub unsafe extern "C" fn JSEngineMIDIRoom(e: *mut JSEngine) -> u32 {
    if e.is_null() {
        return 0;
    }
    let eng = &*e;
    ((eng.midi_buf.len() / JSE_MIDI_RECORD_SIZE) as u32).saturating_sub(eng.midi_count)
}

#[no_mangle]
pub unsafe extern "C" fn JSEnginePushMIDI(
    e: *mut JSEngine,
    frameOffset: u32,
    data: *const u8,
    length: u32,
) {
    if e.is_null() || data.is_null() || length == 0 || length > 3 {
        return;
    }
    let eng = &mut *e;
    let idx = eng.midi_count as usize;
    if (idx + 1) * JSE_MIDI_RECORD_SIZE > eng.midi_buf.len() {
        return;
    }
    let o = idx * JSE_MIDI_RECORD_SIZE;
    eng.midi_buf[o] = (frameOffset & 0xFF) as u8;
    eng.midi_buf[o + 1] = ((frameOffset >> 8) & 0xFF) as u8;
    eng.midi_buf[o + 2] = length as u8;
    eng.midi_buf[o + 3] = *data;
    eng.midi_buf[o + 4] = if length > 1 { *data.add(1) } else { 0 };
    eng.midi_buf[o + 5] = if length > 2 { *data.add(2) } else { 0 };
    eng.midi_buf[o + 6] = 0;
    eng.midi_buf[o + 7] = 0;
    eng.midi_count += 1;
}

#[no_mangle]
pub unsafe extern "C" fn JSEngineProcess(e: *mut JSEngine, frames: u32) -> bool {
    if e.is_null() {
        return false;
    }
    (*e).process_block(frames)
}

#[no_mangle]
pub extern "C" fn JSEngineWatchdogAvailable() -> bool {
    true
}

#[no_mangle]
pub unsafe extern "C" fn JSEngineGetLoad(e: *mut JSEngine, recent: *mut f32, peak: *mut f32) {
    if e.is_null() {
        return;
    }
    if !recent.is_null() {
        *recent = load_f32(&(*e).load_recent);
    }
    if !peak.is_null() {
        *peak = load_f32(&(*e).load_peak);
    }
}

#[no_mangle]
pub unsafe extern "C" fn JSEngineCopyStatus(
    e: *mut JSEngine,
    status: *mut c_char,
    statusCap: usize,
    isError: *mut bool,
    library: *mut c_char,
    libraryCap: usize,
    log: *mut c_char,
    logCap: usize,
) -> bool {
    write_cstr_ptr(log, logCap, "");
    write_cstr_ptr(status, statusCap, "");
    write_cstr_ptr(library, libraryCap, "");
    if e.is_null() {
        return false;
    }
    let mut st = match (*e).status.lock() {
        Ok(g) => g,
        Err(_) => return false,
    };
    if !st.dirty {
        return false;
    }
    st.dirty = false;
    write_cstr_ptr(status, statusCap, &st.status_text);
    if !isError.is_null() {
        *isError = st.is_error;
    }
    write_cstr_ptr(library, libraryCap, &st.library_text);
    if !st.log_text.is_empty() {
        write_cstr_ptr(log, logCap, &st.log_text);
        st.log_text.clear();
    }
    true
}

#[no_mangle]
pub unsafe extern "C" fn JSEngineRepublishStatus(e: *mut JSEngine) {
    if e.is_null() {
        return;
    }
    if let Ok(mut st) = (*e).status.lock() {
        st.dirty = true;
    }
}

// Dedicated single OS thread owning the syntax-check V8 isolate so calls from
// UI, ControlServer, and AISession threads never cross OS threads on a V8 isolate.
struct CheckReq {
    text: String,
    url: String,
    as_patch: bool,
    reply: mpsc::SyncSender<(bool, String)>,
}

struct CheckWorker {
    tx: Mutex<mpsc::Sender<CheckReq>>,
}

impl CheckWorker {
    fn spawn() -> Self {
        let (tx, rx) = mpsc::channel::<CheckReq>();
        thread::Builder::new()
            .name("up-v8-check".into())
            .stack_size(2 * 1024 * 1024)
            .spawn(move || {
                ensure_v8_initialized();
                let params = v8::CreateParams::default().heap_limits(0, 64 * 1024 * 1024);
                let mut isolate = v8::Isolate::new(params);
                let ctx_g = {
                    let scope = &mut v8::HandleScope::new(&mut isolate);
                    let ctx = v8::Context::new(scope, Default::default());
                    v8::Global::new(scope, ctx)
                };
                while let Ok(req) = rx.recv() {
                    let scope = &mut v8::HandleScope::new(&mut isolate);
                    let ctx = v8::Local::new(scope, &ctx_g);
                    let scope = &mut v8::ContextScope::new(scope, ctx);
                    let tc = &mut v8::TryCatch::new(scope);
                    let compiled = compile_script_only(tc, &req.text, &req.url).is_some();
                    let err_msg = if compiled {
                        String::new()
                    } else {
                        format_trycatch(
                            tc,
                            if req.as_patch { "compile" } else { "library" },
                            Some(if req.as_patch {
                                " \u{2014} previous version still running"
                            } else {
                                " \u{2014} the previous library is still running"
                            }),
                        )
                    };
                    let _ = req.reply.send((compiled, err_msg));
                }
                drop(ctx_g);
                drop(isolate);
            })
            .expect("failed to spawn up-v8-check thread");
        Self { tx: Mutex::new(tx) }
    }
}

static CHECK_WORKER: OnceLock<CheckWorker> = OnceLock::new();

#[no_mangle]
pub unsafe extern "C" fn JSEngineCheckSyntax(
    source: *const c_char,
    asPatch: bool,
    urlName: *const c_char,
    err: *mut c_char,
    errCap: usize,
) -> bool {
    write_cstr_ptr(err, errCap, "");
    let src = match cptr_to_string(source) {
        Some(s) => s,
        None => return true,
    };
    let url = cptr_to_string(urlName)
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| {
            if asPatch {
                "dsp.js".to_string()
            } else {
                "library.js".to_string()
            }
        });
    let text = if asPatch {
        format!("{}{}{}", JSE_WRAP_PREFIX, src, JSE_WRAP_SUFFIX)
    } else {
        src
    };

    ensure_v8_initialized();
    let worker = CHECK_WORKER.get_or_init(CheckWorker::spawn);
    let (reply_tx, reply_rx) = mpsc::sync_channel(1);
    let sent = worker
        .tx
        .lock()
        .ok()
        .and_then(|tx| {
            tx.send(CheckReq {
                text,
                url,
                as_patch: asPatch,
                reply: reply_tx,
            })
            .ok()
        })
        .is_some();
    if !sent {
        return true;
    }
    match reply_rx.recv() {
        Ok((ok, msg)) => {
            if !ok {
                write_cstr_ptr(err, errCap, &msg);
            }
            ok
        }
        Err(_) => true,
    }
}
