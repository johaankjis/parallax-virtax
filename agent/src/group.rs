//! Phase 2B: every established IPv4 TCP connection between the members of a group.
//! docs/agent-interface.md describes the files; nothing here depends on how they arrive.
use super::{
    addresses, announce, capabilities, identity, loopback, now, Identity, Result, ACTIVE, CONF,
    GATE, POLL,
};
use aya::{
    maps::{Array, HashMap},
    programs::{SchedClassifier, TcAttachType},
    Ebpf,
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    io::{Read, Write},
    net::Ipv4Addr,
    path::{Path, PathBuf},
    process::Command,
    thread,
    time::{Duration, Instant},
};

const OBJECT: &[u8] = aya::include_bytes_aligned!(concat!(env!("OUT_DIR"), "/group.o"));
const VERSION: u32 = 1;
const MAX_MEMBERS: usize = 64;
const MAX_FLOWS: usize = 4096; // two map entries each
const OLD_PEER: u32 = 1;
const NEW_PEER: u32 = 2;
const RESERVED_PORTS: &str = "/proc/sys/net/ipv4/ip_local_reserved_ports";
const SWEEP: Duration = Duration::from_millis(200);
const REPORT: Duration = Duration::from_secs(1);

#[derive(Deserialize, Debug, Clone)]
#[serde(deny_unknown_fields)]
pub struct Member {
    name: String,
    pub(crate) old: Ipv4Addr,
    pub(crate) new: Ipv4Addr,
}

#[derive(Deserialize, Debug, Clone)]
#[serde(deny_unknown_fields)]
pub struct Config {
    version: u32,
    pub(crate) generation: String,
    #[serde(rename = "self")]
    own: String,
    members: Vec<Member>,
    #[serde(default = "default_gate_seconds")]
    max_gate_seconds: u64,
}

fn default_gate_seconds() -> u64 {
    30
}

fn word(text: &str) -> bool {
    (1..=64).contains(&text.len())
        && text
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))
}

impl Config {
    pub(crate) fn validate(&self) -> Result<()> {
        if self.version != VERSION {
            return Err(format!("config version {} is not {VERSION}", self.version).into());
        }
        if !word(&self.generation) || !self.members.iter().all(|m| word(&m.name)) {
            return Err("generation and names are 1 to 64 of A-Z a-z 0-9 - _ .".into());
        }
        if !(2..=MAX_MEMBERS).contains(&self.members.len()) {
            return Err(format!("a group has 2 to {MAX_MEMBERS} members").into());
        }
        if !(1..=300).contains(&self.max_gate_seconds) {
            return Err("max_gate_seconds is 1 to 300".into());
        }
        let names: BTreeSet<_> = self.members.iter().map(|m| &m.name).collect();
        let ips: BTreeSet<_> = self.members.iter().flat_map(|m| [m.old, m.new]).collect();
        if names.len() != self.members.len() || ips.len() != 2 * self.members.len() {
            return Err("member names and all old and new addresses must be distinct".into());
        }
        if !ips.iter().all(Ipv4Addr::is_private) {
            return Err("member addresses must be private".into());
        }
        self.own().map(|_| ())
    }

    pub(crate) fn own(&self) -> Result<&Member> {
        let own = self.members.iter().find(|m| m.name == self.own);
        own.ok_or_else(|| "self is not a member".into())
    }

