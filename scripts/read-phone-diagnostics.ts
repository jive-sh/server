import { createCipheriv, createPublicKey, publicEncrypt, randomBytes } from "node:crypto";

const recipient = process.env.REPORT_PUBLIC_KEY;
const username = process.env.REPORT_USERNAME;
if (recipient === undefined || username === undefined) throw new Error("Supply a public key and an account handle.");
const publicKey = createPublicKey(Buffer.from(recipient, "base64"));
if (publicKey.asymmetricKeyType !== "rsa" || (publicKey.asymmetricKeyDetails?.modulusLength ?? 0) < 2048) {
  throw new Error("Supply an RSA key of at least 2048 bits.");
}

const result = Bun.spawnSync([
  "bunx", "convex", "run", "appCrashReports:forPhoneCheckIns", JSON.stringify({ username }),
], { stdout: "pipe", stderr: "pipe" });
if (result.exitCode !== 0) throw new Error("The production phone diagnostics query failed.");
const key = randomBytes(32);
const iv = randomBytes(12);
const cipher = createCipheriv("aes-256-gcm", key, iv);
const ciphertext = Buffer.concat([cipher.update(result.stdout), cipher.final()]);
const parts = [publicEncrypt({ key: publicKey, oaepHash: "sha256" }, key), iv, cipher.getAuthTag(), ciphertext];
console.log("Encrypted phone diagnostics", parts.map((part) => part.toString("base64")).join("."));
