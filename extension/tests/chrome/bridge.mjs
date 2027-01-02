// Chrome starts this as its native host. It only passes messages between Chrome and the test.
import net from "node:net";
const line = net.connect(process.argv[2]);
line.on("error", () => process.exit(1));
line.on("close", () => process.exit(0));
let data = Buffer.alloc(0);
process.stdin.on("data", (d) => {
  data = Buffer.concat([data, d]);
  while (data.length >= 4 && data.length >= 4 + data.readUInt32LE(0)) {
    const n = data.readUInt32LE(0);
    line.write(data.subarray(4, 4 + n).toString() + "\n");
    data = data.subarray(4 + n);
  }
});
process.stdin.on("end", () => process.exit(0));
let text = "";
line.setEncoding("utf8");
line.on("data", (d) => {
  text += d;
  for (let i; (i = text.indexOf("\n")) >= 0; ) {
    const body = Buffer.from(text.slice(0, i));
    text = text.slice(i + 1);
    const size = Buffer.alloc(4);
    size.writeUInt32LE(body.length);
    process.stdout.write(Buffer.concat([size, body]));
  }
});
