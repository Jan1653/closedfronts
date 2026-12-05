import {
  createHash,
  randomBytes,
  randomUUID,
  scrypt,
  timingSafeEqual,
  type ScryptOptions,
} from "crypto";
import fs from "fs";
import path from "path";
import { preserveUnreadable } from "./preserve";

// Minimal file-backed account store for the self-hosted localapi. Single
// process (one supervisord program), so in-memory state + write-through to a
// JSON file is enough; no external DB / native dependency. Stage 2/3 (games,
// leaderboard, clans) can migrate this to SQLite if data volume grows.

export interface Account {
  id: string; // uuid -> JWT sub (base64url-encoded)
  publicId: string; // stable public identifier (clans/leaderboard)
  email: string; // lowercased, unique
  passwordHash: string; // scrypt$N$r$p$salt$key (legacy: scrypt$salt$key)
  role: string | null;
  createdAt: string; // ISO
  // Opaque session tokens (httpOnly cookie) that can be exchanged for a JWT.
  // Stored only as "h:" + sha256(token): a leaked accounts.json does not hand
  // out working session cookies.
  sessions: string[];
  // Profile picture metadata; the actual bytes live in a single per-account file
  // (avatars/<publicId>.<ext>), so storage stays bounded to one small image per
  // account. Absent = no avatar.
  avatar?: { ext: string; updatedAt: string };
}

interface StoreData {
  version: 1;
  accounts: Account[];
}

// scrypt cost for new hashes. N=2^15 needs 32 MB per hash (Node's default is
// 2^14); maxmem leaves headroom. Older hashes are upgraded on the next login.
export const SCRYPT_PARAMS = { N: 1 << 15, r: 8, p: 1 };
const SCRYPT_MAXMEM = 64 * 1024 * 1024;
// Legacy hashes (scrypt$salt$key) were made with Node's defaults.
const LEGACY_PARAMS = { N: 1 << 14, r: 8, p: 1 };

function scryptAsync(
  password: string,
  salt: Buffer,
  keylen: number,
  params: { N: number; r: number; p: number },
): Promise<Buffer> {
  const opts: ScryptOptions = { ...params, maxmem: SCRYPT_MAXMEM };
  // Async on purpose: scryptSync blocked the whole localapi for every login.
  return new Promise((resolve, reject) =>
    scrypt(password, salt, keylen, opts, (err, key) =>
      err ? reject(err) : resolve(key),
    ),
  );
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const { N, r, p } = SCRYPT_PARAMS;
  const key = await scryptAsync(password, salt, 64, SCRYPT_PARAMS);
  return `scrypt$${N}$${r}$${p}$${salt.toString("hex")}$${key.toString("hex")}`;
}

function parseHash(stored: string): {
  params: { N: number; r: number; p: number };
  salt: Buffer;
  key: Buffer;
} | null {
  const parts = stored.split("$");
  if (parts[0] !== "scrypt") return null;
  if (parts.length === 3) {
    return {
      params: LEGACY_PARAMS,
      salt: Buffer.from(parts[1], "hex"),
      key: Buffer.from(parts[2], "hex"),
    };
  }
  if (parts.length !== 6) return null;
  const [N, r, p] = parts.slice(1, 4).map((x) => parseInt(x, 10));
  if (![N, r, p].every((x) => Number.isInteger(x) && x > 0)) return null;
  // Reject absurd stored costs instead of letting one record stall the server.
  if (N > 1 << 20 || r > 32 || p > 16) return null;
  return {
    params: { N, r, p },
    salt: Buffer.from(parts[4], "hex"),
    key: Buffer.from(parts[5], "hex"),
  };
}

export async function verifyPassword(
  password: string,
  stored: string,
): Promise<boolean> {
  const parsed = parseHash(stored);
  if (!parsed || parsed.key.length === 0) return false;
  const test = await scryptAsync(
    password,
    parsed.salt,
    parsed.key.length,
    parsed.params,
  );
  return parsed.key.length === test.length && timingSafeEqual(parsed.key, test);
}

/** True if the hash uses weaker settings than SCRYPT_PARAMS (or the old format). */
export function needsRehash(stored: string): boolean {
  const parsed = parseHash(stored);
  return (
    !parsed ||
    parsed.params.N < SCRYPT_PARAMS.N ||
    parsed.params.r < SCRYPT_PARAMS.r ||
    parsed.params.p < SCRYPT_PARAMS.p
  );
}

/** What is stored for a session token: never the token itself. */
export function sessionKey(token: string): string {
  return "h:" + createHash("sha256").update(token).digest("hex");
}

// Verified against for unknown emails, so a login takes the same time whether
// or not the account exists (no account probing via response time).
let dummyHash: Promise<string> | null = null;

