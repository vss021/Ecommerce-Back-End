import fs from "node:fs";
import { MongoMemoryReplSet } from "mongodb-memory-server";

/**
 * Starts a single-node replica set so tests exercise real multi-document transactions.
 * Uses a locally installed mongod when MONGOMS_SYSTEM_BINARY is set or a standard Windows install exists;
 * otherwise mongodb-memory-server downloads a binary (CI).
 */
const WINDOWS_DEFAULT = "C:/Program Files/MongoDB/Server/7.0/bin/mongod.exe";

let rs;
export async function setup({ provide }) {
  const systemBinary = process.env.MONGOMS_SYSTEM_BINARY || (fs.existsSync(WINDOWS_DEFAULT) ? WINDOWS_DEFAULT : undefined);
  rs = await MongoMemoryReplSet.create({
    replSet: { count: 1, storageEngine: "wiredTiger" },
    ...(systemBinary && { binary: { systemBinary } }),
  });
  provide("mongoUri", rs.getUri());
}

export async function teardown() {
  await rs?.stop();
}
