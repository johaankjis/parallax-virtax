//! `parallax-agent PLAN.json`: one established IPv4 connection, as accepted in Phase 2A.
//! `parallax-agent group DIRECTORY`: every connection within a group, see group.rs.
mod group;
#[cfg(feature = "guest-service")]
mod route_address;
#[cfg(feature = "guest-service")]
mod service;

use aya::{
    maps::Array,
    programs::{SchedClassifier, TcAttachType},
    Ebpf,
};
use serde::Deserialize;
use serde_json::json;
use std::{
    env, fs,
    net::Ipv4Addr,
    path::Path,
    process::Command,
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;
const OBJECT: &[u8] = aya::include_bytes_aligned!(concat!(env!("OUT_DIR"), "/translate.o"));
const POLL: Duration = Duration::from_millis(10);
const CONF: &str = "/proc/sys/net/ipv4/conf";
const GATE: u32 = 0;
const ACTIVE: u32 = 1;

#[derive(Deserialize, Debug, Clone)]
#[serde(deny_unknown_fields)]
struct Plan {
    self_old: Ipv4Addr,
    peer_old: Ipv4Addr,
    self_new: Ipv4Addr,
    peer_new: Ipv4Addr,
    self_port: u16,
    peer_port: u16,
}

impl Plan {
    fn validate(&self) -> Result<()> {
        let ips = [self.self_old, self.peer_old, self.self_new, self.peer_new];
        for (i, ip) in ips.iter().enumerate() {
            if !ip.is_private() || ips[..i].contains(ip) {
                return Err("expected four distinct private addresses".into());
            }
        }
        if self.self_port == 0 || self.peer_port == 0 {
            return Err("TCP port zero".into());
        }
        Ok(())
    }

    fn bytes(&self) -> [u8; 20] {
        let mut out = [0; 20];
        for (chunk, ip) in out.chunks_exact_mut(4).zip([
            self.self_old,
            self.peer_old,
            self.self_new,
            self.peer_new,
        ]) {
            chunk.copy_from_slice(&ip.octets());
        }
        out[16..18].copy_from_slice(&self.self_port.to_be_bytes());
        out[18..].copy_from_slice(&self.peer_port.to_be_bytes());
        out
    }

    fn established(&self, table: &str) -> Result<u64> {
        let endpoint =
            |ip: Ipv4Addr, port| format!("{:08X}:{:04X}", u32::from_ne_bytes(ip.octets()), port);
        let local = endpoint(self.self_old, self.self_port);
        let peer = endpoint(self.peer_old, self.peer_port);
        let mut rows = table
            .lines()
            .map(|line| line.split_whitespace().collect::<Vec<_>>())
            .filter(|r| r.len() >= 10 && r[1] == local && r[2] == peer && r[3] == "01");
        let inode = rows.next().ok_or("planned socket is not ESTABLISHED")?[9].parse::<u64>()?;
        if inode == 0 || rows.next().is_some() {
            return Err("ambiguous socket identity".into());
        }
        Ok(inode)
    }

    fn confirm(&self, inode: u64) -> Result<()> {
        if self.established(&fs::read_to_string("/proc/net/tcp")?)? != inode {
            return Err("socket inode changed".into());
        }
        Ok(())
    }
}

fn capabilities(status: &str) -> Result<()> {
    let hex = status
        .lines()
        .find_map(|s| s.strip_prefix("CapEff:"))
        .ok_or("missing CapEff")?;
    let caps = u64::from_str_radix(hex.trim(), 16)?;
    if caps & (1 << 12) == 0 || caps & ((1 << 39) | (1 << 21)) == 0 {
        return Err("need CAP_NET_ADMIN plus CAP_BPF or CAP_SYS_ADMIN".into());
    }
    Ok(())
}

fn addresses(device: &str) -> Result<Vec<Ipv4Addr>> {
    let mut head = std::ptr::null_mut();
    // getifaddrs owns the whole list until freeifaddrs. Only read AF_INET entries.
    unsafe {
        if libc::getifaddrs(&mut head) != 0 {
            return Err(std::io::Error::last_os_error().into());
        }
        let mut found = Vec::new();
        let mut ptr = head;
        while let Some(a) = ptr.as_ref() {
            if !a.ifa_addr.is_null()
                && (*a.ifa_addr).sa_family == libc::AF_INET as u16
                && std::ffi::CStr::from_ptr(a.ifa_name).to_bytes() == device.as_bytes()
            {
                let raw = (*a.ifa_addr.cast::<libc::sockaddr_in>()).sin_addr.s_addr;
                found.push(Ipv4Addr::from(raw.to_ne_bytes()));
            }
            ptr = a.ifa_next;
        }
        libc::freeifaddrs(head);
        Ok(found)
    }
}

fn loopback(action: &str, ip: Ipv4Addr) -> Result<()> {
    let status = Command::new("ip")
        .args(["-4", "addr", action, &format!("{ip}/32"), "dev", "lo"])
        .status()?;
    if !status.success() {
        return Err(format!("ip addr {action} failed: {status}").into());
    }
    Ok(())
}

/// Linux fills in an ARP request's sender from the queued packet when that address is
/// local. Here it is the old one, on lo, which the worker drops as spoofed. The egress
/// classifier runs too late to help. Value 2 selects eth0's own address instead.
fn announce(conf: &Path) -> Result<u32> {
    let own = conf.join("eth0/arp_announce");
    let read = |path: &Path| -> Result<u32> { Ok(fs::read_to_string(path)?.trim().parse()?) };
    fs::write(&own, "2")?;
    // The kernel uses the larger of the interface's value and that of "all".
    let (interface, all) = (read(&own)?, read(&conf.join("all/arp_announce"))?);
    if interface != 2 || interface.max(all) != 2 {
        return Err(format!("arp_announce readback: eth0 {interface}, all {all}").into());
    }
    Ok(interface)
}

fn attach(plan: [u8; 20]) -> Result<Ebpf> {
    let mut bpf = Ebpf::load(OBJECT)?;
    Array::<_, [u8; 20]>::try_from(bpf.map_mut("PLAN").ok_or("missing PLAN")?)?.set(0, plan, 0)?;
    mode(&mut bpf, GATE)?;
    for (name, direction) in [
        ("receive", TcAttachType::Ingress),
        ("send_packet", TcAttachType::Egress),
    ] {
        let program: &mut SchedClassifier = bpf
            .program_mut(name)
            .ok_or("missing classifier")?
            .try_into()?;
        program.load()?;
        program.attach("eth0", direction)?;
    }
    Ok(bpf)
}

fn mode(bpf: &mut Ebpf, value: u32) -> Result<()> {
    let mut map = Array::<_, u32>::try_from(bpf.map_mut("MODE").ok_or("missing MODE")?)?;
    map.set(0, value, 0)?;
    if map.get(&0, 0)? != value {
        return Err("mode readback mismatch".into());
    }
    Ok(())
}

fn now() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs_f64()
}

