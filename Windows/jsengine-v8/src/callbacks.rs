// Native JS callbacks exposed on the global object: log, __declareParam, __mediaRequest, __mediaWrite.

use std::sync::atomic::Ordering;

use crate::ffi::JSEngineFreeMediaWrite;
use crate::runtime::JSEngine;
use crate::types::*;

unsafe fn engine_from_args<'a>(args: &v8::FunctionCallbackArguments) -> Option<&'a mut JSEngine> {
    let ext = v8::Local::<v8::External>::try_from(args.data()).ok()?;
    let ptr = ext.value() as *mut JSEngine;
    if ptr.is_null() {
        None
    } else {
        Some(&mut *ptr)
    }
}

pub fn throw_error(scope: &mut v8::HandleScope, msg: &str) {
    let s = v8::String::new(scope, msg).unwrap();
    let err = v8::Exception::error(scope, s);
    scope.throw_exception(err);
}

// An argument as text or a number, which may run the patch's toString() / valueOf(). None once the
// watchdog has stopped the script: it fires once per call, so anything more the patch runs from
// here would have no limit. The callback returns and V8 unwinds the rest.
fn arg_string(scope: &mut v8::HandleScope, v: v8::Local<v8::Value>) -> Option<String> {
    let s = v.to_rust_string_lossy(scope);
    (!scope.is_execution_terminating()).then_some(s)
}

fn arg_number(scope: &mut v8::HandleScope, v: v8::Local<v8::Value>, or: f64) -> Option<f64> {
    let n = v.number_value(scope).unwrap_or(or);
    (!scope.is_execution_terminating()).then_some(n)
}

pub fn cb_log(
    scope: &mut v8::HandleScope,
    args: v8::FunctionCallbackArguments,
    _rv: v8::ReturnValue,
) {
    let e = match unsafe { engine_from_args(&args) } {
        Some(e) => e,
        None => return,
    };
    let mut line = String::new();
    for i in 0..args.length() {
        if i > 0 {
            line.push(' ');
        }
        let Some(part) = arg_string(scope, args.get(i)) else { return };
        let remaining = 511usize.saturating_sub(line.len());
        if remaining == 0 {
            break;
        }
        if part.len() <= remaining {
            line.push_str(&part);
        } else {
            let mut end = remaining;
            while end > 0 && !part.is_char_boundary(end) {
                end -= 1;
            }
            line.push_str(&part[..end]);
        }
    }
    e.log_append(&line);
}

pub fn cb_declare_param(
    scope: &mut v8::HandleScope,
    args: v8::FunctionCallbackArguments,
    _rv: v8::ReturnValue,
) {
    let e = match unsafe { engine_from_args(&args) } {
        Some(e) => e,
        None => return,
    };
    if !e.decls_open {
        throw_error(
            scope,
            "param() must be called at top level or in init(), not in process()",
        );
        return;
    }
    if args.length() < 5 {
        throw_error(scope, "param(): internal error (bad declaration)");
        return;
    }
    let Some(idx_f) = arg_number(scope, args.get(0), -1.0) else { return };
    if !(idx_f >= 0.0 && idx_f < JSE_MAX_PARAMS as f64) {
        throw_error(
            scope,
            &format!("param(): too many parameters (max {})", JSE_MAX_PARAMS),
        );
        return;
    }
    let idx = idx_f as usize;
    let mut d = JSEParamDecl::default();
    d.used = true;
    let Some(name) = arg_string(scope, args.get(1)) else { return };
    if name.is_empty() {
        write_cstr_buf(&mut d.name, &format!("Param {}", idx + 1));
    } else {
        write_cstr_buf(&mut d.name, &name);
    }
    let Some(min) = arg_number(scope, args.get(2), 0.0) else { return };
    let Some(max) = arg_number(scope, args.get(3), 1.0) else { return };
    let Some(def) = arg_number(scope, args.get(4), min) else { return };
    // Text that isn't a number gets past the runtime's own check ("a" < "b").
    if min.is_nan() || max.is_nan() || def.is_nan() {
        throw_error(scope, &format!("param('{}'): min, max and default must be numbers", name));
        return;
    }
    d.min = min as f32;
    d.max = max as f32;
    d.def = def as f32;
    if args.length() > 5 && args.get(5).is_string() {
        write_cstr_buf(&mut d.unit, &args.get(5).to_rust_string_lossy(scope));
    }
    if args.length() > 6 && args.get(6).is_number() {
        d.curve = args.get(6).number_value(scope).unwrap_or(0.0) as u8;
    }
    if args.length() > 7 && args.get(7).is_number() {
        d.step = args.get(7).number_value(scope).unwrap_or(0.0) as f32;
    }
    if args.length() > 8 && args.get(8).is_string() {
        write_cstr_buf(&mut d.choices, &args.get(8).to_rust_string_lossy(scope));
    }
    if !(d.min < d.max) {
        d.max = d.min + 1.0;
    }
    if d.def < d.min {
        d.def = d.min;
    }
    if d.def > d.max {
        d.def = d.max;
    }
    if d.step < 0.0 {
        d.step = 0.0;
    }
    e.staging_decls[idx] = d;
    e.apply_param_rule(idx, &d);
}

