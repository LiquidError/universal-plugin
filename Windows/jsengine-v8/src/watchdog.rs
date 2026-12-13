// V8 platform initialization, generation-tokenized watchdog thread (TOCTOU-free),
// and shared TryCatch/script helpers.

use std::os::raw::c_void;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, Once};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use crate::types::{JSE_LIMIT_BLOCK, JSE_MAX_ARRAY_BYTES, JSE_V8_HEAP_ROOM, JSE_V8_MAX_HEAP_BYTES};

static V8_INIT: Once = Once::new();
static START_TIME: Once = Once::new();
static mut EPOCH: Option<Instant> = None;

pub fn ensure_v8_initialized() {
    V8_INIT.call_once(|| {
        // This pass also drops a loop's interrupt check when a short loop inlined into it has none
        // (seen with `for (;;) new Array(1000).fill(1.5)`): nothing can stop that loop any more.
        v8::V8::set_flags_from_string("--no-turboshaft-loop-unrolling");
        let platform = v8::new_default_platform(0, false).make_shared();
        v8::V8::initialize_platform(platform);
        v8::V8::initialize();
    });
    START_TIME.call_once(|| unsafe {
        EPOCH = Some(Instant::now());
    });
}

#[inline]
pub fn now_nanos() -> u64 {
    START_TIME.call_once(|| unsafe {
        EPOCH = Some(Instant::now());
    });
    unsafe { EPOCH.unwrap().elapsed().as_nanos() as u64 }
}

// Monotonic generation encoding:
//   active_gen == 0  => idle (disarmed)
//   active_gen > 0   => armed with token `active_gen`
// The watchdog thread validates `active_gen == g` under `handle` lock before calling
// `terminate_execution()`, and uses CAS `compare_exchange(g, 0)` so it can NEVER disarm
// a newly armed call or terminate the next innocent block.
pub struct WatchdogShared {
    pub stop: AtomicBool,
    next_gen: AtomicU64,
    active_gen: AtomicU64,
    deadline_ns: AtomicU64,
    fired_gen: AtomicU64,
    handle: Mutex<Option<v8::IsolateHandle>>,
    /// Set when the script filled the heap: V8's original limit, to go back to. While it stays set
    /// (what the script left behind can't be freed) the context has to go.
    pub heap_full: AtomicUsize,
}

impl WatchdogShared {
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            stop: AtomicBool::new(false),
            next_gen: AtomicU64::new(1),
            active_gen: AtomicU64::new(0),
            deadline_ns: AtomicU64::new(0),
            fired_gen: AtomicU64::new(0),
            handle: Mutex::new(None),
            heap_full: AtomicUsize::new(0),
        })
    }

    pub fn arm(&self, limit_secs: f64) -> u64 {
        let gen = self.next_gen.fetch_add(1, Ordering::Relaxed);
        let limit_ns = (limit_secs * 1_000_000_000.0) as u64;
        self.deadline_ns
            .store(now_nanos().saturating_add(limit_ns), Ordering::Release);
        self.active_gen.store(gen, Ordering::Release);
        gen
    }

    pub fn disarm(&self, gen: u64) -> bool {
        if self
            .active_gen
            .compare_exchange(gen, 0, Ordering::AcqRel, Ordering::Relaxed)
            .is_ok()
        {
            // Fast path: disarmed before watchdog claimed this generation (lock-free).
            return false;
        }
        // Watchdog claimed this generation and is calling (or just called) terminate_execution().
        // Wait for `handle` lock so terminate_execution() finishes before caller cancels it.
        let _guard = self.handle.lock();
        self.fired_gen.load(Ordering::Acquire) == gen
    }

    pub fn set_handle(&self, h: Option<v8::IsolateHandle>) {
        if let Ok(mut guard) = self.handle.lock() {
            self.active_gen.store(0, Ordering::Release);
            *guard = h;
        }
    }
}

/// V8 is about to run out of heap, which would end the process: stop the script instead, with room
/// to allocate until it gets there. Called by V8 on the worker thread, with the engine's WatchdogShared.
pub unsafe extern "C" fn near_heap_limit(data: *mut c_void, current: usize, initial: usize) -> usize {
    let shared = &*(data as *const WatchdogShared);
    shared.heap_full.store(initial, Ordering::Relaxed);
    if let Ok(guard) = shared.handle.lock() {
        if let Some(ref h) = *guard {
            h.terminate_execution();
        }
    }
    current + JSE_V8_HEAP_ROOM
}

