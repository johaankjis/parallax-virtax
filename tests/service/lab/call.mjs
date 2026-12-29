// One gRPC call over the socket in argv[2]: method argv[3], the message on stdin, raw, as `vx machine call`.
import { connect } from "node:http2";
import { createConnection } from "node:net";

const EXITS = { 3: 2, 5: 3, 6: 4, 9: 4, 10: 4, 8: 5 }; // cli/src/failure.rs, client/src/shape.rs
const input = [];
for await (const part of process.stdin) input.push(part);
const message = Buffer.concat(input);
const head = Buffer.alloc(5);
head.writeUInt32BE(message.length, 1);
const client = connect("http://service", { createConnection: () => createConnection(process.argv[2]) });
const fail = (code, reason) => { process.stderr.write(`error: ${reason}\n`); process.exit(code); };
client.on("error", (error) => fail(7, error.message));
const stream = client.request({
  ":method": "POST", ":path": process.argv[3], "content-type": "application/grpc", te: "trailers",
});
let status;
const note = (fields) => { if (fields["grpc-status"] !== undefined) status = fields; };
stream.on("response", note);
stream.on("trailers", note);
stream.on("error", (error) => fail(7, error.message));
const parts = [];
stream.on("data", (part) => parts.push(part));
stream.on("end", () => {
  const code = Number(status?.["grpc-status"] ?? 14);
  if (code) fail(EXITS[code] ?? 7, decodeURIComponent(status?.["grpc-message"] ?? "no answer"));
  process.stdout.write(Buffer.concat(parts).subarray(5), () => process.exit(0));
});
stream.end(Buffer.concat([head, message]));
