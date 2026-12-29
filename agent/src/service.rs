//! Virtax 0.1.19 guest lifecycle and the Parallax coordinator adapter.
use crate::{addresses, group::Config, Result};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    fs::{self, File, OpenOptions},
    io::{self, Read, Seek, SeekFrom},
    net::Ipv4Addr,
    os::{
        fd::AsRawFd,
        unix::{
            fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt},
            process::{CommandExt, ExitStatusExt},
        },
    },
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{Arc, Mutex, MutexGuard},
    time::Duration,
};
use tokio::{
    net::UnixListener,
    signal::unix::{signal, SignalKind},
    time::timeout,
};
use tokio_stream::{wrappers::UnixListenerStream, Stream};
use tonic::{
    codec::{Codec, DecodeBuf, Decoder, EncodeBuf, Encoder},
    codegen::Bytes,
    Request, Response, Status, Streaming,
};

tonic::include_proto!("virtax.init.Guest");
tonic::include_proto!("parallax.agent.v1.Agent");

// Field numbers and enum values follow guest/init/proto/virtax/init/{guest,init}.proto
// at Virtax 0.1.19. The custom service uses raw JSON messages through Virtax Call.
#[derive(Clone, prost::Message)]
pub struct ConfigureRequest {
    #[prost(string, tag = "1")]
    config: String,
    #[prost(string, tag = "2")]
    machine: String,
    #[prost(int32, tag = "3")]
    why: i32,
}
#[derive(Clone, prost::Message)]
pub struct ConfigureAnswer {
    #[prost(bool, tag = "1")]
    configured: bool,
}
#[derive(Clone, prost::Message)]
pub struct HookRequest {
    #[prost(int32, tag = "1")]
    moment: i32,
}
#[derive(Clone, prost::Message)]
pub struct HookAnswer {
    #[prost(bool, tag = "1")]
    done: bool,
}

#[derive(Clone, Default)]
pub struct Raw;
impl Codec for Raw {
    type Encode = Bytes;
    type Decode = Bytes;
    type Encoder = Self;
    type Decoder = Self;
    fn encoder(&mut self) -> Self {
        Self
    }
    fn decoder(&mut self) -> Self {
        Self
    }
}
impl Encoder for Raw {
    type Item = Bytes;
    type Error = Status;
    fn encode(&mut self, item: Bytes, into: &mut EncodeBuf<'_>) -> std::result::Result<(), Status> {
        // EncodeBuf is a bytes::BufMut; writing its payload leaves framing to tonic.
        use bytes::BufMut;
        into.put(item);
        Ok(())
    }
}
impl Decoder for Raw {
    type Item = Bytes;
    type Error = Status;
    fn decode(&mut self, from: &mut DecodeBuf<'_>) -> std::result::Result<Option<Bytes>, Status> {
        use bytes::Buf;
        Ok(Some(from.copy_to_bytes(from.remaining())))
    }
}

const MAX_REQUEST: usize = 32 * 1024;

fn internal(error: impl std::fmt::Display) -> Status {
    Status::internal(error.to_string())
}

fn generation(name: &str) -> std::result::Result<&str, Status> {
    if !matches!(name, "." | "..")
        && (1..=64).contains(&name.len())
        && name
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"-_.".contains(&byte))
    {
        Ok(name)
    } else {
        Err(Status::invalid_argument("invalid generation name"))
    }
}

fn persist(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let temporary = path.with_extension("tmp");
    fs::write(&temporary, bytes)?;
    fs::rename(&temporary, path)
}

struct Worker {
    name: String,
    original: Ipv4Addr,
    fork: Ipv4Addr,
    child: Child,
}