fn stats(bpf: &Ebpf) -> Result<()> {
    let counts = Array::<_, u64>::try_from(bpf.map("STATS").ok_or("missing STATS")?)?;
    let [rx, tx, gated, collisions, errors] = [
        counts.get(&0, 0)?,
        counts.get(&1, 0)?,
        counts.get(&2, 0)?,
        counts.get(&3, 0)?,
        counts.get(&4, 0)?,
    ];
    println!(
        "{}",
        json!({"event":"stats","rx":rx,"tx":tx,"gated":gated,"collisions":collisions,"errors":errors})
    );
    if collisions + errors != 0 {
        return Err("classifier error or tuple collision".into());
    }
    Ok(())
}

fn run(path: &Path) -> Result<()> {
    capabilities(&fs::read_to_string("/proc/self/status")?)?;
    let index = fs::read_to_string("/sys/class/net/eth0/ifindex")?;
    if !Command::new("ip").arg("-V").status()?.success() {
        return Err("iproute2 required".into());
    }
    if path == Path::new("--probe") {
        // Opened for writing, not written: the originals keep their setting.
        fs::OpenOptions::new()
            .write(true)
            .open(Path::new(CONF).join("eth0/arp_announce"))?;
        let bpf = attach([0; 20])?;
        stats(&bpf)?;
        println!("TCX-PROBE-OK");
        return Ok(());
    }
    let plan: Plan = serde_json::from_slice(&fs::read(path)?)?;
    plan.validate()?;
    let release = path.with_file_name("release-original");
    if release.try_exists()?
        || addresses("eth0")? != [plan.self_old]
        || addresses("lo")?.contains(&plan.self_old)
    {
        return Err("stale release marker or wrong original identity".into());
    }
    let inode = plan.established(&fs::read_to_string("/proc/net/tcp")?)?;
    let mut bpf = attach(plan.bytes())?;
    match watch(&plan, inode, &index, &release, &mut bpf) {
        Ok(()) => {
            drop(bpf);
            println!("{}", json!({"event":"original-released","t":now()}));
            Ok(())
        }
        Err(error) => {
            // Keep TCX links alive on failure until the disposable guest is torn down.
            // A crash or external kill closes link FDs, so the runner also checks liveness.
            let gated = mode(&mut bpf, GATE);
            eprintln!(
                "{}",
                json!({"event":"failed","reason":format!("{error:?}"),
                                  "gated":gated.is_ok(),"t":now()})
            );
            loop {
                thread::park();
            }
        }
    }
}

