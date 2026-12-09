//! What every list shows for a session, from the one session store (`App::running`, `inboxes`,
//! `requests` and `pending`, and the sessions' read marks): Desktop's `sessionRequests`,
//! `sessionBusy` and `useSessionTabAvatarState` (`shell/layout/project-avatar-state.ts`). Tabs,
//! the palette, Home's rows and the Inbox all read it here.
//!
//! `permission.*` and `form.*` events are the source for all tabs, the Inbox and Home, including
//! pending interactions replayed after `server.connected`. HTTP reads are for explicit recovery,
//! not for discovering what a session or any of its descendants is waiting on.

use std::collections::HashMap;

use opencode_kit::client::{PendingRead, Request};
use opencode_kit::model::{Pending, SessionInfo};
pub use opencode_runtime::machines::request_reads::RequestReads;
use opencode_runtime::machines::request_reads::{ReadEffect, ReadEvent};
use rune::Tx;
use rustc_hash::{FxHashMap, FxHashSet};

use crate::{App, Source};

/// A session's marks wherever it's listed (`useSessionTabAvatarState` for a root).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Marks {
    /// A permission or a form waits on a person somewhere in the family.
    pub attention: bool,
    /// Something in the family works, and nothing waits on a person.
    pub busy: bool,
    /// Waiting on a person, or finished since it was last read.
    pub unread: bool,
}

/// Single-pass per-root snapshot of waiting requests, busy families, and queued prompt counts across
/// `App::requests`, `pending`, `running`, and `inboxes`, turning `O(R · M)` list renders into
/// `O(R + M)` while preserving exact parity with `App::marks`, `family_requests`, `family_busy`,
/// and `family_queued`.
pub(crate) struct MarksSnapshot<'a> {
    app: &'a App,
    active_server: &'a opencode_kit::servers::ServerKey,
    requests_by_root: FxHashMap<&'a str, (Option<&'a str>, Option<&'a str>)>,
    busy_roots: FxHashSet<&'a str>,
    working_jobs: FxHashMap<&'a str, Option<i64>>,
    queued_by_root: FxHashMap<&'a str, usize>,
}

impl<'a> MarksSnapshot<'a> {
    pub(crate) fn family_requests(&self, root: &str) -> (Option<&'a str>, Option<&'a str>) {
        self.requests_by_root.get(root).copied().unwrap_or((None, None))
    }

    pub(crate) fn family_busy(&self, root: &str) -> bool {
        self.busy_roots.contains(root)
    }

    /// A running job can have no recorded start (`Some(None)`).
    pub(crate) fn working_job(&self, root: &str) -> Option<Option<i64>> {
        self.working_jobs.get(root).copied()
    }

    pub(crate) fn family_queued(&self, root: &str) -> usize {
        self.queued_by_root.get(root).copied().unwrap_or(0)
    }

    /// Exact parity with `App::marks(root_id)` in `O(1)` map lookups.
    pub(crate) fn marks_for_root(&self, root_id: &str) -> Marks {
        let (permission, form) = self.family_requests(root_id);
        let attention = permission.is_some() || form.is_some();
        let busy = !attention && (self.family_busy(root_id) || self.working_job(root_id).is_some() || self.app.run_expected(root_id));
        Marks {
            attention,
            busy,
            unread: attention
                || self.app.session_untracked(root_id).is_some_and(SessionInfo::unread)
                || crate::session_menu::unread::manual(self.app, self.active_server, root_id),
        }
    }

}

/// Missing starts arrive as zero. Keep the earliest known start across all matching jobs.
fn record_start(start: &mut Option<i64>, started: i64) {
    if started > 0 {
        *start = Some(start.map_or(started, |prev| prev.min(started)));
    }
}

