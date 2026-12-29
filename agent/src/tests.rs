use super::*;

fn example() -> Plan {
    serde_json::from_str(
        r#"{"self_old":"10.64.0.4","peer_old":"10.64.0.5",
        "self_new":"10.70.1.11","peer_new":"10.70.1.12","self_port":40001,"peer_port":9000}"#,
    )
    .unwrap()
}

#[test]
fn classifier_object_and_maps() {
    let obj = aya_obj::Object::parse(OBJECT).unwrap();
    assert_eq!(obj.programs.len(), 2);
    for name in ["receive", "send_packet"] {
        assert!(matches!(
            obj.programs[name].section,
            aya_obj::ProgramSection::SchedClassifier
        ));
    }
    for (name, size, count) in [("PLAN", 20, 1), ("MODE", 4, 1), ("STATS", 8, 5)] {
        let m = &obj.maps[name];
        assert_eq!(
            (m.key_size(), m.value_size(), m.max_entries()),
            (4, size, count)
        );
    }
}

#[test]
fn plan_is_network_order_and_unambiguous() {
    let mut plan = example();
    plan.validate().unwrap();
    assert_eq!(
        plan.bytes(),
        [10, 64, 0, 4, 10, 64, 0, 5, 10, 70, 1, 11, 10, 70, 1, 12, 0x9c, 0x41, 0x23, 0x28]
    );
    plan.peer_new = plan.self_old;
    assert!(plan.validate().is_err());
    plan = example();
    plan.self_port = 0;
    assert!(plan.validate().is_err());
}

#[test]
fn socket_requires_exact_tuple_state_and_inode() {
    let row = " 1: 0400400A:9C41 0500400A:2328 01 00000000:00000000 00:00000000 0 0 0 1234";
    let plan = example();
    assert_eq!(plan.established(row).unwrap(), 1234);
    for bad in [
        row.replace(" 01 ", " 0A "),
        row.replace("1234", "0"),
        row.replace("9C41", "9C42"),
        format!("{row}\n{row}"),
    ] {
        assert!(plan.established(&bad).is_err());
    }
}

#[test]
fn permissions_require_both_classes() {
    for caps in [0, 1u64 << 12, 1 << 39, 1 << 21] {
        assert!(capabilities(&format!("CapEff: {caps:x}")).is_err());
    }
    for caps in [(1u64 << 12) | (1 << 39), (1 << 12) | (1 << 21)] {
        capabilities(&format!("CapEff: {caps:x}")).unwrap();
    }
}

#[test]
fn only_planned_identity_can_activate() {
    let p = example();
    assert_eq!(
        identity(p.self_old, p.self_new, &[p.self_old], false, false).unwrap(),
        Identity::Waiting
    );
    assert_eq!(
        identity(p.self_old, p.self_new, &[], true, false).unwrap(),
        Identity::Waiting
    );
    assert_eq!(
        identity(p.self_old, p.self_new, &[p.self_old], false, true).unwrap(),
        Identity::Release
    );
    assert_eq!(
        identity(p.self_old, p.self_new, &[p.self_new], true, false).unwrap(),
        Identity::Activate
    );
    assert!(identity(p.self_old, p.self_new, &[p.self_new], false, true).is_err());
    assert!(identity(p.self_old, p.self_new, &[p.peer_new], false, false).is_err());
    assert!(identity(
        p.self_old,
        p.self_new,
        &[p.self_old, p.self_new],
        true,
        false
    )
    .is_err());
    assert!(identity(p.self_old, p.self_new, &[p.self_old], true, true).is_err());
}

struct Conf(std::path::PathBuf);

impl Conf {
    fn new(name: &str) -> Self {
        let root = env::temp_dir().join(format!("parallax-{}-{name}", std::process::id()));
        for interface in ["all", "default", "eth0", "lo"] {
            fs::create_dir_all(root.join(interface)).unwrap();
            fs::write(root.join(interface).join("arp_announce"), "0\n").unwrap();
        }
        Conf(root)
    }

    fn file(&self, interface: &str) -> std::path::PathBuf {
        self.0.join(interface).join("arp_announce")
    }
}

impl Drop for Conf {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[test]
fn announce_changes_only_eth0() {
    let conf = Conf::new("only-eth0");
    assert_eq!(announce(&conf.0).unwrap(), 2);
    assert_eq!(fs::read_to_string(conf.file("eth0")).unwrap(), "2");
    for other in ["all", "default", "lo"] {
        assert_eq!(fs::read_to_string(conf.file(other)).unwrap(), "0\n");
    }
}

#[test]
fn announce_rejects_a_write_that_did_not_take() {
    let conf = Conf::new("ignored-write");
    fs::remove_file(conf.file("eth0")).unwrap();
    std::os::unix::fs::symlink("/dev/null", conf.file("eth0")).unwrap();
    assert!(announce(&conf.0).is_err());
}

#[test]
fn announce_rejects_an_overriding_or_unreadable_global_value() {
    let conf = Conf::new("global");
    fs::write(conf.file("all"), "3\n").unwrap();
    assert!(announce(&conf.0).is_err());
    fs::remove_file(conf.file("all")).unwrap();
    assert!(announce(&conf.0).is_err());
}

#[test]
fn announce_rejects_a_missing_interface() {
    let conf = Conf::new("missing");
    fs::remove_dir_all(conf.0.join("eth0")).unwrap();
    assert!(announce(&conf.0).is_err());
}
