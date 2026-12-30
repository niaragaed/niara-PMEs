import { createServer, type AddressInfo } from "node:net";
import type { TestContext } from "node:test";
import type { Database } from "./database";

/** Lets a program connect to an in-memory database as if it were a Postgres server on 127.0.0.1. */
export async function postgresServer(t: TestContext, db: Database): Promise<string> {
  const server = createServer((socket) => {
    let queue = Promise.resolve();
    socket.on("error", () => {});
    socket.on("data", (data) => {
      queue = queue.then(async () => {
        // A request for an encrypted connection has 8 bytes: "N" means that there is none here.
        const code = data.length === 8 ? data.readUInt32BE(4) : 0;
        socket.write(code === 80877103 || code === 80877104 ? "N" : await db.execProtocolRaw(data));
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  return `postgresql://postgres:postgres@127.0.0.1:${(server.address() as AddressInfo).port}/postgres`;
}
