use super::*;

const HEADER: &str = "  sl  local_address rem_address   st\n";

fn config() -> Config {
    serde_json::from_str(
        r#"{"version":1,"generation":"g-1","self":"a","members":[
        {"name":"a","old":"10.64.0.4","new":"10.70.2.11"},
        {"name":"b","old":"10.64.0.5","new":"10.70.2.12"},
        {"name":"c","old":"10.64.0.6","new":"10.70.2.13"}]}"#,
    )
    .unwrap()
}

fn socket(local: &str, port: u16, peer: &str, peer_port: u16, state: u8, inode: u64) -> Socket {
    Socket {
        local: (local.parse().unwrap(), port),
        peer: (peer.parse().unwrap(), peer_port),
        state,
        inode,
    }
}

#[test]
fn object_has_both_classifiers_and_the_expected_maps() {
    let obj = aya_obj::Object::parse(OBJECT).unwrap();
    assert_eq!(obj.programs.len(), 2);
    for (name, key, value, count) in [
        ("SELF", 4, 8, 1),
        ("MODE", 4, 4, 1),
        ("STATS", 4, 8, 8),
        ("PEERS", 4, 4, 2 * (MAX_MEMBERS as u32 - 1)),
        ("FLOWS", 8, 16, 2 * MAX_FLOWS as u32),
    ] {
        let m = &obj.maps[name];
        assert_eq!(
            (m.key_size(), m.value_size(), m.max_entries()),
            (key, value, count),
            "{name}"
        );
    }
}

#[test]
fn map_entries_are_in_network_order() {
    let peer = Ipv4Addr::new(10, 64, 0, 5);
    assert_eq!(
        key(peer, 40001, 9000),
        [10, 64, 0, 5, 0x9c, 0x41, 0x23, 0x28]
    );
    assert_eq!(value(peer)[..5], [10, 64, 0, 5, 0]);
}

#[test]
fn config_must_be_unambiguous() {
    config().validate().unwrap();
    let bad: [fn(&mut Config); 9] = [
        |c| c.version = 2,
        |c| c.generation = "../x".into(),
        |c| c.own = "d".into(),
        |c| c.members[1].name = "a".into(),
        |c| c.members[1].new = c.members[0].old,
        |c| c.members[1].old = c.members[2].old,
        |c| c.members[1].new = Ipv4Addr::new(8, 8, 8, 8),
        |c| c.members.truncate(1),
        |c| c.max_gate_seconds = 0,
    ];
    for (index, change) in bad.iter().enumerate() {
        let mut c = config();
        change(&mut c);
        assert!(c.validate().is_err(), "case {index}");
    }
    let unknown = r#"{"version":1,"generation":"g","self":"a","members":[],"extra":1}"#;
    assert!(serde_json::from_str::<Config>(unknown).is_err());
}

#[test]
fn socket_tables_include_mapped_and_skip_native_ipv6() {
    let v4 = format!("{HEADER} 0: 0400400A:9C41 0500400A:2328 01 0:0 0:0 0 0 0 1234 1\n");
    let want = socket("10.64.0.4", 40001, "10.64.0.5", 9000, 1, 1234);
    assert_eq!(sockets(&v4).unwrap(), [want.clone()]);
    let v6 = format!(
        "{HEADER} 0: 0000000000000000FFFF00000400400A:9C41 \
         0000000000000000FFFF00000500400A:2328 01 0:0 0:0 0 0 0 1234 1\n \
         1: 00000000000000000000000001000000:1 00000000000000000000000001000000:2 01 0:0 0:0 0 0 0 5\n"
    );
    assert_eq!(sockets(&v6).unwrap(), [want]);
    assert!(sockets(HEADER).unwrap().is_empty());
    for bad in ["0: zz:1 0500400A:2328 01 a b c d e 1", "0: 0400400A:9C41"] {
        assert!(sockets(&format!("{HEADER}{bad}\n")).is_err());
    }
}

