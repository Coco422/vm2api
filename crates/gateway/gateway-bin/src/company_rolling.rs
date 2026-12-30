//! Private stdio protocol shared with the existing Docker rolling ingress.
use gateway_bin::HandoverCoordinator;
use gateway_store::{GatewayAuthStore, LogSink};
use serde_json::{Value, json};
use std::io::BufRead;
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

pub async fn settled(
    handover: &HandoverCoordinator,
    auth: &GatewayAuthStore,
    sink: &dyn LogSink,
) -> bool {
    let timeout = Duration::from_secs(2);
    handover.in_flight_count() == 0
        && auth.drain_billing_with_timeout(timeout).await.is_ok()
        && sink
            .flush_pending(timeout)
            .await
            .is_ok_and(|s| !s.timed_out && s.errors == 0 && s.unconfirmed == 0)
        && auth.pending_billing_count() == 0
        && handover.in_flight_count() == 0
}

pub async fn serve(
    addr: SocketAddr,
    handover: Arc<HandoverCoordinator>,
    auth: Arc<GatewayAuthStore>,
    sink: Arc<dyn LogSink>,
) {
    let (tx, mut rx) = tokio::sync::mpsc::channel(8);
    std::thread::spawn(move || {
        for line in std::io::stdin().lock().lines().map_while(Result::ok) {
            if let Ok(msg) = serde_json::from_str::<Value>(&line)
                && tx.blocking_send(msg).is_err()
            {
                break;
            }
        }
    });
    let mut session = None::<String>;
    let mut drain = None::<String>;
    let mut reported = false;
    let mut interval = tokio::time::interval(Duration::from_millis(100));
    interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    loop {
        tokio::select! {
            msg = rx.recv() => {
                let Some(msg) = msg else { break };
                let Some(nonce) = msg["session"].as_str() else { continue };
                let kind = msg["type"].as_str();
                if session.is_none() && kind == Some("hello") && uuid::Uuid::parse_str(nonce).is_ok() {
                    session = Some(nonce.to_owned());
                    println!("VM2API_ROLLING {}", json!({"type":"ready","protocol":1,"address":addr.ip(),"port":addr.port(),"session":nonce}));
                    continue;
                }
                if session.as_deref() != Some(nonce) { continue }
                let Some(id) = msg["id"].as_str().filter(|s| !s.is_empty()) else { continue };
                match kind {
                    Some("drain") if drain.is_none() => {
                        drain = Some(id.to_owned());
                        reported = false;
                    }
                    Some("resume") if drain.as_deref() == Some(id) => {
                        drain = None;
                        reported = false;
                    }
                    Some("retire") if drain.as_deref() == Some(id) => {
                        if reported {
                            handover.set_shutting_down(true);
                            if settled(&handover, &auth, sink.as_ref()).await { break }
                            handover.set_shutting_down(false);
                        }
                        reported = false;
                        println!("VM2API_ROLLING {}", json!({"type":"busy","session":nonce,"id":id}));
                    }
                    _ => {}
                }
            }
            _ = interval.tick(), if drain.is_some() && !reported => {
                if settled(&handover, &auth, sink.as_ref()).await {
                    reported = true;
                    println!("VM2API_ROLLING {}", json!({"type":"drained","id":drain,"session":session}));
                }
            }
        }
    }
    handover.set_shutting_down(true);
}