#[derive(PartialEq, Debug)]
enum Identity {
    Waiting,
    Release,
    Activate,
}

fn identity(
    old: Ipv4Addr,
    new: Ipv4Addr,
    current: &[Ipv4Addr],
    changing: bool,
    release: bool,
) -> Result<Identity> {
    if release {
        if changing || current != [old] {
            return Err("release marker on changed interface".into());
        }
        return Ok(Identity::Release);
    }
    if current == [new] {
        return Ok(Identity::Activate);
    }
    if current.is_empty() || current == [old] {
        return Ok(Identity::Waiting);
    }
    Err("identity outside the approved plan".into())
}

fn watch(plan: &Plan, inode: u64, index: &str, release: &Path, bpf: &mut Ebpf) -> Result<()> {
    let same_device =
        || -> Result<bool> { Ok(fs::read_to_string("/sys/class/net/eth0/ifindex")? == index) };
    plan.confirm(inode)?;
    println!(
        "{}",
        json!({"event":"armed","inode":inode,"established":1,"t":now()})
    );
    let mut changed = None;
    loop {
        let current = addresses("eth0")?;
        if !same_device()? {
            return Err("eth0 replaced".into());
        }
        match identity(
            plan.self_old,
            plan.self_new,
            &current,
            changed.is_some(),
            release.try_exists()?,
        )? {
            Identity::Activate => break,
            Identity::Release => {
                plan.confirm(inode)?;
                return stats(bpf);
            }
            Identity::Waiting => {
                if current.is_empty() || changed.is_some() {
                    if changed.get_or_insert_with(Instant::now).elapsed() > Duration::from_secs(3) {
                        return Err("restored address timeout".into());
                    }
                }
            }
        }
        thread::sleep(POLL);
    }
    let seen = Instant::now();
    let first = changed.unwrap_or(seen);
    plan.confirm(inode)?;
    let arp_announce = announce(Path::new(CONF))?;
    loopback("add", plan.self_old)?;
    let result = (|| -> Result<()> {
        if !addresses("lo")?.contains(&plan.self_old)
            || addresses("eth0")? != [plan.self_new]
            || !same_device()?
        {
            return Err("address or interface verification failed".into());
        }
        plan.confirm(inode)?;
        stats(bpf)?;
        mode(bpf, ACTIVE)?;
        println!(
            "{}",
            json!({"event":"translated","inode":inode,"address":plan.self_new,"arp_announce":arp_announce,"t":now(),
            "after_first_event":first.elapsed().as_secs_f64(),"after_address":seen.elapsed().as_secs_f64()})
        );
        loop {
            thread::sleep(Duration::from_millis(200));
            plan.confirm(inode)?;
            if !same_device()?
                || addresses("eth0")? != [plan.self_new]
                || !addresses("lo")?.contains(&plan.self_old)
            {
                return Err("lost active identity".into());
            }
            stats(bpf)?;
        }
    })();
    mode(bpf, GATE)?;
    loopback("del", plan.self_old)?;
    result
}

fn main() {
    let Some(path) = env::args_os().nth(1) else {
        eprintln!("usage: parallax-agent PLAN.json | --probe | group DIRECTORY");
        std::process::exit(2);
    };
    let mut args = env::args_os().skip(2);
    let result = match path.to_str() {
        Some("group") => args
            .next()
            .ok_or("group requires DIRECTORY".into())
            .and_then(|directory| group::run(Path::new(&directory))),
        #[cfg(feature = "guest-service")]
        Some("service-group") => args
            .next()
            .ok_or("service-group requires DIRECTORY".into())
            .and_then(|directory| group::run_service_child(Path::new(&directory))),
        #[cfg(feature = "guest-service")]
        Some("service") => match (args.next(), args.next(), args.next()) {
            (Some(state), Some(socket), None) => {
                service::run(Path::new(&state), Path::new(&socket))
            }
            _ => Err("service requires STATE_DIRECTORY SOCKET".into()),
        },
        _ => run(Path::new(&path)),
    };
    if let Err(error) = result {
        eprintln!(
            "{}",
            json!({"event":"failed","reason":format!("{error:?}"),"t":now()})
        );
        std::process::exit(1);
    }
}

#[cfg(test)]
mod tests;