#[test]
fn discovery_takes_only_established_connections_between_members() {
    let found = discover(
        &config(),
        &[
            socket("0.0.0.0", 9000, "0.0.0.0", 0, 10, 1),
            socket("127.0.0.1", 5000, "127.0.0.1", 5001, 1, 2),
            socket("10.64.0.4", 5000, "10.64.0.4", 5001, 1, 3),
            // One client port to two peers, and two ports to one peer.
            socket("10.64.0.4", 40001, "10.64.0.5", 9000, 1, 4),
            socket("10.64.0.4", 40001, "10.64.0.6", 9000, 1, 5),
            socket("10.64.0.4", 40002, "10.64.0.5", 9000, 1, 6),
            // Accepted by the kernel and not yet by the application.
            socket("10.64.0.4", 9000, "10.64.0.6", 40009, 1, 0),
            socket("10.64.0.4", 40003, "10.64.0.5", 9000, 6, 0),
            socket("10.64.0.4", 40004, "10.64.0.5", 9000, 6, 0),
            socket("10.64.0.4", 40005, "10.64.0.5", 9000, 2, 7),
            socket("10.64.0.4", 40006, "1.1.1.1", 443, 1, 8),
            socket("10.99.0.1", 40007, "10.64.0.5", 9000, 1, 9),
        ],
    )
    .unwrap();
    let tuples: Vec<_> = found
        .flows
        .iter()
        .map(|(t, f)| (f.name.as_str(), t.1, t.2))
        .collect();
    assert_eq!(
        tuples,
        [
            ("b", 40001, 9000),
            ("b", 40002, 9000),
            ("c", 9000, 40009),
            ("c", 40001, 9000)
        ]
    );
    assert_eq!(
        found.skipped.not_established,
        BTreeMap::from([("SYN_SENT", 1), ("TIME_WAIT", 2)])
    );
    assert_eq!((found.skipped.outside, found.skipped.other_local), (1, 1));
}

#[test]
fn too_many_or_ambiguous_connections_are_refused() {
    let one = socket("10.64.0.4", 1, "10.64.0.5", 9000, 1, 4);
    assert!(discover(&config(), &[one.clone(), one]).is_err());
    let many: Vec<_> = (1..=MAX_FLOWS as u16 + 1)
        .map(|port| socket("10.64.0.4", port, "10.64.0.5", 9000, 1, port.into()))
        .collect();
    assert!(discover(&config(), &many).is_err());
    assert_eq!(
        discover(&config(), &many[1..]).unwrap().flows.len(),
        MAX_FLOWS
    );
}

#[test]
fn sockets_are_confirmed_before_activation() {
    let own = Ipv4Addr::new(10, 64, 0, 4);
    let first = socket("10.64.0.4", 40001, "10.64.0.5", 9000, 1, 4);
    let queued = socket("10.64.0.4", 9000, "10.64.0.6", 40009, 1, 0);
    let flows = discover(&config(), &[first.clone(), queued.clone()])
        .unwrap()
        .flows;
    let accepted = Socket {
        inode: 9,
        ..queued.clone()
    };
    let mut now = flows.clone();
    assert!(confirm(&mut now, own, &[first.clone(), accepted.clone()])
        .unwrap()
        .is_empty());
    assert_eq!(now.values().map(|f| f.inode).collect::<Vec<_>>(), [4, 9]);
    let gone = confirm(&mut flows.clone(), own, &[accepted]).unwrap();
    assert_eq!(gone, [("10.64.0.5".parse().unwrap(), 40001, 9000)]);
    let replaced = Socket { inode: 5, ..first };
    assert!(confirm(&mut flows.clone(), own, &[replaced, queued]).is_err());
}

#[test]
fn a_flow_closes_after_two_missing_readings() {
    let own = Ipv4Addr::new(10, 64, 0, 4);
    let first = socket("10.64.0.4", 40001, "10.64.0.5", 9000, 1, 4);
    let mut flows = discover(&config(), std::slice::from_ref(&first))
        .unwrap()
        .flows;
    let waiting = [Socket {
        state: 6,
        inode: 0,
        ..first
    }];
    assert!(sweep(&mut flows, own, &[]).is_empty());
    assert!(sweep(&mut flows, own, &waiting).is_empty()); // TIME_WAIT still needs translation
    assert!(sweep(&mut flows, own, &[]).is_empty());
    assert_eq!(sweep(&mut flows, own, &[]).len(), 1);
    assert!(sweep(&mut flows, own, &[]).is_empty());
}

#[test]
fn reserved_ports_are_merged_and_read_back() {
    assert_eq!(ranges(&ports("8080,1-3,5\n").unwrap()), "1-3,5,8080");
    assert_eq!(ranges(&ports("65534-65535").unwrap()), "65534-65535");
    assert!(ports("\n").unwrap().is_empty());
    assert!(ports("70000").is_err());
    let path = std::env::temp_dir().join(format!("parallax-reserved-{}", std::process::id()));
    fs::write(&path, "8080\n").unwrap();
    reserve(&path, &BTreeSet::from([40001, 40002])).unwrap();
    assert_eq!(fs::read_to_string(&path).unwrap(), "8080,40001-40002\n");
    fs::remove_file(&path).unwrap();
    assert!(reserve(Path::new("/dev/null"), &BTreeSet::from([1])).is_err());
    assert!(reserve(&path, &BTreeSet::from([1])).is_err());
}
