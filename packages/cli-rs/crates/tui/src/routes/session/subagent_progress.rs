//! Child activity for mounted task rows, without opening or retaining child transcripts.

use std::collections::HashSet;

use opencode_api::client::Client;
use opencode_api::error::Error;
use opencode_api::events::Status;
use opencode_api::generated::{
    EventKind, MessageListInput, MessageListInputOrder, MessageListInputType, SessionMessageAssistantContentItem,
    SessionMessageID, V2Event,
};
use opencode_store::MessageKey;
use opencode_tui_ui::locale::{duration, truncate_width};
use opencode_tui_ui::tool_info::{canonical_tool_name, titlecase};
use opentui::app::TaskHandle;

use crate::app::StatusChanged;
use crate::features::events;
use crate::prelude::*;

const READS: usize = 4;
const HISTORY: i64 = 1000;
const PAGE: i64 = 200;

type Row = (MessageKey, bool);
type Repaint = dyn Fn(&Tui, &HashSet<MessageKey>);

pub(crate) struct Progress {
    app: App,
    tui: Weak<Tui>,
    entries: RefCell<HashMap<SessionID, Child>>,
    dirty: RefCell<HashSet<MessageKey>>,
    scheduled: Cell<bool>,
    online: Cell<bool>,
    repaint: Box<Repaint>,
    _signals: Disposer,
    connection: HandlerId,
}

impl Drop for Progress {
    fn drop(&mut self) {
        self.app.remove_handler(self.connection);
    }
}

#[derive(Default)]
struct Child {
    /// Keep the target dependency even while its info is missing, but read only for eligible rows.
    rows: HashMap<Row, usize>,
    summary: Option<Summary>,
    pending: bool,
    task: Option<TaskHandle>,
    live: Live,
}

impl Child {
    fn eligible(&self) -> bool {
        self.rows.keys().any(|(_, eligible)| *eligible)
    }

    fn cancel(&mut self) {
        if let Some(task) = self.task.take() {
            task.abort();
        }
    }
}

impl Drop for Child {
    fn drop(&mut self) {
        self.cancel();
    }
}

#[derive(Default)]
struct Live {
    running: HashMap<String, Tool>,
    selected: Option<String>,
    finished: Option<Tool>,
    retry: Option<(i64, String)>,
}

struct Tool {
    message: SessionMessageID,
    seq: i64,
    name: String,
    title: Option<String>,
}

impl Live {
    fn tool(&self, id: &str, message: &SessionMessageID) -> Option<&Tool> {
        self.running.get(id).filter(|tool| &tool.message == message)
    }

    fn finish(&mut self, id: &str, message: &SessionMessageID) {
        if self.tool(id, message).is_none() {
            return;
        }
        let finished = self.running.remove(id);
        if self.selected.as_deref() == Some(id) {
            self.selected = self.running.iter().max_by_key(|(_, tool)| tool.seq).map(|(id, _)| id.clone());
            if self.selected.is_none() {
                // Keep the last tool on the line until the step ends, even if it has just finished.
                self.finished = finished;
            }
        }
    }

    fn current(&self) -> Option<&Tool> {
        self.selected.as_ref().and_then(|id| self.running.get(id)).or(self.finished.as_ref())
    }
}

#[derive(Default)]
struct Summary {
    count: usize,
    more: bool,
    completed: Option<f64>,
}

pub(crate) struct Watch {
    progress: Weak<Progress>,
    id: SessionID,
    row: Row,
}

impl Drop for Watch {
    fn drop(&mut self) {
        let Some(progress) = self.progress.upgrade() else { return };
        let mut entries = progress.entries.borrow_mut();
        let child = entries.get_mut(&self.id).expect("watched child");
        let subscribers = child.rows.get_mut(&self.row).expect("watched row");
        *subscribers -= 1;
        if *subscribers == 0 {
            child.rows.remove(&self.row);
        }
        if child.rows.is_empty() {
            entries.remove(&self.id);
        } else if !child.eligible() {
            child.cancel();
            child.summary = None;
            child.live = Live::default();
            child.pending = false;
        }
        progress.schedule();
    }
}

impl Watch {
    pub(crate) fn matches(&self, target: Option<(&str, MessageKey)>, eligible: bool) -> bool {
        target == Some((self.id.as_str(), self.row.0)) && eligible == self.row.1
    }