/// Index each job once for its own row and its family's root.
pub(crate) fn working_starts<'a>(
    jobs: impl Iterator<Item = &'a opencode_kit::model::JobInfo>,
    root_of: impl Fn(&'a str) -> &'a str,
) -> FxHashMap<&'a str, Option<i64>> {
    let mut starts = FxHashMap::default();
    for job in jobs {
        let owner = job.session_id.as_str();
        for id in [owner, root_of(owner)] {
            record_start(starts.entry(id).or_insert(None), job.time.started);
        }
    }
    starts
}

fn apply_effects(s: &mut App, effects: Vec<ReadEffect>, mut tx: Option<&mut Tx>) {
    for effect in effects {
        match effect {
            ReadEffect::Fetch { session, directory, epoch } => {
                if let Source::Live { requests: Some(r), .. } = &*s.source {
                    let stream_revision = crate::windows::peer::pending_revision(s);
                    r.send(Request::Pending(PendingRead {
                        session,
                        directory,
                        epoch,
                        stream_revision,
                    }))
                    .ok();
                }
            }
            ReadEffect::SyncWake { now, at } => {
                if let Some(tx) = tx.as_deref_mut() {
                    rune::Tracked::untracked(&s.request_reads).sync_wake(now, at, tx);
                }
            }
        }
    }
}

pub(crate) const PENDING_INDEX_MIN: usize = 8;
pub(crate) const PENDING_INDEX_LOOKUP: usize = 3;

#[inline]
pub(crate) fn pending_kind_of(p: &Pending) -> (bool, bool) {
    match p {
        Pending::Form { .. } => (true, false),
        Pending::Permission { required, .. } => (false, *required),
    }
}

/// Looks up `id` in `pending`, preserving first-match [`Iterator::find`] semantics and lazily
/// building a SipHash index on the 3rd lookup when `pending.len() > 8` (`0 B` otherwise).
pub(crate) fn lookup_pending_indexed<'a, V: Copy>(
    pending: &'a [Pending],
    id: &str,
    lookups: &mut usize,
    index: &mut Option<HashMap<&'a str, V>>,
    mut value: impl FnMut(&'a Pending) -> V,
) -> Option<V> {
    *lookups += 1;
    if *lookups == PENDING_INDEX_LOOKUP && pending.len() > PENDING_INDEX_MIN {
        let mut map = HashMap::with_capacity(pending.len());
        for p in pending {
            map.entry(p.id()).or_insert_with(|| value(p));
        }
        *index = Some(map);
    }
    match index.as_ref() {
        Some(map) => map.get(id).copied(),
        None => pending.iter().find(|p| p.id() == id).map(value),
    }
}