// Short public id: 12 url-safe chars, collision-checked against the store.
function generatePublicId(existing: Set<string>): string {
  const alphabet = "123456789abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ";
  for (let attempt = 0; attempt < 1000; attempt++) {
    let id = "";
    const bytes = randomBytes(12);
    for (let i = 0; i < 12; i++) id += alphabet[bytes[i] % alphabet.length];
    if (!existing.has(id)) return id;
  }
  throw new Error("could not allocate public id");
}

export class AccountStore {
  private data: StoreData = { version: 1, accounts: [] };
  private readonly filePath: string;

  constructor(filePath: string) {
    this.filePath = filePath;
    this.load();
  }

  private load(): void {
    try {
      const raw = fs.readFileSync(this.filePath, "utf-8");
      const parsed = JSON.parse(raw) as StoreData;
      if (parsed && Array.isArray(parsed.accounts)) {
        this.data = { version: 1, accounts: parsed.accounts };
      } else {
        preserveUnreadable(this.filePath);
      }
    } catch (err) {
      // No file yet (first run): start empty and create on save. Anything
      // else is set aside first, so a save cannot wipe it.
      preserveUnreadable(this.filePath, err);
      return;
    }
    // Older stores kept raw session tokens: hash them in place. Existing
    // cookies keep working because lookups hash the presented token too.
    let migrated = false;
    for (const a of this.data.accounts) {
      if (!Array.isArray(a.sessions)) continue;
      a.sessions = a.sessions.map((s) => {
        if (s.startsWith("h:")) return s;
        migrated = true;
        return sessionKey(s);
      });
    }
    if (migrated) this.save();
  }

  private save(): void {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp`;
    // 0600: only the owner can read the store. Passwords are already scrypt
    // hashes (never plaintext), but the file also holds session tokens.
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), {
      encoding: "utf-8",
      mode: 0o600,
    });
    fs.renameSync(tmp, this.filePath); // atomic replace
  }

  findByEmail(email: string): Account | undefined {
    const key = email.trim().toLowerCase();
    return this.data.accounts.find((a) => a.email === key);
  }

  findById(id: string): Account | undefined {
    return this.data.accounts.find((a) => a.id === id);
  }

  findByPublicId(publicId: string): Account | undefined {
    return this.data.accounts.find((a) => a.publicId === publicId);
  }

  findBySession(session: string): Account | undefined {
    const key = sessionKey(session);
    return this.data.accounts.find((a) => a.sessions.includes(key));
  }

  // Creates an account. Throws "email_taken" if the email already exists.
  async register(email: string, password: string): Promise<Account> {
    const key = email.trim().toLowerCase();
    if (this.findByEmail(key)) {
      throw new Error("email_taken");
    }
    const passwordHash = await hashPassword(password);
    // Checked again: another registration may have won while hashing.
    if (this.findByEmail(key)) {
      throw new Error("email_taken");
    }
    const publicIds = new Set(this.data.accounts.map((a) => a.publicId));
    const account: Account = {
      id: randomUUID(),
      publicId: generatePublicId(publicIds),
      email: key,
      passwordHash,
      role: null,
      createdAt: new Date().toISOString(),
      sessions: [],
    };
    this.data.accounts.push(account);
    this.save();
    return account;
  }

  // Returns the account on correct credentials, otherwise null. Upgrades an
  // older (weaker) password hash on success.
  async verifyLogin(email: string, password: string): Promise<Account | null> {
    const account = this.findByEmail(email);
    if (!account) {
      dummyHash ??= hashPassword(randomBytes(16).toString("hex"));
      await verifyPassword(password, await dummyHash);
      return null;
    }
    if (!(await verifyPassword(password, account.passwordHash))) return null;
    if (needsRehash(account.passwordHash)) {
      account.passwordHash = await hashPassword(password);
      this.save();
    }
    return account;
  }

  // Issues a new opaque session token and stores (a hash of) it on the account.
  createSession(account: Account): string {
    const token = randomBytes(32).toString("hex");
    account.sessions.push(sessionKey(token));
    // Cap stored sessions so the list can't grow unbounded across logins.
    if (account.sessions.length > 20) {
      account.sessions = account.sessions.slice(-20);
    }
    this.save();
    return token;
  }

  removeSession(session: string): void {
    const account = this.findBySession(session);
    if (!account) return;
    const key = sessionKey(session);
    account.sessions = account.sessions.filter((s) => s !== key);
    this.save();
  }

  setAvatar(account: Account, ext: string): void {
    account.avatar = { ext, updatedAt: new Date().toISOString() };
    this.save();
  }

  clearAvatar(account: Account): void {
    delete account.avatar;
    this.save();
  }
}