    pub(crate) fn detail(&self, running: bool, created: f64) -> Option<(String, bool)> {
        let progress = self.progress.upgrade()?;
        let entries = progress.entries.borrow();
        let child = entries.get(&self.id)?;
        if running {
            if let Some((attempt, message)) = &child.live.retry {
                return Some((format!("Retrying (attempt {attempt}) · {message}"), true));
            }
            if let Some(tool) = child.live.current() {
                let mut detail = titlecase(canonical_tool_name(&tool.name));
                if let Some(title) = &tool.title {
                    detail.push(' ');
                    detail.push_str(title);
                }
                return Some((detail, false));
            }
        }
        let summary = child.summary.as_ref()?;
        let mut details = Vec::new();
        if summary.count > 0 {
            let more = if summary.more { "+" } else { "" };
            let plural = if summary.count == 1 && !summary.more { "" } else { "s" };
            details.push(format!("{}{more} toolcall{plural}", summary.count));
        }
        if !running && let Some(completed) = summary.completed {
            details.push(duration(completed - created));
        }
        (!details.is_empty()).then(|| (details.join(" · "), false))
    }
}

impl Progress {
    pub(crate) fn new(tui: &Tui, repaint: impl Fn(&Tui, &HashSet<MessageKey>) + 'static) -> Rc<Self> {
        let event_kinds = [
            EventKind::ServerConnected,
            EventKind::SessionRevertCommitted,
            EventKind::SessionRevertCleared,
            EventKind::SessionStepStarted,
            EventKind::SessionStepEnded,
            EventKind::SessionStepFailed,
            EventKind::SessionExecutionSucceeded,
            EventKind::SessionExecutionFailed,
            EventKind::SessionExecutionInterrupted,
            EventKind::SessionToolInputStarted,
            EventKind::SessionToolCalled,
            EventKind::SessionToolProgress,
            EventKind::SessionToolSuccess,
            EventKind::SessionToolFailed,
            EventKind::SessionRetryScheduled,
        ];
        Rc::new_cyclic(|this: &Weak<Self>| Self {
            app: tui.app.clone(),
            tui: tui.weak(),
            entries: RefCell::default(),
            dirty: RefCell::default(),
            scheduled: Cell::new(false),
            online: Cell::new(tui.connection_watch().is_none_or(|watch| watch.borrow().status == Status::Connected)),
            repaint: Box::new(repaint),
            _signals: events::subscribe(
                tui,
                event_kinds,
                bind!(this.clone(), |progress, _, event| progress.event(event)),
            ),
            connection: tui.app.on_message(bind!(this.clone(), |progress, _, StatusChanged(state)| {
                let online = state.status == Status::Connected;
                if progress.online.replace(online) != online {
                    progress.reset();
                }
            })),
        })
    }

    pub(crate) fn watch(self: &Rc<Self>, id: &str, key: MessageKey, eligible: bool) -> Watch {
        let id = SessionID::from(id);
        let row = (key, eligible);
        let mut entries = self.entries.borrow_mut();
        let child = entries.entry(id.clone()).or_default();
        if eligible && !child.eligible() {
            child.pending = true;
            self.schedule();
        }
        *child.rows.entry(row).or_default() += 1;
        Watch { progress: Rc::downgrade(self), id, row }
    }

    /// Status, info and cost can change outside the viewed family's normal transcript updates.
    pub(crate) fn affected(&self, changes: &Changes) -> HashSet<MessageKey> {
        let bits = Touched::INFO | Touched::STATUS;
        if !changes.any(bits) {
            return HashSet::new();
        }
        self.entries
            .borrow()
            .iter()
            .filter(|(id, _)| changes.has(id, bits))
            .flat_map(|(_, child)| child.rows.keys().map(|(key, _)| *key))
            .collect()
    }

    fn reset(self: &Rc<Self>) {
        for child in self.entries.borrow_mut().values_mut().filter(|child| child.eligible()) {
            child.cancel();
            child.pending = true;
            child.live = Live::default();
            self.mark(child);
        }
        self.schedule();
    }

    fn mark(&self, child: &Child) {
        self.dirty.borrow_mut().extend(child.rows.keys().map(|(key, _)| *key));
    }

    fn schedule(self: &Rc<Self>) {
        if !self.scheduled.replace(true) {
            self.app.defer(bind!(self, |progress, _| progress.flush()));
        }
    }

    fn flush(self: &Rc<Self>) {
        self.scheduled.set(false);
        let Some(tui) = self.tui.upgrade() else { return };
        let dirty = self.dirty.take();
        if !dirty.is_empty() {
            (self.repaint)(&tui, &dirty);
        }
        if !self.online.get() {
            return;
        }
        let mut entries = self.entries.borrow_mut();
        let active = entries.values().filter(|child| child.task.is_some()).count();
        let client = tui.data.remote().media().clone();
        for (id, child) in
            entries.iter_mut().filter(|(_, child)| child.pending && child.task.is_none()).take(READS - active)
        {
            child.pending = false;
            let (session, client) = (id.clone(), client.clone());
            child.task =
                Some(self.app.spawn(async move { summarize(&client, &session).await }, self.completed(id.clone())));
        }
    }