impl App {
    /// Pre-indexes per-root oldest waiting `(permission, form)` request ids, busy roots, and
    /// queued prompt counts in one linear pass over `running`, `inboxes`, `pending`, and `requests`.
    pub(crate) fn marks_snapshot(&self) -> MarksSnapshot<'_> {
        let active_server = crate::servers::runtime::active(self);
        let mut busy_roots = FxHashSet::default();
        for sid in &*self.running {
            busy_roots.insert(self.root_of(sid));
        }
        let mut queued_by_root: FxHashMap<&str, usize> = FxHashMap::default();
        for (sid, inbox) in &*self.inboxes {
            let queued = inbox.queued().count();
            if queued > 0 {
                *queued_by_root.entry(self.root_of(sid)).or_insert(0) += queued;
            }
        }
        let pending = &*self.pending;
        let requests = &*self.requests;
        let mut pending_kind: Option<HashMap<&str, (bool, bool)>> =
            (!requests.is_empty() && pending.len() > PENDING_INDEX_MIN).then(|| HashMap::with_capacity(pending.len()));
        for p in pending {
            if matches!(p, Pending::Permission { .. }) {
                busy_roots.insert(self.root_of(p.session()));
            }
            if let Some(map) = pending_kind.as_mut() {
                map.entry(p.id()).or_insert_with(|| pending_kind_of(p));
            }
        }
        let mut requests_by_root: FxHashMap<&str, (Option<&str>, Option<&str>)> = FxHashMap::default();
        if !requests.is_empty() {
            let mut sent = None;
            for (session, id) in requests {
                let kind = pending_kind.as_ref().map_or_else(
                    || pending.iter().find(|p| p.id() == id.as_str()).map(pending_kind_of),
                    |map| map.get(id.as_str()).copied(),
                );
                let Some(form) = self.waiting_request_kind(session, id, kind, &mut sent) else {
                    continue;
                };
                let root = self.root_of(session);
                let entry = requests_by_root.entry(root).or_default();
                let slot = if form { &mut entry.1 } else { &mut entry.0 };
                self.keep_oldest_request(slot, id.as_str());
            }
        }
        let _ = self.kernel.slots.get(&crate::subagents::WORKING_JOBS);
        let working_jobs = working_starts(self.working_jobs_on(active_server), |id| self.root_of(id));
        MarksSnapshot { app: self, active_server, requests_by_root, busy_roots, working_jobs, queued_by_root }
    }

    /// List marks include detached work. Keep family_busy and session_busy about execution:
    /// MCP, browser lifetime and the composer rely on those semantics.
    pub(crate) fn working_job(&self, root: &str) -> Option<Option<i64>> {
        self.working_job_scoped(root, true)
    }

    fn working_job_scoped(&self, id: &str, family: bool) -> Option<Option<i64>> {
        let _ = self.kernel.slots.get(&crate::subagents::WORKING_JOBS);
        let mut found = None;
        for job in self.working_jobs_on(self.checkout.active_untracked()) {
            if job.session_id == id || (family && self.root_of(&job.session_id) == id) {
                record_start(found.get_or_insert(None), job.time.started);
            }
        }
        found
    }

    /// Both live menus and parked tab snapshots use this decision.
    pub(crate) fn session_unread(&self, server: &opencode_kit::servers::ServerKey, id: &str) -> bool {
        crate::session_menu::unread::manual(self, server, id) || self.session_untracked(id).is_some_and(|info| info.unread())
    }

    /// `id`'s marks, across its family.
    pub fn marks(&self, id: &str) -> Marks {
        self.marks_scoped(id, true)
    }

    /// `id`'s marks: across its family when `root` is true, or for its own work (and subtree
    /// requests) when `root` is false (`useSessionTabAvatarState`, `sessionStatus`,
    /// `project-session-row.tsx` `opencode#69978`).
    pub fn marks_scoped(&self, id: &str, root: bool) -> Marks {
        let (permission, form) = if root { self.family_requests(id) } else { self.subtree_requests(id) };
        let attention = permission.is_some() || form.is_some();
        let active = || if root { self.family_busy(id) } else { self.own_busy(id) };
        let busy = !attention && (active() || self.working_job_scoped(id, root).is_some() || self.run_expected(id));
        Marks {
            attention,
            busy,
            unread: attention || self.session_untracked(id).is_some_and(SessionInfo::unread) || crate::session_menu::unread::manual(self, crate::servers::runtime::active(self), id),
        }
    }

    /// Whether `id` itself runs or holds a live permission request waiting on approval
    /// (`sessionBusy` when `root` is false).
    fn own_busy(&self, id: &str) -> bool {
        self.running.contains(id)
            || self.pending.iter().any(|p| matches!(p, Pending::Permission { .. }) && p.session() == id)
    }

    /// Whether anything in `root`'s family runs or holds a live permission request waiting on
    /// approval (`sessionBusy`).
    pub fn family_busy(&self, root: &str) -> bool {
        self.has_live_family(root)
            || self.pending.iter().any(|p| matches!(p, Pending::Permission { .. }) && self.root_of(p.session()) == root)
    }

    /// Untracked set of root session IDs with active execution (running or a pending permission
    /// request), matching [`Self::family_busy`] without counting undelivered inbox items as busy.
    pub(crate) fn busy_roots_untracked(&self) -> FxHashSet<&str> {
        let running = rune::Tracked::untracked(&self.running);
        let pending = rune::Tracked::untracked(&self.pending);
        if running.is_empty() && pending.is_empty() {
            return FxHashSet::default();
        }
        let mut roots = FxHashSet::default();
        for id in running {
            roots.insert(self.root_of(id));
        }
        for p in pending {
            if matches!(p, Pending::Permission { .. }) {
                roots.insert(self.root_of(p.session()));
            }
        }
        roots
    }

    /// Ordinary queued prompts stay parked after interrupt (packages/core/src/session/execution.ts).
    pub(crate) fn family_queued(&self, root: &str) -> usize {
        self.inboxes.iter().filter(|(id, _)| self.root_of(id) == root).map(|(_, i)| i.queued().count()).sum()
    }

    /// Current server activity, excluding historical busy times and queued but inactive work.
    pub(crate) fn has_live_family(&self, root: &str) -> bool {
        self.running.iter().any(|id| self.root_of(id) == root)
    }

    /// Whether any direct child session of `session_id` is currently running (`hasRunningChild` in
    /// `packages/app/src/shell/notifications/notification.tsx:33-43`): only direct children count
    /// (a grandchild reports to its own parent, and running shells do not count).
    pub(crate) fn has_running_child(&self, session_id: &str) -> bool {
        self.running
            .iter()
            .any(|c| c != session_id && self.session_untracked(c).and_then(|s| s.parent.as_deref()) == Some(session_id))
    }

    /// The permission and the form waiting on a person anywhere in `root`'s family, by request
    /// id (`sessionPermissionRequest`, `sessionFormRequest`). A permission with a reply on its way,
    /// or one auto-accept answers, doesn't wait (`needsUser`).
    pub fn family_requests(&self, root: &str) -> (Option<&str>, Option<&str>) {
        self.requests_matching(|session| self.root_of(session) == root)
    }

    /// The permission and the form waiting on a person in `id`'s own subtree (itself and its
    /// descendants, `sessionRequests(..., root: false)`).
    fn subtree_requests(&self, id: &str) -> (Option<&str>, Option<&str>) {
        self.requests_matching(|session| self.descends(session, id))
    }

    /// Classifies a `(session, id)` entry from `self.requests`: returns `Some(is_form)` when the
    /// request still waits on a person, or `None` when a permission reply is already in flight or
    /// auto-accept answers it (`project-avatar-state.ts:66`, `opencode#67687`).
    fn waiting_request_kind<'a>(
        &'a self,
        session: &str,
        id: &str,
        kind: Option<(bool, bool)>,
        sent: &mut Option<&'a crate::permission::Sent>,
    ) -> Option<bool> {
        let (form, required) = kind.unwrap_or_else(|| (!id.starts_with("per"), false));
        if !form {
            let perm_sent = sent.get_or_insert_with(|| {
                self.kernel
                    .slots
                    .get(&crate::permission::PERMISSION_SENT)
                    .for_server(self.checkout.active_untracked())
            });
            if perm_sent.busy(id) || (self.auto_accepts(session) && !required && !perm_sent.failed(id)) {
                return None;
            }
        }
        Some(form)
    }

    /// Retains the oldest waiting request id in `slot` so a row's age doesn't depend on set order.
    fn keep_oldest_request<'a>(&self, slot: &mut Option<&'a str>, id: &'a str) {
        if slot.is_none_or(|have| {
            let asked = &self.sidebar_inbox.asked;
            let a = asked.get(id).copied().unwrap_or(i64::MAX);
            let b = asked.get(have).copied().unwrap_or(i64::MAX);
            (a, id) < (b, have)
        }) {
            *slot = Some(id);
        }
    }

    fn requests_matching(&self, matches: impl Fn(&str) -> bool) -> (Option<&str>, Option<&str>) {
        let mut found: (Option<&str>, Option<&str>) = (None, None);
        let mut sent = None;
        let mut pending_slice = None;
        let mut pending_kind = None;
        let mut matched = 0usize;
        for (session, id) in &*self.requests {
            if !matches(session) {
                continue;
            }
            let pending = *pending_slice.get_or_insert_with(|| self.pending.as_slice());
            let kind = lookup_pending_indexed(pending, id, &mut matched, &mut pending_kind, pending_kind_of);
            let Some(form) = self.waiting_request_kind(session, id, kind, &mut sent) else {
                continue;
            };
            let slot = if form { &mut found.1 } else { &mut found.0 };
            self.keep_oldest_request(slot, id.as_str());
        }
        found
    }

    /// Explicitly synchronizes one session's open permissions and forms, e.g. for a notification action.
    pub(crate) fn read_requests(&mut self, id: &str) {
        if id == "global" {
            self.read_global_forms(None);
            return;
        }
        if !matches!(&*self.source, Source::Live { requests: Some(_), .. }) || self.request_reads.is_read_or_active(id) {
            return;
        }
        let effects = self.request_reads.step(ReadEvent::ReadNow { session: id.to_owned(), directory: None });
        apply_effects(self, effects, None);
    }

    /// Reads open global forms (`GET /api/form?location[directory]=…`, `sessionID == "global"`)
    /// for `directory` once per connection (retrying transient errors;
    /// `packages/client/src/solid/data.ts:2320-2352`).
    pub(crate) fn read_global_forms(&mut self, directory: Option<&str>) {
        let dir = directory.filter(|d| !d.is_empty());
        if !matches!(&*self.source, Source::Live { requests: Some(_), .. })
            || self.request_reads.is_global_read_or_active(dir)
        {
            return;
        }
        let effects = self.request_reads.step(ReadEvent::ReadNow {
            session: "global".to_owned(),
            directory: dir.map(str::to_owned),
        });
        apply_effects(self, effects, None);
    }

    /// Settles an in-flight `Request::Pending` reply: marks `Read` on success or schedules
    /// exponential-backoff retry on a transient error.
    pub(crate) fn settle_pending(&mut self, session: &str, directory: Option<&str>, epoch: u64, failed: bool, tx: &mut Tx) {
        let now = *self.clock;
        let effects = self.request_reads.step(ReadEvent::Settled {
            session: session.to_owned(),
            directory: directory.filter(|d| !d.is_empty()).map(str::to_owned),
            epoch,
            failed,
            now,
        });
        apply_effects(self, effects, Some(tx));
    }

    /// The connection dropped: every session's requests read again when next shown.
    pub(crate) fn forget_request_reads(&mut self) {
        let _ = self.request_reads.step(ReadEvent::Reset);
    }
}

/// Retry readiness for explicit reads on a parked server, without checking out its state.
pub(crate) fn parked_readiness(
    rr: &RequestReads,
    now: f64,
    now_inst: rune::time::Instant,
) -> crate::tick::ParkedReadiness {
    use crate::tick::ParkedReadiness;
    if rr.has_due_timer(now) {
        ParkedReadiness::ReadyNow
    } else if let Some(due) = rr.next_wake_due(now) {
        ParkedReadiness::from_clock_due(due, now, now_inst)
    } else {
        ParkedReadiness::Idle
    }
}

/// Drives retry timers for recovery reads; opening or showing tabs never schedules a read.
pub fn poll(s: &mut App, now: f64, tx: &mut Tx) -> bool {
    let reads = rune::Tracked::untracked(&s.request_reads);
    if !matches!(*s.source, Source::Live { requests: Some(_), .. }) || crate::reconnect::down(s) {
        reads.sync_wake(now, None, tx);
    } else if reads.has_due_timer(now) {
        let effects = s.request_reads.step(ReadEvent::RetryDue { now });
        apply_effects(s, effects, Some(tx));
    } else {
        reads.sync_wake(now, reads.next_wake_due(now), tx);
    }
    false
}
