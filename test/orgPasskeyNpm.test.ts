import { expect, test } from "bun:test";
import { seal } from "jive-abstract-connector";
import { readOrgPasskeyNpmRequest } from "../convex/model/orgPasskeyNpm";

const key = `1:${Buffer.alloc(32, 5).toString("base64")}`;
const now = 1_700_000_000_000;

const bodyFor = async (plaintext: unknown, organizationId = "org-1") => {
  const sealed = await seal(key, JSON.stringify(plaintext), `npm-org-passkey:${organizationId}`);
  if (typeof sealed === "string") throw new Error(sealed);
  return { organizationId, keyVersion: sealed.keyVersion, sealed: sealed.sealed };
};

test("opens a sealed npm ceremony and rejects a seal that does not check", async () => {
  const challenge = Buffer.alloc(69, 7).toString("base64url");
  const accepted = await readOrgPasskeyNpmRequest(await bodyFor({
    organizationId: "org-1",
    rpId: "www.npmjs.com",
    challenge,
    exp: now + 60_000,
  }), key, now);
  expect(accepted?.organizationId).toBe("org-1");
  expect(accepted?.challenge).toEqual(Buffer.from(challenge, "base64url"));

  const swapped = await bodyFor({
    organizationId: "org-1", rpId: "www.npmjs.com", challenge, exp: now + 60_000,
  }, "org-1");
  expect(await readOrgPasskeyNpmRequest({ ...swapped, organizationId: "org-2" }, key, now)).toBeNull();
  expect(await readOrgPasskeyNpmRequest(await bodyFor({
    organizationId: "org-1", rpId: "example.com", challenge, exp: now + 60_000,
  }), key, now)).toBeNull();
  expect(await readOrgPasskeyNpmRequest(await bodyFor({
    organizationId: "org-1", rpId: "www.npmjs.com", challenge, exp: now - 1,
  }), key, now)).toBeNull();
  expect(await readOrgPasskeyNpmRequest(await bodyFor({
    organizationId: "org-1", rpId: "www.npmjs.com", challenge: Buffer.alloc(16).toString("base64url"), exp: now + 60_000,
  }), key, now)).toBeNull();
  expect(await readOrgPasskeyNpmRequest(null, key, now)).toBeNull();
  expect(await readOrgPasskeyNpmRequest(await bodyFor({
    organizationId: "org-1", rpId: "www.npmjs.com", challenge, exp: now + 60_000,
  }), `1:${Buffer.alloc(32, 9).toString("base64")}`, now)).toBeNull();
});