/// After the heap filled up and the script was stopped: frees what it left. True if that made enough
/// room to go on, with the old limit back in place.
fn relieve_heap(isolate: &mut v8::Isolate, shared: &WatchdogShared) -> bool {
    isolate.low_memory_notification();
    let limit = shared.heap_full.load(Ordering::Relaxed);
    if isolate.get_heap_statistics().used_heap_size() > limit / 4 * 3 {
        return false;
    }
    isolate.remove_near_heap_limit_callback(near_heap_limit, limit);
    isolate.add_near_heap_limit_callback(near_heap_limit, shared as *const _ as *mut c_void);
    shared.heap_full.store(0, Ordering::Relaxed);
    true
}

/// V8's allocator for typed arrays, with a limit: past it V8 collects garbage, tries again, then throws
/// a RangeError. The handle is the number of bytes in use. Called on any of V8's threads.
pub fn capped_allocator() -> v8::UniqueRef<v8::Allocator> {
    unsafe fn take(used: &AtomicUsize, len: usize, get: impl FnOnce() -> *mut c_void) -> *mut c_void {
        let before = used.fetch_add(len, Ordering::Relaxed);
        // An array of up to 64 bytes starts inside V8's heap, and V8 aborts if it can't move it out.
        let fits = len <= 64 || before.checked_add(len).is_some_and(|n| n <= JSE_MAX_ARRAY_BYTES);
        let p = if fits { get() } else { std::ptr::null_mut() };
        if p.is_null() {
            used.fetch_sub(len, Ordering::Relaxed);
        }
        p
    }
    unsafe extern "C" fn allocate(used: &AtomicUsize, len: usize) -> *mut c_void {
        take(used, len, || libc::calloc(len, 1))
    }
    unsafe extern "C" fn allocate_uninitialized(used: &AtomicUsize, len: usize) -> *mut c_void {
        take(used, len, || libc::malloc(len))
    }
    unsafe extern "C" fn free(used: &AtomicUsize, data: *mut c_void, len: usize) {
        libc::free(data);
        used.fetch_sub(len, Ordering::Relaxed);
    }
    unsafe extern "C" fn drop(used: *const AtomicUsize) {
        std::mem::drop(Box::from_raw(used as *mut AtomicUsize));
    }
    static VTABLE: v8::RustAllocatorVtable<AtomicUsize> =
        v8::RustAllocatorVtable { allocate, allocate_uninitialized, free, drop };
    unsafe { v8::new_rust_allocator(Box::into_raw(Box::new(AtomicUsize::new(0))), &VTABLE) }
}

pub fn spawn_watchdog(shared: Arc<WatchdogShared>) -> JoinHandle<()> {
    thread::Builder::new()
        .name("up-v8-watchdog".into())
        .spawn(move || {
            while !shared.stop.load(Ordering::Relaxed) {
                let gen = shared.active_gen.load(Ordering::Acquire);
                if gen != 0 {
                    let dl = shared.deadline_ns.load(Ordering::Acquire);
                    if now_nanos() >= dl {
                        if let Ok(guard) = shared.handle.lock() {
                            if shared
                                .active_gen
                                .compare_exchange(gen, 0, Ordering::AcqRel, Ordering::Relaxed)
                                .is_ok()
                            {
                                if let Some(ref h) = *guard {
                                    shared.fired_gen.store(gen, Ordering::Release);
                                    h.terminate_execution();
                                }
                            }
                        }
                    }
                    thread::sleep(Duration::from_millis(15));
                } else {
                    thread::sleep(Duration::from_millis(20));
                }
            }
        })
        .expect("failed to spawn watchdog thread")
}

pub fn make_origin<'s>(scope: &mut v8::HandleScope<'s>, url_name: &str) -> v8::ScriptOrigin<'s> {
    let name = v8::String::new(scope, url_name).unwrap();
    v8::ScriptOrigin::new(
        scope,
        name.into(),
        0,
        0,
        false,
        0,
        None,
        false,
        false,
        false,
        None,
    )
}

pub fn compile_script_only<'s>(
    scope: &mut v8::TryCatch<'_, v8::HandleScope<'s>>,
    source: &str,
    url_name: &str,
) -> Option<v8::Local<'s, v8::Script>> {
    let code = v8::String::new(scope, source)?;
    let origin = make_origin(scope, url_name);
    v8::Script::compile(scope, code, Some(&origin))
}

pub fn eval_script<'s>(
    scope: &mut v8::TryCatch<'_, v8::HandleScope<'s>>,
    source: &str,
    url_name: &str,
) -> Option<v8::Local<'s, v8::Value>> {
    let script = compile_script_only(scope, source, url_name)?;
    script.run(scope)
}

