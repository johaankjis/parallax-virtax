use std::{env, path::PathBuf, process::Command};

fn main() {
    #[cfg(feature = "guest-service")]
    guest_services();
    let out = PathBuf::from(env::var_os("OUT_DIR").unwrap());
    for name in ["translate", "group"] {
        println!("cargo:rerun-if-changed=ebpf/{name}.c");
        let status = Command::new("clang-14")
            .args(["-target", "bpfel", "-O2", "-Wall", "-Werror", "-c"])
            .arg(format!("ebpf/{name}.c"))
            .arg("-o")
            .arg(out.join(format!("{name}.o")))
            .status()
            .expect("clang-14 with BPF target required");
        assert!(status.success(), "tc classifier compilation failed");
    }
}

#[cfg(feature = "guest-service")]
fn guest_services() {
    use tonic_build::manual::{Builder, Method, Service};
    let guest_method = |name: &str, route: &str| {
        Method::builder()
            .name(name)
            .route_name(route)
            .input_type(format!("super::{route}Request"))
            .output_type(format!("super::{route}Answer"))
            .codec_path("tonic::codec::ProstCodec")
            .build()
    };
    let agent_method = |name, route| {
        Method::builder()
            .name(name)
            .route_name(route)
            .input_type("tonic::codegen::Bytes")
            .output_type("tonic::codegen::Bytes")
            .codec_path("super::Raw")
            .client_streaming()
            .server_streaming()
            .build()
    };
    Builder::new().compile(&[
        Service::builder()
            .name("Guest")
            .package("virtax.init")
            .method(guest_method("configure", "Configure"))
            .method(guest_method("hook", "Hook"))
            .build(),
        Service::builder()
            .name("Agent")
            .package("parallax.agent.v1")
            .method(agent_method("arm", "Arm"))
            .method(agent_method("status", "Status"))
            .method(agent_method("release", "Release"))
            .build(),
    ]);
}
