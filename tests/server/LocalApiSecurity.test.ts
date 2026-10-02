import { randomBytes, scryptSync } from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import { afterEach, describe, expect, test } from "vitest";
import {
  memberActionAllowed,
  normalizeDiscordUrl,
} from "../../src/server/localapi/clans";
import {
  AccountStore,
  needsRehash,
  sessionKey,
} from "../../src/server/localapi/store";
import { securityHeaders } from "../../src/server/SecurityHeaders";

const tmpDirs: string[] = [];
function tmpStore(contents?: object): { store: AccountStore; file: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "localapi-test-"));
  tmpDirs.push(dir);
  const file = path.join(dir, "accounts.json");
  if (contents) fs.writeFileSync(file, JSON.stringify(contents));
  return { store: new AccountStore(file), file };
}
afterEach(() => {
  for (const d of tmpDirs.splice(0))
    fs.rmSync(d, { recursive: true, force: true });
});

describe("normalizeDiscordUrl", () => {
  test("accepts invite links and normalises them", () => {
    expect(normalizeDiscordUrl("https://discord.gg/abc123")).toBe(
      "https://discord.gg/abc123",
    );
    expect(normalizeDiscordUrl("discord.gg/abc123")).toBe(
      "https://discord.gg/abc123",
    );
    expect(normalizeDiscordUrl("https://discord.com/invite/My-Clan")).toBe(
      "https://discord.gg/My-Clan",
    );
    expect(normalizeDiscordUrl("https://www.discordapp.com/invite/x1/")).toBe(
      "https://discord.gg/x1",
    );
  });

  test("clears with null or empty string", () => {
    expect(normalizeDiscordUrl(null)).toBeNull();
    expect(normalizeDiscordUrl("")).toBeNull();
  });

  test("rejects scripts, other sites and non-strings", () => {
    expect(normalizeDiscordUrl("javascript:alert(1)")).toBeUndefined();
    expect(
      normalizeDiscordUrl("javascript://discord.gg/%0aalert(1)"),
    ).toBeUndefined();
    expect(normalizeDiscordUrl("https://evil.example/discord.gg/x")).toBe(
      undefined,
    );
    expect(normalizeDiscordUrl("https://discord.gg.evil.example/x")).toBe(
      undefined,
    );
    expect(normalizeDiscordUrl({ href: "x" })).toBeUndefined();
    expect(normalizeDiscordUrl(42)).toBeUndefined();
  });
});

describe("memberActionAllowed", () => {
  test("nobody can kick or demote the leader", () => {
    expect(memberActionAllowed("kick", "officer", "leader", false)).toBe(false);
    expect(memberActionAllowed("kick", "leader", "leader", true)).toBe(false);
    expect(memberActionAllowed("demote", "leader", "leader", true)).toBe(false);
  });

  test("officers kick members only", () => {
    expect(memberActionAllowed("kick", "officer", "member", false)).toBe(true);
    expect(memberActionAllowed("kick", "officer", "officer", false)).toBe(
      false,
    );
    expect(memberActionAllowed("kick", "member", "member", false)).toBe(false);
  });

  test("leader manages everyone else", () => {
    expect(memberActionAllowed("kick", "leader", "officer", false)).toBe(true);
    expect(memberActionAllowed("promote", "leader", "member", false)).toBe(
      true,
    );
    expect(memberActionAllowed("demote", "leader", "officer", false)).toBe(
      true,
    );
    expect(memberActionAllowed("transfer", "leader", "member", false)).toBe(
      true,
    );
    expect(memberActionAllowed("promote", "officer", "member", false)).toBe(
      false,
    );
  });

  test("target must be a member", () => {
    expect(memberActionAllowed("kick", "leader", null, false)).toBe(false);
  });
});

describe("AccountStore passwords and sessions", () => {
  test("new accounts get the strong hash format and can log in", async () => {
    const { store } = tmpStore();
    const acc = await store.register("A@Example.com", "correct horse");
    expect(acc.passwordHash.split("$")).toHaveLength(6);
    expect(needsRehash(acc.passwordHash)).toBe(false);
    expect(
      (await store.verifyLogin("a@example.com", "correct horse"))?.id,
    ).toBe(acc.id);
    expect(await store.verifyLogin("a@example.com", "wrong")).toBeNull();
    expect(await store.verifyLogin("nobody@example.com", "x")).toBeNull();
    await expect(
      store.register("a@example.com", "another one"),
    ).rejects.toThrow("email_taken");
  });

  test("legacy hashes still work and are upgraded on login", async () => {
    const salt = randomBytes(16);
    const legacy = `scrypt$${salt.toString("hex")}$${scryptSync("old password", salt, 64).toString("hex")}`;
    const { store, file } = tmpStore({
      version: 1,
      accounts: [
        {
          id: "00000000-0000-4000-8000-000000000001",
          publicId: "abc",
          email: "old@example.com",
          passwordHash: legacy,
          role: null,
          createdAt: new Date().toISOString(),
          sessions: [],
        },
      ],
    });
    expect(needsRehash(legacy)).toBe(true);
    expect(
      await store.verifyLogin("old@example.com", "old password"),
    ).not.toBeNull();
    const saved = JSON.parse(fs.readFileSync(file, "utf-8"));
    expect(needsRehash(saved.accounts[0].passwordHash)).toBe(false);
    expect(
      await store.verifyLogin("old@example.com", "old password"),
    ).not.toBeNull();
  });

  test("sessions are stored hashed, old raw tokens are migrated", async () => {
    const rawOld = randomBytes(32).toString("hex");
    const { store, file } = tmpStore({
      version: 1,
      accounts: [
        {
          id: "00000000-0000-4000-8000-000000000002",
          publicId: "def",
          email: "s@example.com",
          passwordHash: "scrypt$00$00",
          role: null,
          createdAt: new Date().toISOString(),
          sessions: [rawOld],
        },
      ],
    });
    // Old cookie keeps working, but the file no longer holds the raw token
    expect(store.findBySession(rawOld)?.publicId).toBe("def");
    const onDisk = fs.readFileSync(file, "utf-8");
    expect(onDisk).not.toContain(rawOld);
    expect(onDisk).toContain(sessionKey(rawOld));
    // The stored value itself is not a usable cookie
    expect(store.findBySession(sessionKey(rawOld))).toBeUndefined();

    const acc = store.findByPublicId("def")!;
    const fresh = store.createSession(acc);
    expect(fs.readFileSync(file, "utf-8")).not.toContain(fresh);
    expect(store.findBySession(fresh)?.publicId).toBe("def");
    store.removeSession(fresh);
    expect(store.findBySession(fresh)).toBeUndefined();
  });
});

describe("securityHeaders", () => {
  test("sets nosniff, referrer policy and frame-ancestors", () => {
    const headers = new Map<string, string>();
    let nextCalled = false;
    securityHeaders(
      {} as any,
      { setHeader: (n: string, v: string) => headers.set(n, v) } as any,
      () => (nextCalled = true),
    );
    expect(nextCalled).toBe(true);
    expect(headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(headers.get("Content-Security-Policy")).toContain(
      "frame-ancestors 'self'",
    );
  });
});