impl Drop for Worker {
    fn drop(&mut self) {
        // Kill is harmless after exit, and wait reaps a stopped or already exited child.
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

struct Engine {
    state: PathBuf,
    binary: PathBuf,
    addresses: fn(&str) -> Result<Vec<Ipv4Addr>>,
    _lock: File,
    machine: Option<String>,
    restored: bool,
    latest: Option<String>,
    worker: Option<Worker>,
}

impl Engine {
    fn open(
        state: &Path,
        binary: PathBuf,
        addresses: fn(&str) -> Result<Vec<Ipv4Addr>>,
    ) -> Result<Self> {
        match fs::DirBuilder::new().mode(0o700).create(state) {
            Ok(()) => {}
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
            Err(error) => return Err(error.into()),
        }
        let meta = fs::symlink_metadata(state)?;
        use std::os::unix::fs::MetadataExt;
        if !meta.is_dir()
            || meta.permissions().mode() & 0o077 != 0
            || meta.uid() != unsafe { libc::geteuid() }
        {
            return Err(
                "service state must be a private directory owned by the service user".into(),
            );
        }
        let lock = OpenOptions::new()
            .create(true)
            .truncate(false)
            .write(true)
            .mode(0o600)
            .open(state.join("lock"))?;
        if unsafe { libc::flock(lock.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
            return Err(io::Error::last_os_error().into());
        }
        let latest = match fs::read_to_string(state.join("latest")) {
            Ok(name) => Some(generation(&name)?.to_owned()),
            Err(error) if error.kind() == io::ErrorKind::NotFound => None,
            Err(error) => return Err(error.into()),
        };
        Ok(Self {
            state: state.to_owned(),
            binary,
            addresses,
            _lock: lock,
            machine: None,
            restored: false,
            latest,
            worker: None,
        })
    }

    fn directory(&self, name: &str) -> PathBuf {
        self.state.join("generations").join(name)
    }

    fn recorded_status(&self, name: &str) -> std::result::Result<Option<Value>, Status> {
        match fs::read(self.directory(name).join("status.json")) {
            Ok(bytes) => {
                let value: Value = serde_json::from_slice(&bytes).map_err(internal)?;
                if value["generation"] != name {
                    return Err(Status::data_loss(
                        "worker status belongs to another generation",
                    ));
                }
                Ok(Some(value))
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(internal(error)),
        }
    }

    fn view(&mut self, name: Option<&str>) -> std::result::Result<Value, Status> {
        let name = name.or(self.latest.as_deref());
        let mut payload = json!({"version":1, "configured":self.machine.is_some(),
            "configured_machine":self.machine, "restore_hook_seen":self.restored, "generation":name,
            "worker":"idle", "ready":false, "status":null, "exit_code":null, "signal":null, "error":null});
        let Some(name) = name else { return Ok(payload) };
        let name = generation(name)?;
        if !self.directory(name).is_dir() {
            return Err(Status::not_found("generation not found"));
        }
        let child = self.worker.as_mut().filter(|worker| worker.name == name);
        let expected = child.as_ref().map(|worker| worker.fork);
        let exit = child
            .map(|worker| worker.child.try_wait())
            .transpose()
            .map_err(internal)?;
        // Check exit first, so a terminal view includes the final status published before exit.
        let observed = self.recorded_status(name)?;
        payload["status"] = json!(observed);
        match exit {
            Some(None) => {
                payload["worker"] = json!("running");
                if let Some(fork) = expected {
                    payload["ready"] = json!(
                        payload["status"]["phase"] == "active"
                            && payload["status"]["ready"] == true
                            && payload["status"]["address"] == fork.to_string()
                            && (self.addresses)("eth0").map_err(internal)? == [fork]
                    );
                }
                if payload["status"]["phase"] == "failed" {
                    payload["error"] = payload["status"]["error"].clone();
                }
            }
            Some(Some(exit)) => {
                payload["worker"] = json!("exited");
                payload["exit_code"] = json!(exit.code());
                payload["signal"] = json!(exit.signal());
                if !exit.success()
                    || !matches!(
                        payload["status"]["phase"].as_str(),
                        Some("released" | "expired")
                    )
                {
                    payload["error"] = json!(self.failure_reason(name).unwrap_or_else(|| {
                        "worker exited unexpectedly; inspect guest service logs".into()
                    }));
                }
            }
            None => {
                payload["worker"] = json!("interrupted");
                payload["error"] = json!("no live worker handle for this generation");
            }
        }
        Ok(payload)
    }

    fn failure_reason(&self, name: &str) -> Option<String> {
        let mut file = File::open(self.directory(name).join("worker.stderr")).ok()?;
        let start = file.metadata().ok()?.len().saturating_sub(4096);
        file.seek(SeekFrom::Start(start)).ok()?;
        let mut tail = Vec::new();
        file.take(4096).read_to_end(&mut tail).ok()?;
        String::from_utf8_lossy(&tail)
            .lines()
            .rev()
            .find_map(|line| {
                let row: Value = serde_json::from_str(line).ok()?;
                (row["event"] == "failed")
                    .then(|| row["reason"].as_str().map(str::to_owned))
                    .flatten()
            })
    }

    fn arm(&mut self, config: Config, bytes: &[u8]) -> std::result::Result<Value, Status> {
        let name = generation(&config.generation)?;
        config
            .validate()
            .map_err(|e| Status::invalid_argument(e.to_string()))?;
        let member = config.own().map_err(internal)?;
        let (original, fork) = (member.old, member.new);
        let directory = self.directory(name);
        if directory.exists() {
            if fs::read(directory.join("config.json")).map_err(internal)? != bytes {
                return Err(Status::already_exists(
                    "generation already used with another plan",
                ));
            }
            return self.view(Some(name));
        }
        if self.machine.is_none() {
            return Err(Status::failed_precondition("waiting for Virtax Configure"));
        }
        if self.restored || (self.addresses)("eth0").map_err(internal)? != [original] {
            return Err(Status::failed_precondition(
                "Arm requires the original guest address",
            ));
        }
        if let Some(worker) = &mut self.worker {
            if worker.child.try_wait().map_err(internal)?.is_none() {
                return Err(Status::failed_precondition("another generation is running"));
            }
        }
        fs::create_dir_all(self.state.join("generations")).map_err(internal)?;
        fs::create_dir(&directory).map_err(internal)?;
        persist(&directory.join("config.json"), bytes).map_err(internal)?;
        persist(&self.state.join("latest"), name.as_bytes()).map_err(internal)?;
        self.latest = Some(name.to_owned());
        let parent = std::process::id() as libc::pid_t;
        let stderr = File::create(directory.join("worker.stderr")).map_err(internal)?;
        let mut command = Command::new(&self.binary);
        command
            .args(["service-group"])
            .arg(&directory)
            .stdin(Stdio::null())
            .stderr(Stdio::from(stderr));
        // A service crash or forced stop cannot leave a child holding an original's gate.
        unsafe {
            command.pre_exec(move || {
                if libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL) != 0 {
                    return Err(io::Error::last_os_error());
                }
                if libc::getppid() != parent {
                    return Err(io::Error::from_raw_os_error(libc::ECHILD));
                }
                Ok(())
            });
        }
        let child = command.spawn().map_err(internal)?;
        self.worker = Some(Worker {
            name: name.to_owned(),
            original,
            fork,
            child,
        });
        self.view(Some(name))
    }

    fn release(&mut self, name: &str) -> std::result::Result<Value, Status> {
        let name = generation(name)?;
        let view = self.view(Some(name))?;
        if self.restored || view["status"]["phase"] == "active" {
            return Err(Status::failed_precondition("Release is for originals only"));
        }
        let live = self
            .worker
            .as_ref()
            .filter(|worker| worker.name == name && view["worker"] == "running");
        if let Some(worker) = live {
            if (self.addresses)("eth0").map_err(internal)? != [worker.original] {
                return Err(Status::failed_precondition(
                    "Release requires the original guest address",
                ));
            }
            persist(&self.directory(name).join("release"), b"").map_err(internal)?;
        }
        self.view(Some(name))
    }
}

#[derive(Clone)]
struct Service(Arc<Mutex<Engine>>);

impl Service {
    fn engine(&self) -> std::result::Result<MutexGuard<'_, Engine>, Status> {
        self.0
            .lock()
            .map_err(|_| Status::internal("service state unavailable"))
    }
}

#[tonic::async_trait]
impl guest_server::Guest for Service {
    async fn configure(
        &self,
        request: Request<ConfigureRequest>,
    ) -> std::result::Result<Response<ConfigureAnswer>, Status> {
        let request = request.into_inner();
        let config: Value = serde_json::from_str(&request.config)
            .map_err(|e| Status::invalid_argument(e.to_string()))?;
        if !matches!(request.why, 0 | 1)
            || request.machine.is_empty()
            || (!config.is_null() && config != json!({}))
        {
            return Err(Status::invalid_argument(
                "expected Virtax machine ID, known reason and null or empty config",
            ));
        }
        self.engine()?.machine = Some(request.machine);
        Ok(Response::new(ConfigureAnswer { configured: true }))
    }

    async fn hook(
        &self,
        request: Request<HookRequest>,
    ) -> std::result::Result<Response<HookAnswer>, Status> {
        match request.into_inner().moment {
            0 | 2 => {}
            1 => self.engine()?.restored = true,
            _ => return Err(Status::invalid_argument("unknown Virtax hook")),
        }
        Ok(Response::new(HookAnswer { done: true }))
    }
}

type ReplyStream = std::pin::Pin<Box<dyn Stream<Item = std::result::Result<Bytes, Status>> + Send>>;
type Reply = std::result::Result<Response<ReplyStream>, Status>;

async fn one_message(request: Request<Streaming<Bytes>>) -> std::result::Result<Bytes, Status> {
    timeout(Duration::from_secs(2), async {
        let mut messages = request.into_inner();
        let bytes = messages
            .message()
            .await?
            .ok_or_else(|| Status::invalid_argument("expected one JSON message"))?;
        if messages.message().await?.is_some() {
            return Err(Status::invalid_argument(
                "expected exactly one JSON message",
            ));
        }
        Ok(bytes)
    })
    .await
    .map_err(|_| Status::deadline_exceeded("request did not finish"))?
}

fn parse<T: serde::de::DeserializeOwned>(bytes: &[u8]) -> std::result::Result<T, Status> {
    serde_json::from_slice(bytes).map_err(|error| Status::invalid_argument(error.to_string()))
}

fn reply(value: Value) -> Reply {
    let bytes = Bytes::from(serde_json::to_vec(&value).map_err(internal)?);
    Ok(Response::new(Box::pin(tokio_stream::once(Ok(bytes)))))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct StatusRequest {
    generation: Option<String>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ReleaseRequest {
    generation: String,
}

#[tonic::async_trait]
impl agent_server::Agent for Service {
    type ArmStream = ReplyStream;
    type StatusStream = ReplyStream;
    type ReleaseStream = ReplyStream;

    async fn arm(&self, request: Request<Streaming<Bytes>>) -> Reply {
        let bytes = one_message(request).await?;
        reply(self.engine()?.arm(parse(&bytes)?, &bytes)?)
    }

    async fn status(&self, request: Request<Streaming<Bytes>>) -> Reply {
        let request: StatusRequest = parse(&one_message(request).await?)?;
        reply(self.engine()?.view(request.generation.as_deref())?)
    }

    async fn release(&self, request: Request<Streaming<Bytes>>) -> Reply {
        let request: ReleaseRequest = parse(&one_message(request).await?)?;
        reply(self.engine()?.release(&request.generation)?)
    }
}

async fn serve(
    service: Service,
    socket: UnixListener,
    shutdown: impl std::future::Future<Output = ()>,
) -> std::result::Result<(), tonic::transport::Error> {
    tonic::transport::Server::builder()
        .add_service(
            guest_server::GuestServer::new(service.clone()).max_decoding_message_size(MAX_REQUEST),
        )
        .add_service(agent_server::AgentServer::new(service).max_decoding_message_size(MAX_REQUEST))
        .serve_with_incoming_shutdown(UnixListenerStream::new(socket), shutdown)
        .await
}

#[tokio::main(flavor = "current_thread")]
pub async fn run(state: &Path, socket: &Path) -> Result<()> {
    if !state.is_absolute() || !socket.is_absolute() {
        return Err("service state and socket paths must be absolute".into());
    }
    // Init unlinks its old socket before spawning the service. Do not unlink a live listener.
    unsafe {
        libc::umask(0o077);
    }
    let engine = Engine::open(state, std::env::current_exe()?, addresses)?;
    let mut terminate = signal(SignalKind::terminate())?;
    let mut interrupt = signal(SignalKind::interrupt())?;
    let listener = UnixListener::bind(socket)?;
    let result = serve(
        Service(Arc::new(Mutex::new(engine))),
        listener,
        async move {
            tokio::select! { _ = terminate.recv() => {}, _ = interrupt.recv() => {} }
        },
    )
    .await;
    fs::remove_file(socket)?;
    Ok(result?)
}

#[cfg(test)]
#[path = "service_tests.rs"]
mod tests;
