use super::*;
use agent_client::AgentClient;
use guest_client::GuestClient;
use std::{
    os::unix::fs::PermissionsExt,
    sync::atomic::{AtomicU64, Ordering},
};
use tokio::{net::UnixStream, sync::oneshot};
use tonic::transport::{Channel, Endpoint};

struct Fixture(PathBuf);
impl Fixture {
    fn new() -> Self {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let path = std::env::temp_dir().join(format!(
            "parallax-svc-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir(&path).unwrap();
        Self(path)
    }

    fn engine(&self) -> Engine {
        let worker = self.0.join("worker");
        fs::write(
            &worker,
            r#"#!/bin/sh
set -eu
d=$2
n=${d##*/}
if [ "$n" = bad-start ]; then
  echo '{"event":"failed","reason":"BPF privilege unavailable"}' >&2
  exit 9
fi
report() {
  printf '{"generation":"%s","phase":"%s","ready":false}\n' "$n" "$1" > "$d/status.tmp"
  mv "$d/status.tmp" "$d/status.json"
}
report armed
while [ ! -f "$d/release" ]; do sleep 0.02; done
report released
"#,
        )
        .unwrap();
        fs::set_permissions(&worker, fs::Permissions::from_mode(0o700)).unwrap();
        Engine::open(&self.0.join("state"), worker, |_| {
            Ok(vec!["10.64.0.4".parse().unwrap()])
        })
        .unwrap()
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.0).unwrap();
    }
}

fn plan(name: &str) -> Bytes {
    Bytes::from(
        json!({"version":1,"generation":name,"self":"a","members":[
            {"name":"a","old":"10.64.0.4","new":"10.70.1.2"},
            {"name":"b","old":"10.64.0.5","new":"10.70.1.3"}
        ]})
        .to_string(),
    )
}

async fn value(response: Response<Streaming<Bytes>>) -> Value {
    let mut stream = response.into_inner();
    let data = stream.message().await.unwrap().unwrap();
    assert!(stream.message().await.unwrap().is_none());
    serde_json::from_slice(&data).unwrap()
}

fn message(value: &'static [u8]) -> impl Stream<Item = Bytes> {
    tokio_stream::once(Bytes::from_static(value))
}

async fn status(client: &mut AgentClient<Channel>) -> Value {
    value(client.status(message(b"{}")).await.unwrap()).await
}

async fn wait_for(client: &mut AgentClient<Channel>, verify: impl Fn(&Value) -> bool) -> Value {
    timeout(Duration::from_secs(4), async {
        loop {
            let observed = status(client).await;
            if verify(&observed) {
                return observed;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("guest service status did not progress")
}

async fn connect(path: PathBuf) -> Channel {
    Endpoint::from_static("http://[::]:50051")
        .connect_with_connector(tower::service_fn(move |_| {
            let path = path.clone();
            async {
                UnixStream::connect(path)
                    .await
                    .map(hyper_util::rt::TokioIo::new)
            }
        }))
        .await
        .unwrap()
}

#[tokio::test]
async fn init_and_raw_stream_lifecycle_over_a_unix_socket() {
    let fixture = Fixture::new();
    let socket = fixture.0.join("guest.sock");
    let listener = UnixListener::bind(&socket).unwrap();
    let engine = Arc::new(Mutex::new(fixture.engine()));
    let (stop, stopped) = oneshot::channel();
    let task = tokio::spawn(serve(Service(engine.clone()), listener, async {
        let _ = stopped.await;
    }));
    let channel = connect(socket).await;
    let mut init = GuestClient::new(channel.clone());
    let mut coordinator = AgentClient::new(channel);

    assert_eq!(status(&mut coordinator).await["configured"], false);
    assert_eq!(
        coordinator
            .arm(tokio_stream::once(plan("first")))
            .await
            .unwrap_err()
            .code(),
        tonic::Code::FailedPrecondition
    );
    assert_eq!(
        init.configure(ConfigureRequest {
            config: String::from_utf8(plan("first").to_vec()).unwrap(),
            machine: "original".into(),
            why: 0
        })
        .await
        .unwrap_err()
        .code(),
        tonic::Code::InvalidArgument
    );
    assert!(
        init.configure(ConfigureRequest {
            config: "null".into(),
            machine: "original".into(),
            why: 0
        })
        .await
        .unwrap()
        .into_inner()
        .configured
    );
    assert_eq!(status(&mut coordinator).await["worker"], "idle");
    assert_eq!(
        coordinator
            .status(tokio_stream::iter(vec![Bytes::from_static(b"{}"); 2]))
            .await
            .unwrap_err()
            .code(),
        tonic::Code::InvalidArgument
    );
    assert_eq!(
        coordinator
            .release(message(br#"{"generation":".."}"#))
            .await
            .unwrap_err()
            .code(),
        tonic::Code::InvalidArgument
    );

    let first = value(
        coordinator
            .arm(tokio_stream::once(plan("first")))
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(first["worker"], "running");
    wait_for(&mut coordinator, |r| r["status"]["phase"] == "armed").await;
    assert!(
        init.hook(HookRequest { moment: 0 })
            .await
            .unwrap()
            .into_inner()
            .done
    );
    assert!(
        init.hook(HookRequest { moment: 2 })
            .await
            .unwrap()
            .into_inner()
            .done
    );
    assert_eq!(
        init.hook(HookRequest { moment: 3 })
            .await
            .unwrap_err()
            .code(),
        tonic::Code::InvalidArgument
    );

    let pid = engine.lock().unwrap().worker.as_ref().unwrap().child.id();
    assert_eq!(
        value(
            coordinator
                .arm(tokio_stream::once(plan("first")))
                .await
                .unwrap()
        )
        .await["generation"],
        "first"
    );
    assert_eq!(
        engine.lock().unwrap().worker.as_ref().unwrap().child.id(),
        pid
    );
    let mut modified = serde_json::from_slice::<Value>(&plan("first")).unwrap();
    modified["max_gate_seconds"] = json!(60);
    assert_eq!(
        coordinator
            .arm(tokio_stream::once(Bytes::from(modified.to_string())))
            .await
            .unwrap_err()
            .code(),
        tonic::Code::AlreadyExists
    );
    assert_eq!(
        coordinator
            .arm(tokio_stream::once(plan("second")))
            .await
            .unwrap_err()
            .code(),
        tonic::Code::FailedPrecondition
    );
    assert_eq!(
        coordinator
            .release(message(br#"{"generation":"second"}"#))
            .await
            .unwrap_err()
            .code(),
        tonic::Code::NotFound
    );
    value(
        coordinator
            .release(message(br#"{"generation":"first"}"#))
            .await
            .unwrap(),
    )
    .await;
    let released = wait_for(&mut coordinator, |r| r["worker"] == "exited").await;
    assert_eq!(released["status"]["phase"], "released");
    assert_eq!(released["exit_code"], 0);
    assert!(released["error"].is_null());

    value(
        coordinator
            .arm(tokio_stream::once(plan("bad-start")))
            .await
            .unwrap(),
    )
    .await;
    let failed = wait_for(&mut coordinator, |r| r["worker"] == "exited").await;
    assert_eq!(failed["exit_code"], 9);
    assert_eq!(failed["error"], "BPF privilege unavailable");
    value(
        coordinator
            .arm(tokio_stream::once(plan("forked")))
            .await
            .unwrap(),
    )
    .await;
    wait_for(&mut coordinator, |r| r["status"]["phase"] == "armed").await;
    let fork_address = |_: &str| Ok(vec!["10.70.1.2".parse().unwrap()]);
    engine.lock().unwrap().addresses = fork_address;
    let fork_status = fixture.0.join("state/generations/forked/status.json");
    persist(
        &fork_status,
        br#"{"generation":"forked","phase":"active","ready":true,"address":"10.70.1.2"}"#,
    )
    .unwrap();
    assert_eq!(status(&mut coordinator).await["ready"], true);
    engine.lock().unwrap().addresses = |_| Ok(vec!["10.64.0.4".parse().unwrap()]);
    assert_eq!(status(&mut coordinator).await["ready"], false);
    engine.lock().unwrap().addresses = fork_address;
    assert!(
        init.hook(HookRequest { moment: 1 })
            .await
            .unwrap()
            .into_inner()
            .done
    );
    assert!(
        init.configure(ConfigureRequest {
            config: "{}".into(),
            machine: "fork".into(),
            why: 1
        })
        .await
        .unwrap()
        .into_inner()
        .configured
    );
    assert_eq!(status(&mut coordinator).await["restore_hook_seen"], true);
    assert_eq!(
        coordinator
            .release(message(br#"{"generation":"forked"}"#))
            .await
            .unwrap_err()
            .code(),
        tonic::Code::FailedPrecondition
    );
    assert!(!fixture.0.join("state/generations/forked/release").exists());

    drop(init);
    drop(coordinator);
    stop.send(()).unwrap();
    task.await.unwrap().unwrap();
    drop(engine);
    let mut restarted = fixture.engine();
    let view = restarted.view(None).unwrap();
    assert_eq!(view["worker"], "interrupted");
    assert_eq!(view["generation"], "forked");
    assert_eq!(view["configured"], false);
}

#[test]
fn refuses_nonprivate_state_and_parallel_supervisor() {
    let fixture = Fixture::new();
    let engine = fixture.engine();
    assert!(Engine::open(&engine.state, engine.binary.clone(), addresses).is_err());
    drop(engine);
    let directory = fixture.0.join("state");
    fs::set_permissions(&directory, fs::Permissions::from_mode(0o755)).unwrap();
    assert!(Engine::open(&directory, fixture.0.join("worker"), addresses).is_err());
}
