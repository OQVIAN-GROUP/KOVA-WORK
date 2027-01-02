//! Typed per-run push event bus for low-latency streaming across Desktop,
//! ACP, Daemon SSE, and headless CLI consumers.
//!
//! Subscribers receive non-blocking notifications whenever a run snapshot is
//! updated or completes, replacing unconditional busy-polling loops while
//! preserving bounded memory and automatic cleanup of dropped listeners.

use super::{EngineRunSnapshot, EngineRunStatus};
use std::collections::HashMap;
use std::sync::mpsc::{self, Receiver, SyncSender, TrySendError};
use std::sync::{Mutex, OnceLock};

const SUBSCRIBER_CAP: usize = 256;

#[derive(Clone, Debug)]
#[allow(dead_code)]
pub enum RunEvent {
    Snapshot(Box<EngineRunSnapshot>),
    Completed {
        run_id: String,
        status: EngineRunStatus,
    },
}

type SubscriberMap = HashMap<String, Vec<SyncSender<RunEvent>>>;

fn bus() -> &'static Mutex<SubscriberMap> {
    static BUS: OnceLock<Mutex<SubscriberMap>> = OnceLock::new();
    BUS.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Subscribes to live push events for a specific engine run.
pub(crate) fn subscribe_run_events(run_id: &str) -> Receiver<RunEvent> {
    let (tx, rx) = mpsc::sync_channel(SUBSCRIBER_CAP);
    if let Ok(mut map) = bus().lock() {
        map.entry(run_id.to_string()).or_default().push(tx);
    }
    rx
}

/// Broadcasts an updated run snapshot to all active subscribers for `snap.run_id`.
/// Automatically prunes disconnected receivers and clears the run's subscriber
/// list once `snap.done` is true.
pub(crate) fn publish_run_snapshot(snap: &EngineRunSnapshot) {
    let Ok(mut map) = bus().lock() else {
        return;
    };
    let Some(list) = map.get_mut(&snap.run_id) else {
        return;
    };
    list.retain(|tx| match tx.try_send(RunEvent::Snapshot(Box::new(snap.clone()))) {
        Ok(()) | Err(TrySendError::Full(_)) => true,
        Err(TrySendError::Disconnected(_)) => false,
    });
    if snap.done {
        let done_event = RunEvent::Completed {
            run_id: snap.run_id.clone(),
            status: snap.status.clone(),
        };
        for tx in list.iter() {
            let _ = tx.try_send(done_event.clone());
        }
        map.remove(&snap.run_id);
    } else if list.is_empty() {
        map.remove(&snap.run_id);
    }
}

/// Returns the total number of active subscriber channels across all runs.
pub(crate) fn active_subscriber_count() -> usize {
    bus()
        .lock()
        .map(|map| map.values().map(Vec::len).sum())
        .unwrap_or(0)
}

/// Removes all subscribers registered for `run_id`.
#[allow(dead_code)]
pub(crate) fn clear_run_subscribers(run_id: &str) {
    if let Ok(mut map) = bus().lock() {
        map.remove(run_id);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent_engine::{EngineUsage, PermissionMode};

    fn test_snap(run_id: &str, text: &str, done: bool) -> EngineRunSnapshot {
        EngineRunSnapshot {
            run_id: run_id.to_string(),
            session_id: "sess-eb-1".to_string(),
            status: if done {
                EngineRunStatus::Completed
            } else {
                EngineRunStatus::Running
            },
            turns: 1,
            max_turns: 10,
            text: text.to_string(),
            thinking: String::new(),
            plan: String::new(),
            tool_calls: Vec::new(),
            usage: EngineUsage {
                input_tokens: 10,
                output_tokens: 5,
                total_tokens: 15,
                context_tokens: 15,
                cache_read_tokens: 0,
                cache_creation_tokens: 0,
            },
            pending_approval: None,
            pending_question: None,
            steered_messages: Vec::new(),
            permission_mode: PermissionMode::Plan,
            error: None,
            done,
            fallback_from: None,
            max_tokens_budget: 0,
            last_event_seq: None,
            compacting: false,
            auto_compacted: false,
            compaction_summary: None,
            retry_notice: None,
            retry_state: None,
            active_agent: None,
        }
    }

    #[test]
    fn push_event_bus_delivers_immediately_to_multiple_subscribers_and_prunes_dropped() {
        let run_id = "eb-test-run-1";
        let rx1 = subscribe_run_events(run_id);
        let rx2 = subscribe_run_events(run_id);
        let rx_drop = subscribe_run_events(run_id);
        drop(rx_drop);

        publish_run_snapshot(&test_snap(run_id, "hello", false));
        match rx1.recv_timeout(std::time::Duration::from_millis(200)).unwrap() {
            RunEvent::Snapshot(s) => assert_eq!(s.text, "hello"),
            _ => panic!("expected Snapshot event"),
        }
        match rx2.recv_timeout(std::time::Duration::from_millis(200)).unwrap() {
            RunEvent::Snapshot(s) => assert_eq!(s.text, "hello"),
            _ => panic!("expected Snapshot event"),
        }
        // Dropped subscriber was pruned.
        let remaining = bus().lock().unwrap().get(run_id).map(Vec::len).unwrap_or(0);
        assert_eq!(remaining, 2);

        publish_run_snapshot(&test_snap(run_id, "hello world", true));
        // Completion removes run entry from subscriber map.
        assert!(!bus().lock().unwrap().contains_key(run_id));
        let _ = rx1.recv_timeout(std::time::Duration::from_millis(200)).unwrap();
        match rx1.recv_timeout(std::time::Duration::from_millis(200)).unwrap() {
            RunEvent::Completed { run_id: rid, status } => {
                assert_eq!(rid, run_id);
                assert_eq!(status, EngineRunStatus::Completed);
            }
            _ => panic!("expected Completed event"),
        }
    }
}