    fn peers(&self) -> impl Iterator<Item = &Member> {
        self.members.iter().filter(|m| m.name != self.own)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
struct Socket {
    local: (Ipv4Addr, u16),
    peer: (Ipv4Addr, u16),
    state: u8,
    inode: u64,
}

/// Rows of /proc/net/tcp and tcp6. An IPv4 connection of a dual-stack socket is in tcp6 with
/// mapped addresses, and is IPv4 on the wire.
fn sockets(table: &str) -> Result<Vec<Socket>> {
    fn endpoint(text: &str) -> Option<Option<(Ipv4Addr, u16)>> {
        let (address, port) = text.split_once(':')?;
        let port = u16::from_str_radix(port, 16).ok()?;
        let hex = match address.len() {
            8 => address,
            32 => match address.strip_prefix("0000000000000000FFFF0000") {
                Some(mapped) => mapped,
                None => return Some(None), // native IPv6
            },
            _ => return None,
        };
        let raw = u32::from_str_radix(hex, 16).ok()?;
        Some(Some((Ipv4Addr::from(raw.to_ne_bytes()), port)))
    }
    let mut found = Vec::new();
    for line in table.lines().skip(1) {
        let fields: Vec<_> = line.split_whitespace().collect();
        let parsed = (|| {
            Some((
                endpoint(fields.get(1)?)?,
                endpoint(fields.get(2)?)?,
                u8::from_str_radix(fields.get(3)?, 16).ok()?,
                fields.get(9)?.parse().ok()?,
            ))
        })();
        match parsed {
            Some((Some(local), Some(peer), state, inode)) => found.push(Socket {
                local,
                peer,
                state,
                inode,
            }),
            Some(_) => {}
            None => return Err(format!("unreadable socket row: {line}").into()),
        }
    }
    Ok(found)
}

fn all_sockets() -> Result<Vec<Socket>> {
    let mut found = sockets(&fs::read_to_string("/proc/net/tcp")?)?;
    match fs::read_to_string("/proc/net/tcp6") {
        Ok(table) => found.extend(sockets(&table)?),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error.into()),
    }
    Ok(found)
}

fn state_name(state: u8) -> &'static str {
    match state {
        2 => "SYN_SENT",
        3 | 12 => "SYN_RECV",
        4 => "FIN_WAIT1",
        5 => "FIN_WAIT2",
        6 => "TIME_WAIT",
        7 => "CLOSE",
        8 => "CLOSE_WAIT",
        9 => "LAST_ACK",
        11 => "CLOSING",
        _ => "OTHER",
    }
}

type Tuple = (Ipv4Addr, u16, u16); // peer's old address, local port, peer port

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
enum FlowState {
    Inherited,
    /// Its socket is gone; the tuple is free again.
    Closed,
}

#[derive(Debug, Clone, PartialEq)]
struct Flow {
    name: String,
    new: Ipv4Addr,
    inode: u64, // 0 until the application accepts the connection
    state: FlowState,
    absent: bool,
}

#[derive(Debug, Default, Clone, PartialEq, Serialize)]
struct Skipped {
    /// Connections with a member that are opening or closing, by TCP state.
    not_established: BTreeMap<&'static str, u32>,
    /// Established from the member's old address to an address outside the group.
    outside: u32,
    /// Established from an address that is neither the member's old one nor loopback.
    other_local: u32,
}

#[derive(Debug, Default, PartialEq)]
struct Discovery {
    flows: BTreeMap<Tuple, Flow>,
    skipped: Skipped,
}

fn discover(config: &Config, sockets: &[Socket]) -> Result<Discovery> {
    let own = config.own()?.old;
    let mut found = Discovery::default();
    for socket in sockets {
        let (ip, port) = socket.local;
        if socket.state == 10 || ip.is_loopback() || socket.peer.0 == ip {
            continue; // listening, or within this guest and never on eth0
        }
        let member = config.peers().find(|m| m.old == socket.peer.0);
        match (ip == own, member, socket.state) {
            (true, Some(member), 1) => {
                let flow = Flow {
                    name: member.name.clone(),
                    new: member.new,
                    inode: socket.inode,
                    state: FlowState::Inherited,
                    absent: false,
                };
                let tuple = (member.old, port, socket.peer.1);
                if found.flows.insert(tuple, flow).is_some() {
                    return Err(format!("two sockets for {tuple:?}").into());
                }
            }
            (true, Some(_), state) => {
                *found
                    .skipped
                    .not_established
                    .entry(state_name(state))
                    .or_default() += 1
            }
            (true, None, 1) => found.skipped.outside += 1,
            (false, _, 1) => found.skipped.other_local += 1,
            _ => {}
        }
    }
    if found.flows.len() > MAX_FLOWS {
        return Err(format!("{} connections; at most {MAX_FLOWS}", found.flows.len()).into());
    }
    Ok(found)
}

/// Before activation: refuse a replaced socket, and return the flows whose socket is gone, as
/// when the application aborted it on waking. A connection the application had not accepted yet
/// has inode 0 and gets one later; one it closes goes back to 0.
fn confirm(flows: &mut BTreeMap<Tuple, Flow>, own: Ipv4Addr, now: &[Socket]) -> Result<Vec<Tuple>> {
    let mut closed = Vec::new();
    for (tuple, flow) in flows.iter_mut() {
        let socket = now
            .iter()
            .find(|s| s.local == (own, tuple.1) && s.peer == (tuple.0, tuple.2));
        let Some(socket) = socket else {
            flow.state = FlowState::Closed;
            closed.push(*tuple);
            continue;
        };
        if flow.inode != 0 && socket.inode != 0 && flow.inode != socket.inode {
            return Err(format!("the socket of {tuple:?} was replaced").into());
        }
        flow.inode = flow.inode.max(socket.inode);
    }
    Ok(closed)
}