    fn completed(self: &Rc<Self>, id: SessionID) -> impl FnOnce(&mut Cx<'_>, Result<Summary, Error>) + 'static {
        bind!(self, |progress, _, result| {
            let mut entries = progress.entries.borrow_mut();
            let child = entries.get_mut(&id).expect("a removed child's task is canceled");
            child.task.take();
            // A failed refresh must leave the last complete count and time intact.
            if let Ok(summary) = result {
                child.summary = Some(summary);
                progress.mark(child);
            }
            progress.schedule();
        })
    }

    fn event(self: &Rc<Self>, event: &V2Event) {
        use V2Event::*;
        if matches!(event, ServerConnected(_)) {
            self.online.set(true);
            self.reset();
            return;
        }
        if !self.online.get() {
            return;
        }
        let id = match event {
            SessionToolProgress(event) => event.data.session_id.as_str(),
            event => {
                let Some(id) = event.durable_aggregate_id() else { return };
                id
            }
        };
        let mut entries = self.entries.borrow_mut();
        let Some(child) = entries.get_mut(id).filter(|child| child.eligible()) else { return };
        let live = &mut child.live;
        match event {
            SessionRevertCommitted(_) | SessionRevertCleared(_) => {
                child.cancel();
                child.pending = true;
            }
            SessionStepEnded(_)
            | SessionStepFailed(_)
            | SessionExecutionSucceeded(_)
            | SessionExecutionFailed(_)
            | SessionExecutionInterrupted(_) => {
                *live = Live::default();
                child.pending = true;
            }
            SessionStepStarted(_) => *live = Live::default(),
            SessionToolInputStarted(event) => {
                let data = &event.data;
                live.running.insert(
                    data.id.clone(),
                    Tool {
                        message: data.assistant_message_id.clone(),
                        seq: event.durable.seq,
                        name: data.name.clone(),
                        title: None,
                    },
                );
                live.selected = Some(data.id.clone());
            }
            SessionToolCalled(event) => {
                let data = &event.data;
                if live.tool(&data.id, &data.assistant_message_id).is_some() {
                    live.selected = Some(data.id.clone());
                }
            }
            SessionToolProgress(event) => {
                let data = &event.data;
                let Some(tool) =
                    live.running.get_mut(&data.id).filter(|tool| tool.message == data.assistant_message_id)
                else {
                    return;
                };
                tool.title = ["title", "label"]
                    .into_iter()
                    .filter_map(|key| data.metadata.get(key).and_then(Value::as_str))
                    .find(|title| !title.is_empty())
                    .map(str::to_owned);
            }
            SessionToolSuccess(event) => live.finish(&event.data.id, &event.data.assistant_message_id),
            SessionToolFailed(event) => live.finish(&event.data.id, &event.data.assistant_message_id),
            SessionRetryScheduled(event) => {
                let data = &event.data;
                live.retry = Some((data.attempt, truncate_width(&data.error.message, 80)));
            }
            _ => return,
        }
        self.mark(child);
        self.schedule();
    }
}

async fn summarize(client: &Client, session: &SessionID) -> Result<Summary, Error> {
    let mut summary = Summary::default();
    let mut request = MessageListInput {
        session_id: session.clone(),
        order: Some(MessageListInputOrder::Desc),
        r#type: Some(MessageListInputType::Assistant),
        ..Default::default()
    };
    let mut remaining = HISTORY;
    while remaining > 0 {
        request.limit = Some(PAGE.min(remaining));
        let page = client.message_list(&request).await?;
        if page.data.is_empty() {
            return Ok(summary);
        }
        if request.cursor.is_none()
            && let Some(SessionMessageInfo::Assistant(message)) = page.data.first()
        {
            summary.completed = message.time.completed;
        }
        let messages = page.data.iter().take(remaining as usize);
        remaining -= messages.len() as i64;
        summary.count += messages
            .filter_map(|message| match message {
                SessionMessageInfo::Assistant(message) => Some(&message.content),
                _ => None,
            })
            .flatten()
            .filter(|part| matches!(part, SessionMessageAssistantContentItem::Tool(_)))
            .count();
        request.cursor = page.cursor.next.flatten();
        if request.cursor.is_none() {
            return Ok(summary);
        }
        request.order = None;
    }
    // A non-empty page can advertise a cursor even if there is no older assistant history.
    request.limit = Some(1);
    summary.more = !client.message_list(&request).await?.data.is_empty();
    Ok(summary)
}
