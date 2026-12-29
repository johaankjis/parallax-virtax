//! Set the same lo IPv4 /32 as iproute2, for guests without an ip executable.
use crate::Result;
use std::{
    io,
    net::Ipv4Addr,
    os::fd::{AsRawFd, FromRawFd, OwnedFd},
};

const SEQUENCE: u32 = 1;
const HEADER: usize = 16;

fn request(add: bool, index: u32, ip: Ipv4Addr) -> Vec<u8> {
    const REQUEST_ACK: u16 = 1 | 4;
    const CREATE_EXCLUSIVE: u16 = 0x400 | 0x200;
    let kind = if add {
        libc::RTM_NEWADDR
    } else {
        libc::RTM_DELADDR
    };
    let flags = REQUEST_ACK | if add { CREATE_EXCLUSIVE } else { 0 };
    let mut packet = Vec::with_capacity(40);
    packet.extend(40u32.to_ne_bytes());
    packet.extend(kind.to_ne_bytes());
    packet.extend(flags.to_ne_bytes());
    packet.extend(SEQUENCE.to_ne_bytes());
    packet.extend(0u32.to_ne_bytes());
    packet.extend([libc::AF_INET as u8, 32, 0, libc::RT_SCOPE_UNIVERSE]);
    packet.extend(index.to_ne_bytes());
    for attribute in [libc::IFA_LOCAL, libc::IFA_ADDRESS] {
        packet.extend(8u16.to_ne_bytes());
        packet.extend(attribute.to_ne_bytes());
        packet.extend(ip.octets());
    }
    packet
}

fn acknowledge(reply: &[u8]) -> io::Result<()> {
    let bad = || {
        io::Error::new(
            io::ErrorKind::InvalidData,
            "unexpected address netlink reply",
        )
    };
    if reply.len() < 20
        || u32::from_ne_bytes(reply[..4].try_into().unwrap()) as usize > reply.len()
        || u32::from_ne_bytes(reply[..4].try_into().unwrap()) < 20
        || u16::from_ne_bytes(reply[4..6].try_into().unwrap()) != libc::NLMSG_ERROR as u16
        || u32::from_ne_bytes(reply[8..12].try_into().unwrap()) != SEQUENCE
    {
        return Err(bad());
    }
    match i32::from_ne_bytes(reply[HEADER..20].try_into().unwrap()) {
        0 => Ok(()),
        code if code < 0 && code != i32::MIN => Err(io::Error::from_raw_os_error(-code)),
        _ => Err(bad()),
    }
}

pub fn loopback(action: &str, ip: Ipv4Addr) -> Result<()> {
    let add = match action {
        "add" => true,
        "del" => false,
        _ => return Err("invalid loopback address operation".into()),
    };
    // A fresh socket receives only its own kernel ACK. A timeout bounds activation on I/O failure.
    unsafe {
        let index = libc::if_nametoindex(c"lo".as_ptr());
        if index == 0 {
            return Err(io::Error::last_os_error().into());
        }
        let raw = libc::socket(
            libc::AF_NETLINK,
            libc::SOCK_RAW | libc::SOCK_CLOEXEC,
            libc::NETLINK_ROUTE,
        );
        if raw < 0 {
            return Err(io::Error::last_os_error().into());
        }
        let fd = OwnedFd::from_raw_fd(raw);
        let timeout = libc::timeval {
            tv_sec: 1,
            tv_usec: 0,
        };
        if libc::setsockopt(
            fd.as_raw_fd(),
            libc::SOL_SOCKET,
            libc::SO_RCVTIMEO,
            (&timeout as *const libc::timeval).cast(),
            size_of::<libc::timeval>() as _,
        ) < 0
        {
            return Err(io::Error::last_os_error().into());
        }
        let mut kernel: libc::sockaddr_nl = std::mem::zeroed();
        kernel.nl_family = libc::AF_NETLINK as _;
        if libc::connect(
            fd.as_raw_fd(),
            (&kernel as *const libc::sockaddr_nl).cast(),
            size_of::<libc::sockaddr_nl>() as _,
        ) < 0
        {
            return Err(io::Error::last_os_error().into());
        }
        let packet = request(add, index, ip);
        if libc::send(fd.as_raw_fd(), packet.as_ptr().cast(), packet.len(), 0) < 0 {
            return Err(io::Error::last_os_error().into());
        }
        let mut reply = [0u8; 4096];
        let received = libc::recv(fd.as_raw_fd(), reply.as_mut_ptr().cast(), reply.len(), 0);
        if received < 0 {
            return Err(io::Error::last_os_error().into());
        }
        acknowledge(&reply[..received as usize])?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn add_and_delete_encode_the_private_address_on_loopback() {
        let ip = Ipv4Addr::new(10, 64, 0, 4);
        for add in [true, false] {
            let bytes = request(add, 17, ip);
            assert_eq!(bytes.len(), 40);
            assert_eq!(bytes[17], 32);
            assert_eq!(&bytes[20..24], &17u32.to_ne_bytes());
            assert_eq!(&bytes[28..32], &ip.octets());
            assert_eq!(&bytes[36..40], &ip.octets());
            let op = u16::from_ne_bytes(bytes[4..6].try_into().unwrap());
            assert_eq!(
                op,
                if add {
                    libc::RTM_NEWADDR
                } else {
                    libc::RTM_DELADDR
                }
            );
        }
    }

    #[test]
    fn rejects_mismatched_ack_and_propagates_errno() {
        let mut reply = [0; 20];
        reply[..4].copy_from_slice(&20u32.to_ne_bytes());
        reply[4..6].copy_from_slice(&(libc::NLMSG_ERROR as u16).to_ne_bytes());
        reply[8..12].copy_from_slice(&SEQUENCE.to_ne_bytes());
        assert!(acknowledge(&reply).is_ok());
        reply[16..].copy_from_slice(&(-libc::EPERM).to_ne_bytes());
        assert_eq!(
            acknowledge(&reply).unwrap_err().raw_os_error(),
            Some(libc::EPERM)
        );
        reply[8] = 99;
        assert_eq!(
            acknowledge(&reply).unwrap_err().kind(),
            io::ErrorKind::InvalidData
        );
    }
}