/// The flows whose socket is missing for the second time in a row.
fn sweep(flows: &mut BTreeMap<Tuple, Flow>, own: Ipv4Addr, now: &[Socket]) -> Vec<Tuple> {
    let present: BTreeSet<Tuple> = now
        .iter()
        .filter(|s| s.local.0 == own)
        .map(|s| (s.peer.0, s.local.1, s.peer.1))
        .collect();
    let mut closed = Vec::new();
    for (tuple, flow) in flows.iter_mut() {
        if flow.state == FlowState::Closed {
            continue;
        }
        let absent = !present.contains(tuple);
        if absent && flow.absent {
            flow.state = FlowState::Closed;
            closed.push(*tuple);
        }
        flow.absent = absent;
    }
    closed
}

fn key(peer: Ipv4Addr, local_port: u16, peer_port: u16) -> [u8; 8] {
    let mut out = [0; 8];
    out[..4].copy_from_slice(&peer.octets());
    out[4..6].copy_from_slice(&local_port.to_be_bytes());
    out[6..].copy_from_slice(&peer_port.to_be_bytes());
    out
}

fn value(other: Ipv4Addr) -> [u8; 16] {
    let mut out = [0; 16];
    out[..4].copy_from_slice(&other.octets());
    out
}

fn ports(text: &str) -> Result<BTreeSet<u16>> {
    let mut found = BTreeSet::new();
    for part in text.trim().split(',').filter(|p| !p.is_empty()) {
        let (first, last) = part.split_once('-').unwrap_or((part, part));
        found.extend(first.parse::<u16>()?..=last.parse::<u16>()?);
    }
    Ok(found)
}

fn ranges(ports: &BTreeSet<u16>) -> String {
    let mut found: Vec<(u16, u16)> = Vec::new();
    for &port in ports {
        match found.last_mut() {
            Some((_, last)) if *last + 1 == port => *last = port,
            _ => found.push((port, port)),
        }
    }
    let text = found.iter().map(|(first, last)| match first == last {
        true => first.to_string(),
        false => format!("{first}-{last}"),
    });
    text.collect::<Vec<_>>().join(",")
}

/// The kernel would let a new connection take the port of an inherited one, since their local
/// addresses differ; on the wire they would then be the same connection. Automatic port choice
/// skips reserved ports. A program that binds such a port itself is still stopped by the
/// classifier.
fn reserve(path: &Path, wanted: &BTreeSet<u16>) -> Result<()> {
    let read = || -> Result<BTreeSet<u16>> {
        // This file answers only the first read, so read_to_string would cut it short.
        let mut buffer = vec![0; 512 * 1024];
        let count = fs::File::open(path)?.read(&mut buffer)?;
        ports(std::str::from_utf8(&buffer[..count])?)
    };
    let all: BTreeSet<u16> = read()?.union(wanted).copied().collect();
    if all.is_empty() {
        return Ok(());
    }
    fs::OpenOptions::new()
        .write(true)
        .open(path)?
        .write_all(format!("{}\n", ranges(&all)).as_bytes())?;
    if read()? != all {
        return Err("reserved ports readback mismatch".into());
    }
    Ok(())
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Serialize)]
struct Counters {
    rx: u64,
    tx: u64,
    gated: u64,
    collisions: u64,
    errors: u64,
    fresh: u64,
    unplanned: u64,
    malformed: u64,
}

struct Kernel(Ebpf);

