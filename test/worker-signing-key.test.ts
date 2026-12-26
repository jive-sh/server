import { expect, test } from "bun:test";
import { fromBase64Url } from "../convex/model/tokens";
import { signWorkerToken } from "../convex/model/workerSigningKey";
import { workerSigningFixture } from "./worker-signing-fixture";
import { firstOf, nthOf } from "./support/calls";
import { Effect, Option } from "effect";

test("worker tokens are scoped to their organization, purpose and ten-minute lifetime", async () => {
  const sealingKey = { version: 1, key: crypto.getRandomValues(new Uint8Array(32)) };
  const activeKey = await workerSigningFixture("jive-sh", sealingKey);
  const input = {
    maybeActiveKey: Option.some(activeKey),
    sealingKey,
    organization: "jive-sh",
    account: "owner",
    device: "device",
    deviceName: "computer",
    purpose: "intake" as const,
    now: 1000,
    sessionExpiresAt: 1_000_000,
  };
  const { token, expiresAt } = await Effect.runPromise(signWorkerToken(input));
  const parts = token.split(".");
  const [header, payload, signature] = [firstOf(parts), nthOf(parts, 1), nthOf(parts, 2)] as const;
  expect(JSON.parse(new TextDecoder().decode(fromBase64Url(payload)))).toMatchObject({
    organization: "jive-sh",
    aud: "jive-organization:jive-sh",
    device: "device",
    purpose: "intake",
    workflows: ["skillRefinement"],
    iat: 1,
    exp: 601,
  });
  expect(expiresAt).toBe(601000);
  const key = await crypto.subtle.importKey("jwk", { ...activeKey.publicKey }, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  expect(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, fromBase64Url(signature), new TextEncoder().encode(header + "." + payload))).toBe(
    true,
  );
  await expect(Effect.runPromise(signWorkerToken({ ...input, organization: "another-org" }))).rejects.toThrow("No active worker signing key");
  await expect(Effect.runPromise(signWorkerToken({ ...input, maybeActiveKey: Option.none() }))).rejects.toThrow("No active worker signing key");
});
