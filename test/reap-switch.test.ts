/**
 * The reaper's release switch, driven through the real script.
 *
 * scripts/reap-leases.ts runs on import, so it is spawned with a preload that
 * replaces `fetch`: one live lease whose PR is merged, which is exactly the
 * lease a releasing sweep takes. What matters is whether /reap is ever called.
 */
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("../scripts/reap-leases.ts", import.meta.url));

const STUB = `
  globalThis.fetch = async (url) => {
    const u = new URL(String(url));
    const json = (body) => ({
      ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body),
    });
    if (u.hostname === "www.dolthub.com") {
      const sql = u.searchParams.get("q");
      const rows = /DOLT_HASHOF|dolt_log/.test(sql) ? [{ commit_hash: "kga06dqt7p5iqt491r1gl393bagl1p7l" }]
        : /repository, number/.test(sql) ? [{ item_id: "ITEM_A", repository: "demo", number: "7" }]
        : /closed_at IS NULL/.test(sql) ? [{ item_id: "ITEM_A" }]
        : [];
      return json({ query_execution_status: "Success", rows });
    }
    if (u.hostname === "api.github.com") return json({ state: "closed", merged: true });
    if (u.pathname === "/status") {
      return json({
        holder: "seat-a", fencing: 3, expiresAt: Date.now() + 60000, live: true,
        referent: { kind: "pr", id: "bounded-systems/demo#12" },
      });
    }
    if (u.pathname === "/reap") {
      console.log("POSTED /reap");
      return json({ reaped: true, holder: "seat-a", fencing: 3 });
    }
    throw new Error("unexpected fetch " + u);
  };
`;

function sweep(apply: string | undefined): { status: number | null; stdout: string; ledger: Record<string, unknown> } {
  const env: NodeJS.ProcessEnv = { ...process.env, FDS_CLAIM_ENDPOINT: "https://lease.test" };
  delete env.FDS_REAP_APPLY;
  if (apply !== undefined) env.FDS_REAP_APPLY = apply;
  const r = spawnSync(
    process.execPath,
    ["--import", `data:text/javascript,${encodeURIComponent(STUB)}`, SCRIPT],
    { env, encoding: "utf8" },
  );
  const line = /^FDS-REAP-RESULT (.*)$/m.exec(r.stdout);
  assert.ok(line, `no verdict line (exit ${r.status}, ${r.signal}); stdout: ${r.stdout}; stderr: ${r.stderr}`);
  return { status: r.status, stdout: r.stdout, ledger: JSON.parse(line[1]!) as Record<string, unknown> };
}

test("reap-leases: without the switch it lists the lease and never calls /reap", () => {
  // "" is what an unset Actions variable becomes; the others are near misses.
  for (const value of [undefined, "", "0", "true"]) {
    const r = sweep(value);
    assert.equal(r.status, 0);
    assert.doesNotMatch(r.stdout, /POSTED \/reap/, `FDS_REAP_APPLY=${value}`);
    assert.match(
      r.stdout,
      /^reap-leases: would release demo#7 \(ITEM_A\), held by seat-a, tied to bounded-systems\/demo#12: merged$/m,
    );
    assert.match(r.stdout, /^::notice title=reap-leases report only::nothing released; 1 lease/m);
    assert.equal(r.ledger.wouldReap, 1);
    assert.equal(r.ledger.reaped, 0);
  }
});

test("reap-leases: with FDS_REAP_APPLY=1 the same lease is released, once", () => {
  const r = sweep("1");
  assert.equal(r.status, 0);
  assert.equal(r.stdout.match(/POSTED \/reap/g)?.length, 1);
  assert.doesNotMatch(r.stdout, /would release/);
  assert.equal(r.ledger.reaped, 1);
  assert.equal(r.ledger.wouldReap, 0);
});