impl Kernel {
    /// Attached with the gate closed. Dropping it removes both programs.
    fn attach(config: &Config) -> Result<Self> {
        let own = config.own()?;
        let mut bpf = Ebpf::load(OBJECT)?;
        let mut own_value = [0; 8];
        own_value[..4].copy_from_slice(&own.old.octets());
        own_value[4..].copy_from_slice(&own.new.octets());
        Array::<_, [u8; 8]>::try_from(bpf.map_mut("SELF").ok_or("missing SELF")?)?
            .set(0, own_value, 0)?;
        let mut peers =
            HashMap::<_, [u8; 4], u32>::try_from(bpf.map_mut("PEERS").ok_or("missing PEERS")?)?;
        for member in config.peers() {
            peers.insert(member.old.octets(), OLD_PEER, 0)?;
            peers.insert(member.new.octets(), NEW_PEER, 0)?;
        }
        let mut kernel = Kernel(bpf);
        kernel.mode(GATE)?;
        for (name, direction) in [
            ("receive", TcAttachType::Ingress),
            ("send_packet", TcAttachType::Egress),
        ] {
            let program: &mut SchedClassifier = kernel
                .0
                .program_mut(name)
                .ok_or("missing classifier")?
                .try_into()?;
            program.load()?;
            program.attach("eth0", direction)?;
        }
        Ok(kernel)
    }

    fn mode(&mut self, value: u32) -> Result<()> {
        super::mode(&mut self.0, value)
    }

    fn flows(&mut self) -> Result<HashMap<&mut aya::maps::MapData, [u8; 8], [u8; 16]>> {
        Ok(HashMap::try_from(
            self.0.map_mut("FLOWS").ok_or("missing FLOWS")?,
        )?)
    }

    fn insert(&mut self, flows: &BTreeMap<Tuple, Flow>) -> Result<()> {
        let mut map = self.flows()?;
        for ((old, local, peer), flow) in flows {
            map.insert(key(*old, *local, *peer), value(flow.new), 1)?; // 1: must not exist
            map.insert(key(flow.new, *local, *peer), value(*old), 1)?;
        }
        Ok(())
    }

    fn remove(&mut self, tuple: &Tuple, flow: &Flow) -> Result<()> {
        let mut map = self.flows()?;
        map.remove(&key(tuple.0, tuple.1, tuple.2))?;
        map.remove(&key(flow.new, tuple.1, tuple.2))?;
        Ok(())
    }

    /// Packets of one flow: (received, sent).
    fn packets(&mut self, tuple: &Tuple, flow: &Flow) -> Result<(u64, u64)> {
        let map = self.flows()?;
        let count = |peer| -> Result<u64> {
            let value = map.get(&key(peer, tuple.1, tuple.2), 0)?;
            Ok(u64::from_ne_bytes(value[8..].try_into()?))
        };
        Ok((count(flow.new)?, count(tuple.0)?))
    }

