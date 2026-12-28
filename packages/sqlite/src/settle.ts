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
  readonly path: string;
  readonly opens: FileInUse["opens"];
}

// The file libSQL opens for a URL, whose path it decodes. Resolved now: the process may change its
// working directory before it exits. SQLite drops the slash a URL puts before a Windows drive.
const pathOf = (url: string): string => {
  const path = decodeURIComponent(
    url.replace(/^file:(?:\/\/[^/?#]*)?/, "").replace(/[?#].*$/s, ""),
  );
  return resolve(process.platform === "win32" ? path.replace(/^\/(?=[a-z]:)/i, "") : path);
};

const inUse = new Set<HeldFile>();

// On a connection of its own, since the client's may be inside a transaction, which cannot settle
// anything. The client's is still open, even just collected, so this one is never the last: a last
// connection closed under a key no longer the file's would write the WAL's pages back unreadable.
const settle = ({ path, opens }: HeldFile): void => {
  if (!existsSync(path)) return;
  const Database = libsqlNative();
  if (Database === null) return;
  const database = new Database(path, opens.key === undefined ? {} : { encryptionKey: opens.key });
  try {
    for (const statement of SETTLE_WAL) database.exec(statement);
  } finally {
    database.close();
  }
};

const trySettling = (file: HeldFile): void => {
  try {
    settle(file);
  } catch {
    // Its WAL stays as it was, and the other files are settled all the same.
  }
};

// A client dropped without closing: its connection closes only at a later collection, which may not
// come before the process ends.
const collected = new FinalizationRegistry<HeldFile>((file) => {
  if (inUse.delete(file)) trySettling(file);
});

// What the process does as it exits.
export const settleFilesInUse = (): void => {
  for (const file of inUse) trySettling(file);
};

// Settles the file if the process exits before what this returns is called.
export const settleAtExit: SettleAtExitFunction = ({ client, url, opens }) => {
  if (inUse.size === 0) {
    process.off("exit", settleFilesInUse);
    process.once("exit", settleFilesInUse);
  }
  const file: HeldFile = { path: pathOf(url), opens };
  inUse.add(file);
  collected.register(client, file, file);
  return () => {
    inUse.delete(file);
    collected.unregister(file);
  };
};
