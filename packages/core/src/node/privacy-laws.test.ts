import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigurationError } from "../contracts/errors.ts";
import { loadPrivacyLaws } from "./privacy-laws.ts";

const made: string[] = [];
const projectWith = async (personalData?: string): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), "bounda-laws-"));
  made.push(root);
  if (personalData !== undefined) {
    await writeFile(join(root, "bounda.personal-data.ts"), personalData);
  }
  return root;
};

afterEach(async () => {
  for (const root of made.splice(0)) await rm(root, { recursive: true, force: true });
});

describe("loadPrivacyLaws", () => {
  it("is the GDPR alone for a project without a bounda.personal-data.ts", async () => {
    expect(await loadPrivacyLaws({ root: await projectWith() })).toEqual(["gdpr"]);
  });

  it("is what the file names, read without anything else of the project", async () => {
    const root = await projectWith(
      'export const laws = ["gdpr"] as const;\nexport const categories = {};\n',
    );
    expect(await loadPrivacyLaws({ root })).toEqual(["gdpr"]);
  });

  it("reads the file of the working directory without a root", async () => {
    const root = await projectWith("export const laws = [];\n");
    // Not `process.chdir`, which a worker thread refuses.
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(root);
    try {
      await expect(loadPrivacyLaws()).rejects.toThrow(ConfigurationError);
      expect(cwd).toHaveBeenCalled();
    } finally {
      cwd.mockRestore();
    }
  });

  it.each([
    [
      "names none",
      "export const laws = [];\n",
      'bounda.personal-data.ts must export laws, the privacy laws the app is under, at least one of "gdpr", "uk-gdpr", "fadp", "lgpd", "ccpa"',
    ],
    [
      "exports none",
      "export const categories = {};\n",
      'bounda.personal-data.ts must export laws, the privacy laws the app is under, at least one of "gdpr", "uk-gdpr", "fadp", "lgpd", "ccpa"',
    ],
    [
      "names one Bounda does not admit",
      'export const laws = ["gdpr", "pipeda"];\n',
      'bounda.personal-data.ts: laws names "pipeda", which Bounda does not admit; it admits "gdpr", "uk-gdpr", "fadp", "lgpd", "ccpa"',
    ],
  ])("refuses, in the words of the app's start, a file that %s", async (_, source, refusal) => {
    await expect(loadPrivacyLaws({ root: await projectWith(source) })).rejects.toThrow(
      new ConfigurationError(refusal),
    );
  });

  it("rejects with what the file throws when it does not import", async () => {
    const root = await projectWith('throw new Error("personal data does not import");\n');
    await expect(loadPrivacyLaws({ root })).rejects.toThrow("personal data does not import");
  });
});