    fn counters(&self) -> Result<Counters> {
        let map = Array::<_, u64>::try_from(self.0.map("STATS").ok_or("missing STATS")?)?;
        let at = |index| map.get(&index, 0);
        Ok(Counters {
            rx: at(0)?,
            tx: at(1)?,
            gated: at(2)?,
            collisions: at(3)?,
            errors: at(4)?,
            fresh: at(5)?,
            unplanned: at(6)?,
            malformed: at(7)?,
        })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
enum Phase {
    Armed,
    Active,
    Released,
    Expired,
    Failed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
enum Gate {
    Closed,
    Open,
    Removed,
}

struct Agent {
    directory: PathBuf,
    config: Config,
    own: Member,
    index: String,
    kernel: Option<Kernel>,
    flows: BTreeMap<Tuple, Flow>,
    closed_packets: BTreeMap<Tuple, (u64, u64)>,
    skipped: Skipped,
    counters: Counters,
    sequence: u64,
    aliased: bool,
    address_loopback: fn(&str, Ipv4Addr) -> Result<()>,
}

impl Agent {
    fn report(&mut self, phase: Phase, gate: Gate, error: Option<&str>) -> Result<()> {
        self.sequence += 1;
        let mut flows = Vec::new();
        for (tuple, flow) in &self.flows {
            let (rx, tx) = match (&mut self.kernel, self.closed_packets.get(tuple)) {
                (_, Some(last)) => *last,
                (Some(kernel), None) => kernel.packets(tuple, flow)?,
                (None, None) => (0, 0),
            };
            flows.push(
                json!({"peer":flow.name,"local_port":tuple.1,"peer_port":tuple.2,
                "inode":flow.inode,"state":flow.state,"rx":rx,"tx":tx}),
            );
        }
        if let Some(kernel) = &self.kernel {
            self.counters = kernel.counters()?;
        }
        let address = addresses("eth0")?;
        let status = json!({"version":VERSION,"generation":self.config.generation,
            "self":self.own.name,"phase":phase,"ready":phase == Phase::Active,"gate":gate,
            "address":address.first(),"sequence":self.sequence,"t":now(),"error":error,
            "flows":flows,"skipped":self.skipped,"counters":self.counters});
        let temporary = self.directory.join("status.tmp");
        fs::write(&temporary, format!("{status}\n"))?;
        fs::rename(temporary, self.directory.join("status.json"))?;
        Ok(())
    }

    fn event(&self, name: &str) {
        println!(
            "{}",
            json!({"event":name,"generation":self.config.generation,"flows":self.flows.len(),"t":now()})
        );
    }

    fn kernel(&mut self) -> Result<&mut Kernel> {
        self.kernel.as_mut().ok_or_else(|| "not attached".into())
    }

    /// With the gate closed no segment arrives, so two equal readings are complete.
    fn arm(&mut self) -> Result<()> {
        let end = Instant::now() + Duration::from_secs(1);
        let mut last = discover(&self.config, &all_sockets()?)?;
        loop {
            thread::sleep(2 * POLL);
            let next = discover(&self.config, &all_sockets()?)?;
            if next == last {
                break;
            }
            if Instant::now() > end {
                return Err("the group's connections did not settle".into());
            }
            last = next;
        }
        self.kernel()?.insert(&last.flows)?;
        self.flows = last.flows;
        self.skipped = last.skipped;
        self.report(Phase::Armed, Gate::Closed, None)?;
        self.event("armed");
        Ok(())
    }

    fn same_device(&self) -> Result<()> {
        if fs::read_to_string("/sys/class/net/eth0/ifindex")? != self.index {
            return Err("eth0 replaced".into());
        }
        Ok(())
    }

    /// Until released, expired or restored under the new address.
    fn wait(&self) -> Result<Option<Phase>> {
        let (armed, release) = (Instant::now(), self.directory.join("release"));
        let limit = Duration::from_secs(self.config.max_gate_seconds);
        let mut changed: Option<Instant> = None;
        loop {
            let current = addresses("eth0")?;
            self.same_device()?;
            let asked = release.try_exists()?;
            match identity(
                self.own.old,
                self.own.new,
                &current,
                changed.is_some(),
                asked,
            )? {
                Identity::Activate => return Ok(None),
                Identity::Release => return Ok(Some(Phase::Released)),
                Identity::Waiting if current.is_empty() || changed.is_some() => {
                    if changed.get_or_insert_with(Instant::now).elapsed() > Duration::from_secs(3) {
                        return Err("restored address timeout".into());
                    }
                }
                // Nobody came back for this original. Its applications matter more.
                Identity::Waiting if armed.elapsed() > limit => return Ok(Some(Phase::Expired)),
                Identity::Waiting => {}
            }
            thread::sleep(POLL);
        }
    }

    fn activate(&mut self) -> Result<()> {
        announce(Path::new(CONF))?;
        let ports = self.flows.keys().map(|tuple| tuple.1).collect();
        reserve(Path::new(RESERVED_PORTS), &ports)?;
        (self.address_loopback)("add", self.own.old)?;
        self.aliased = true;
        self.addressed()?;
        let closed = confirm(&mut self.flows, self.own.old, &all_sockets()?)?;
        self.close(&closed)?;
        self.kernel()?.mode(ACTIVE)?;
        self.report(Phase::Active, Gate::Open, None)?;
        self.event("active");
        Ok(())
    }

    /// A segment that still arrives for a closed flow reaches the kernel under the new address.
    /// Its reset is translated back by the peer, whose flow is still there.
    fn close(&mut self, closed: &[Tuple]) -> Result<()> {
        for tuple in closed {
            let flow = self.flows[tuple].clone();
            let kernel = self.kernel()?;
            let packets = kernel.packets(tuple, &flow)?;
            kernel.remove(tuple, &flow)?;
            self.closed_packets.insert(*tuple, packets);
        }
        Ok(())
    }

    fn addressed(&self) -> Result<()> {
        self.same_device()?;
        if addresses("eth0")? != [self.own.new] || !addresses("lo")?.contains(&self.own.old) {
            return Err("the fork's addresses changed".into());
        }
        Ok(())
    }

    fn follow(&mut self) -> Result<()> {
        let mut reported = Instant::now();
        loop {
            thread::sleep(SWEEP);
            self.addressed()?;
            let closed = sweep(&mut self.flows, self.own.old, &all_sockets()?);
            self.close(&closed)?;
            if self.kernel()?.counters()?.errors != 0 {
                return Err("classifier error".into());
            }
            if !closed.is_empty() || reported.elapsed() >= REPORT {
                // A full disk must not cut the traffic. A status that stops ageing shows it.
                if let Err(error) = self.report(Phase::Active, Gate::Open, None) {
                    eprintln!(
                        "{}",
                        json!({"event":"status-failed","reason":error.to_string(),"t":now()})
                    );
                }
                reported = Instant::now();
            }
        }
    }

    /// Whether the process should end, which it should on an original.
    fn fail(&mut self, error: &str) -> bool {
        // An original gets its network back. A fork stays closed until it is removed.
        let original = !self.aliased && addresses("eth0").is_ok_and(|a| a.contains(&self.own.old));
        if original {
            self.kernel = None;
        }
        let gated = self.kernel().and_then(|k| k.mode(GATE));
        if self.aliased {
            let _ = (self.address_loopback)("del", self.own.old);
        }
        let gate = match (original, gated.is_ok()) {
            (true, _) => Gate::Removed,
            (false, true) => Gate::Closed,
            (false, false) => Gate::Open,
        };
        let reported = self.report(Phase::Failed, gate, Some(error));
        eprintln!(
            "{}",
            json!({"event":"failed","reason":error,"gate":gate,
                "reported":reported.is_ok(),"t":now()})
        );
        original
    }
}

/// What activation needs. Missing in a fork would be too late.
fn prerequisites(use_ip: bool) -> Result<()> {
    if use_ip && !Command::new("ip").arg("-V").output()?.status.success() {
        return Err("iproute2 required".into());
    }
    for path in [&format!("{CONF}/eth0/arp_announce"), RESERVED_PORTS] {
        // Opened for writing, not written: the originals keep their settings.
        fs::OpenOptions::new().write(true).open(path)?;
    }
    Ok(())
}

pub fn run(directory: &Path) -> Result<()> {
    run_with_addressing(directory, true, loopback)
}

#[cfg(feature = "guest-service")]
pub fn run_service_child(directory: &Path) -> Result<()> {
    run_with_addressing(directory, false, crate::route_address::loopback)
}

fn run_with_addressing(
    directory: &Path,
    use_ip: bool,
    address_loopback: fn(&str, Ipv4Addr) -> Result<()>,
) -> Result<()> {
    capabilities(&fs::read_to_string("/proc/self/status")?)?;
    let config: Config = serde_json::from_slice(&fs::read(directory.join("config.json"))?)?;
    config.validate()?;
    let own = config.own()?.clone();
    for leftover in ["release", "status.json"] {
        if directory.join(leftover).try_exists()? {
            return Err(
                format!("{leftover} exists; every generation needs a new directory").into(),
            );
        }
    }
    prerequisites(use_ip)?;
    if addresses("eth0")? != [own.old] || addresses("lo")?.contains(&own.old) {
        return Err("eth0 does not have exactly this member's old address".into());
    }
    let mut agent = Agent {
        directory: directory.to_path_buf(),
        kernel: Some(Kernel::attach(&config)?),
        index: fs::read_to_string("/sys/class/net/eth0/ifindex")?,
        config,
        own,
        flows: BTreeMap::new(),
        closed_packets: BTreeMap::new(),
        skipped: Skipped::default(),
        counters: Counters::default(),
        sequence: 0,
        aliased: false,
        address_loopback,
    };
    // An error up to here, or in arm(), ends the process and with it the gate.
    agent.arm()?;
    let result = match agent.wait() {
        Ok(Some(phase)) => {
            agent.counters = agent.kernel()?.counters()?;
            agent.kernel = None;
            agent.report(phase, Gate::Removed, None)?;
            agent.event(if phase == Phase::Released {
                "released"
            } else {
                "expired"
            });
            return Ok(());
        }
        Ok(None) => agent.activate().and_then(|()| agent.follow()),
        Err(error) => Err(error),
    };
    if let Err(error) = result {
        if agent.fail(&error.to_string()) {
            std::process::exit(1);
        }
    }
    loop {
        thread::park();
    }
}

#[cfg(test)]
#[path = "group_tests.rs"]
mod tests;