pub fn cb_media_request(
    scope: &mut v8::HandleScope,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let e = match unsafe { engine_from_args(&args) } {
        Some(e) => e,
        None => return,
    };
    if args.length() < 1 {
        return;
    }
    let Some(name) = arg_string(scope, args.get(0)) else { return };
    if let Ok(mut st) = e.status.lock() {
        // runtime.js asks once per name. A cap all the same, for a patch that makes up names in a loop:
        // the list is scanned under the status lock and the host queues a decode for each. false = not
        // queued (runtime.js says so and asks again later); a name already waiting counts as queued.
        let queued = st.media_requests.iter().any(|s| s == &name);
        let admitted = queued || st.media_requests.len() < 1024;
        if !queued && admitted {
            st.media_requests.push(name);
        }
        rv.set_bool(admitted);
    }
}

pub fn cb_media_write(
    scope: &mut v8::HandleScope,
    args: v8::FunctionCallbackArguments,
    _rv: v8::ReturnValue,
) {
    let e = match unsafe { engine_from_args(&args) } {
        Some(e) => e,
        None => return,
    };
    // A full queue is refused before anything runs the patch's own code (a name's toString, a channel getter).
    // The same check after those steps (below) catches a getter that filled the last slot itself.
    if e.pending_media_writes_count.load(Ordering::Acquire) >= JSE_MEDIA_MAX_PENDING_WRITES {
        throw_error(scope, "media.write(): too many pending writes");
        return;
    }
    if args.length() < 3 || !args.get(1).is_object() {
        throw_error(scope, "media.write(name, [channels], { sampleRate })");
        return;
    }
    let Some(name) = arg_string(scope, args.get(0)) else { return };
    let Some(sample_rate) = arg_number(scope, args.get(2), 48000.0) else { return };
    let arr = match v8::Local::<v8::Object>::try_from(args.get(1)) {
        Ok(o) => o,
        Err(_) => {
            throw_error(scope, "media.write(name, [channels], { sampleRate })");
            return;
        }
    };
    let k_len = v8::String::new(scope, "length").unwrap();
    let n = arr
        .get(scope, k_len.into())
        .and_then(|v| v.number_value(scope))
        .unwrap_or(0.0) as u32;
    if scope.is_execution_terminating() {
        return;
    }
    if n < 1 || n > JSE_MEDIA_MAX_CHANNELS as u32 {
        throw_error(scope, "media.write(): 1 to 8 channels");
        return;
    }

    // Validate types and total sample cap BEFORE allocating any native buffers
    let mut arrays = Vec::with_capacity(n as usize);
    let mut min_frames: u32 = u32::MAX;
    for c in 0..n {
        let v = arr.get_index(scope, c);
        if scope.is_execution_terminating() {
            return;
        }
        let ta = match v.and_then(|val| v8::Local::<v8::Float32Array>::try_from(val).ok()) {
            Some(t) => t,
            None => {
                throw_error(scope, "media.write(): channels must be Float32Arrays");
                return;
            }
        };
        let frames = (ta.byte_length() / 4) as u32;
        if frames < min_frames {
            min_frames = frames;
        }
        arrays.push(ta);
    }
    // After the last step that can run the patch (a getter above may have written one itself), and
    // nothing runs it from here to the count: only the host taking writes changes it meanwhile.
    if e.pending_media_writes_count.load(Ordering::Acquire) >= JSE_MEDIA_MAX_PENDING_WRITES {
        throw_error(scope, "media.write(): too many pending writes");
        return;
    }

    if min_frames == 0 || (min_frames as u64) * (n as u64) > 64u64 * 1024 * 1024 {
        throw_error(scope, "media.write(): empty, or more than 64M samples");
        return;
    }

    let w = unsafe { libc::calloc(1, std::mem::size_of::<JSEMediaWrite>()) as *mut JSEMediaWrite };
    if w.is_null() {
        throw_error(scope, "media.write(): out of memory");
        return;
    }
    unsafe {
        write_cstr_buf(&mut (*w).name, &name);
        (*w).sampleRate = sample_rate;
        (*w).channels = n;
        (*w).frames = min_frames;
    }

    let copy_bytes = (min_frames as usize) * 4;
    for (c, ta) in arrays.into_iter().enumerate() {
        unsafe {
            // Zeroed: a slice needs initialized bytes, and the view may hold fewer than that by now.
            let buf = libc::calloc(copy_bytes, 1) as *mut f32;
            if buf.is_null() {
                JSEngineFreeMediaWrite(w);
                throw_error(scope, "media.write(): out of memory");
                return;
            }
            let slice = std::slice::from_raw_parts_mut(buf as *mut u8, copy_bytes);
            // Copy exactly min_frames floats from the start of the Float32Array
            ta.copy_contents(slice);
            (*w).data[c] = buf;
        }
    }

    e.pending_media_writes_count.fetch_add(1, Ordering::AcqRel);
    loop {
        let head = e.media_writes.load(Ordering::Acquire);
        unsafe {
            (*w).next = head;
        }
        if e.media_writes
            .compare_exchange_weak(head, w, Ordering::Release, Ordering::Relaxed)
            .is_ok()
        {
            break;
        }
    }
}
