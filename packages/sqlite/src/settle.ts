import { existsSync } from "node:fs";
import { resolve } from "node:path";
import type { Client } from "@libsql/client";
import { libsqlNative } from "./close-once.ts";

// Moves what the WAL holds into the file, so that a copy of the file alone has it all. libSQL would
// do so as it closes the last connection, but the connection of a closed client lives until it is
// collected, and Bun ends a process without collecting anything. It waits for nobody: what another
// connection still reads or writes stays in the WAL, for that one to move.
export const SETTLE_WAL = ["PRAGMA busy_timeout = 0", "PRAGMA wal_checkpoint(TRUNCATE)"] as const;

export interface FileInUse {
  readonly client: Client;
  /**
   * The `file:` URL the client opened.
   */
  readonly url: string;
  /**
   * The key the file opens under now, `undefined` in the clear.
   */
  readonly opens: { readonly key: string | undefined };
}

export interface SettleAtExitFunction {
  (file: FileInUse): () => void;
}

// Nothing here may hold the client, or one dropped without closing would never be collected.
interface HeldFile {
  readonly client: WeakRef<Client>;
  readonly path: string;
  readonly opens: FileInUse["opens"];
}

// The file libSQL opens for a URL, whose path it decodes. Resolved now: the process may change its
// working directory before it exits.
const pathOf = (url: string): string =>
  resolve(decodeURIComponent(url.replace(/^file:(?:\/\/[^/?#]*)?/, "").replace(/[?#].*$/s, "")));

const inUse = new Set<HeldFile>();
const collected = new FinalizationRegistry<HeldFile>((file) => inUse.delete(file));

// On a connection of its own, since the client's may be inside a transaction, which cannot settle
// anything. The client, still there, keeps the file open, so the key is the one it is under: a last
// connection closed under another key would write the WAL's pages back unreadable.
const settle = ({ client, path, opens }: HeldFile): void => {
  if (client.deref() === undefined || !existsSync(path)) return;
  const Database = libsqlNative();
  if (Database === null) return;
  const database = new Database(path, opens.key === undefined ? {} : { encryptionKey: opens.key });
  try {
    for (const statement of SETTLE_WAL) database.exec(statement);
  } finally {
    database.close();
  }
};

// What the process does as it exits.
export const settleFilesInUse = (): void => {
  for (const file of inUse) {
    try {
      settle(file);
    } catch {
      // One that fails leaves the others to, and its WAL as it was.
    }
  }
};

// Settles the file if the process exits before what this returns is called.
export const settleAtExit: SettleAtExitFunction = ({ client, url, opens }) => {
  if (inUse.size === 0) {
    process.off("exit", settleFilesInUse);
    process.once("exit", settleFilesInUse);
  }
  const file: HeldFile = { client: new WeakRef(client), path: pathOf(url), opens };
  inUse.add(file);
  collected.register(client, file, file);
  return () => {
    inUse.delete(file);
    collected.unregister(file);
  };
};
