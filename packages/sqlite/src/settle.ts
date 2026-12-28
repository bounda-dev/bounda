import { existsSync } from "node:fs";
import type { Client } from "@libsql/client";
import { libsqlNative } from "./close-once.ts";

// Moves what the WAL holds into the file, so that a copy of the file alone has it all. libSQL would
// do so as it closes the last connection, but the connection of a closed client lives until it is
// collected, and Bun ends a process without collecting anything. It waits for nobody: what another
// connection still reads or writes stays in the WAL, for that one to move.
export const SETTLE_WAL = ["PRAGMA busy_timeout = 0", "PRAGMA wal_checkpoint(TRUNCATE)"] as const;

export interface FileInUse {
  readonly client: Client;
  readonly path: string;
  /**
   * The key the file opens under now, `undefined` in the clear.
   */
  readonly key: () => string | undefined;
}

export interface SettleAtExitFunction {
  (file: FileInUse): () => void;
}

interface HeldFile extends Omit<FileInUse, "client"> {
  readonly client: WeakRef<Client>;
}

const inUse = new Set<HeldFile>();

// On a connection of its own, since the client's may be inside a transaction, which cannot settle
// anything. The client, still there, keeps the file open, so the key is the one it is under: a last
// connection closed under another key would write the WAL's pages back unreadable.
const settle = ({ client, path, key }: HeldFile): void => {
  if (client.deref() === undefined || !existsSync(path)) return;
  const Database = libsqlNative();
  if (Database === null) return;
  const encryptionKey = key();
  const database = new Database(path, encryptionKey === undefined ? {} : { encryptionKey });
  try {
    for (const statement of SETTLE_WAL) database.exec(statement);
  } finally {
    database.close();
  }
};

const settleAll = (): void => {
  for (const file of inUse) {
    try {
      settle(file);
    } catch {
      // One that fails leaves the others to, and its WAL as it was.
    }
  }
};

// Settles the file if the process exits before what this returns is called.
export const settleAtExit: SettleAtExitFunction = ({ client, path, key }) => {
  if (inUse.size === 0) {
    process.off("exit", settleAll);
    process.once("exit", settleAll);
  }
  const file: HeldFile = { client: new WeakRef(client), path, key };
  inUse.add(file);
  return () => {
    inUse.delete(file);
  };
};
