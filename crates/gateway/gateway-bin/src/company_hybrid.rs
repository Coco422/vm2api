//! Private parent pipe for the company rolling controller. No HTTP control surface.
use gateway_bin::{HandoverCoordinator, events};
use gateway_store::{GatewayAuthStore, LogSink};
use std::io::BufRead;
use std::sync::Arc;
use std::time::Duration;

pub fn start(
    handover: Arc<HandoverCoordinator>,
    auth: Arc<GatewayAuthStore>,
    sink: Arc<dyn LogSink>,
) -> tokio::task::JoinHandle<()> {
    let (tx, mut rx) = tokio::sync::mpsc::channel(1);
    std::thread::spawn(move || {
        for line in std::io::stdin().lock().lines().map_while(Result::ok) {
            if tx.blocking_send(line).is_err() {
                return;
            }
        }
    });
    handover.set_shutting_down(true);
    events::emit(&serde_json::json!({"event":"company-ready"}));
    tokio::spawn(async move {
        while let Some(command) = rx.recv().await {
            let ok = match command.as_str() {
                "open" => {
                    handover.set_shutting_down(false);
                    true
                }
                "check" | "seal" => {
                    if command == "seal" {
                        handover.set_shutting_down(true);
                    }
                    let timeout = Duration::from_secs(2);
                    handover.in_flight_count() == 0
                        && auth.drain_billing_with_timeout(timeout).await.is_ok()
                        && sink
                            .flush_pending(timeout)
                            .await
                            .is_ok_and(|s| !s.timed_out && s.errors == 0 && s.unconfirmed == 0)
                        && handover.in_flight_count() == 0
                }
                _ => false,
            };
            events::emit(&serde_json::json!({"event":"company-gate","ok":ok}));
        }
        // Losing the sole controller must not leave an orphan accepting traffic.
        handover.set_shutting_down(true);
    })
}
