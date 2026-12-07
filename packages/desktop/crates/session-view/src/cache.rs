use crate::{timeline, tools};

/// Trims UI-thread timeline and tool TLS caches to active session(s) (`keep_sessions`), shrinking
/// map/buffer capacities while keeping active sessions warm for 0 ms resume.
/// Pass `full_rest = true` on `App::on_rest` idle passes and `false` on periodic maintenance.
pub fn trim_caches_at_rest(keep_sessions: Option<&[&str]>, full_rest: bool) {
    timeline::rest_trim(keep_sessions, full_rest);
    tools::rest_trim(keep_sessions, full_rest);
}

/// Active 30-second UI-thread TLS trim: retains per-session timeline caches and execute-code
/// `VIEWABLE` sets against all open/kept sessions (preserving 0 ms tab switches and keeping
/// visible active tool diffs warm; tool byte LRUs trim on 5-minute maintenance and full rest).
pub fn trim_caches_active(keep_sessions: &[&str]) {
    timeline::retain_sessions(keep_sessions);
    tools::plain::retain_viewable_sessions(keep_sessions);
}

/// Trims inline tool diff TLS caches (`OPEN_DIFFS`, `CHAINED_DIFFS`, `DIFF_PREP_CACHE`) on tab switch.
pub fn trim_diff_caches() {
    tools::trim_diff_caches();
}

/// Immediately drops closed/hibernated `session_ids` from timeline and tool TLS caches.
pub fn forget_sessions(session_ids: &[String]) {
    if session_ids.is_empty() {
        return;
    }
    timeline::forget_sessions(session_ids);
    tools::forget_sessions(session_ids);
}
