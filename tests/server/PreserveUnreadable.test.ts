import fs from "fs";
import os from "os";
import path from "path";
import { preserveUnreadable } from "../../src/server/localapi/preserve";

describe("preserveUnreadable", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "cf-preserve-"));
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  test("a missing file is the normal first run: nothing happens", () => {
    const file = path.join(dir, "accounts.json");
    preserveUnreadable(file, Object.assign(new Error("x"), { code: "ENOENT" }));
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  test("a broken file is copied aside before anything can overwrite it", () => {
    const file = path.join(dir, "accounts.json");
    fs.writeFileSync(file, '{"accounts": [ broken');
    preserveUnreadable(file, new SyntaxError("bad json"));
    const copies = fs
      .readdirSync(dir)
      .filter((f) => f.startsWith("accounts.json.unreadable-"));
    expect(copies).toHaveLength(1);
    expect(fs.readFileSync(path.join(dir, copies[0]), "utf-8")).toBe(
      '{"accounts": [ broken',
    );
  });
});
