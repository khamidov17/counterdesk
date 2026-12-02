#!/usr/bin/env node
import { once } from "node:events";
import { readConfig, session } from "./server.js";

async function main() {
  const dispatch = session(readConfig(process.env));
  const limit = 64 * 1024;
  let line = Buffer.alloc(0);
  let tooLong = false;
  for await (const chunk of process.stdin) {
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf(10, start);
      const end = newline < 0 ? chunk.length : newline;
      if (line.length + end - start > limit) tooLong = true;
      if (!tooLong) line = Buffer.concat([line, chunk.subarray(start, end)]);
      if (newline < 0) break;
      let reply: unknown;
      if (tooLong)
        reply = {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32600, message: "Frame too large" },
        };
      else {
        try {
          reply = await dispatch(JSON.parse(line.toString("utf8")));
        } catch (e) {
          reply = {
            jsonrpc: "2.0",
            id: null,
            error:
              e instanceof SyntaxError
                ? { code: -32700, message: "Parse error" }
                : { code: -32603, message: "Internal error" },
          };
        }
      }
      if (reply && !process.stdout.write(JSON.stringify(reply) + "\n"))
        await once(process.stdout, "drain");
      line = Buffer.alloc(0);
      tooLong = false;
      start = newline + 1;
    }
  }
}
main().catch((error) => {
  process.stderr.write(String(error.message) + "\n");
  process.exitCode = 1;
});