pub fn format_trycatch(
    tc: &mut v8::TryCatch<v8::HandleScope>,
    phase: &str,
    suffix: Option<&str>,
) -> String {
    let suf = suffix.unwrap_or("");
    let mut msg_str = tc
        .exception()
        .map(|e| e.to_rust_string_lossy(tc))
        .unwrap_or_default();
    if msg_str.contains("Array buffer allocation failed") {
        msg_str.push_str(&format!(
            " (more than {} MB in typed arrays; Restart empties `state`)",
            JSE_MAX_ARRAY_BYTES >> 20
        ));
    }

    if let Some(m) = tc.message() {
        if msg_str.trim().is_empty() {
            msg_str = m.get(tc).to_rust_string_lossy(tc);
        }
        let url = m
            .get_script_resource_name(tc)
            .map(|u| u.to_rust_string_lossy(tc))
            .unwrap_or_default();
        let valid_url = !url.is_empty() && url != "undefined";
        let line = m.get_line_number(tc).map(|l| l as i32).unwrap_or(-1);
        let col = m.get_start_column() as i32 + 1;
        if msg_str.trim().is_empty() {
            msg_str = "unknown error".to_string();
        }
        if line > 0 && valid_url && col > 0 {
            return format!("{} error ({}:{}:{}): {}{}", phase, url, line, col, msg_str, suf);
        } else if line > 0 && valid_url {
            return format!("{} error ({}:{}): {}{}", phase, url, line, msg_str, suf);
        } else if line > 0 {
            return format!("{} error (line {}): {}{}", phase, line, msg_str, suf);
        }
    }
    if msg_str.trim().is_empty() {
        msg_str = "unknown error".to_string();
    }
    format!("{} error: {}{}", phase, msg_str, suf)
}

pub fn format_watchdog_timeout(phase: &str, suffix: Option<&str>, limit: f64) -> String {
    let suf = suffix.unwrap_or("");
    if limit >= 1.0 {
        format!(
            "{} stopped after {:.0} s \u{2014} an infinite loop in top-level code or init()?{}",
            phase, limit, suf
        )
    } else {
        format!(
            "{} ran for more than {:.0} ms and was stopped \u{2014} an infinite loop?{}",
            phase,
            limit * 1000.0,
            suf
        )
    }
}

/// Runs a V8 operation under the watchdog with unified TryCatch & timeout reporting.
pub fn run_watched<'s, T, F>(
    scope: &mut v8::HandleScope<'s>,
    watchdog: &WatchdogShared,
    limit: f64,
    phase: &str,
    suffix: Option<&str>,
    f: F,
) -> Result<T, String>
where
    F: for<'a> FnOnce(&mut v8::TryCatch<'a, v8::HandleScope<'s>>) -> Option<T>,
{
    let gen = watchdog.arm(limit);
    let tc = &mut v8::TryCatch::new(scope);
    let res = f(tc);
    let fired = watchdog.disarm(gen);
    if watchdog.heap_full.load(Ordering::Relaxed) != 0 {
        return Err(stop_for_heap(tc, watchdog, phase, suffix));
    }
    // Fired with a result in hand: the promise jobs V8 runs after the call were stopped.
    if fired || tc.has_terminated() || tc.is_execution_terminating() {
        tc.cancel_terminate_execution();
        return Err(format_watchdog_timeout(phase, suffix, limit));
    }
    if let Some(val) = res {
        return Ok(val);
    }
    // The exception's toString() may be the patch's code: it gets a limit of its own.
    let gen = watchdog.arm(JSE_LIMIT_BLOCK);
    let msg = format_trycatch(tc, phase, suffix);
    let fired = watchdog.disarm(gen);
    if watchdog.heap_full.load(Ordering::Relaxed) != 0 {
        return Err(stop_for_heap(tc, watchdog, phase, suffix));
    }
    if fired {
        tc.cancel_terminate_execution();
    }
    Err(msg)
}

fn stop_for_heap(isolate: &mut v8::Isolate, watchdog: &WatchdogShared, phase: &str, suffix: Option<&str>) -> String {
    let suf = if relieve_heap(isolate, watchdog) {
        suffix.unwrap_or("")
    } else {
        " \u{2014} muted until the next save"
    };
    isolate.cancel_terminate_execution();
    format!("{} used more than {} MB of memory and was stopped{}", phase, JSE_V8_MAX_HEAP_BYTES >> 20, suf)
}
