// Asks npm, per package, whether this workflow run is an accepted trusted
// publisher, without publishing anything. Runs before the publish loop so a
// missing or mismatched entry on npmjs.com fails the release before the first
// upload instead of part-way through it.
import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const REGISTRY = "https://registry.npmjs.org";
const AUDIENCE = "npm:registry.npmjs.org";
const CLAIMS = [
  "repository",
  "repository_owner",
  "repository_id",
  "repository_owner_id",
  "workflow_ref",
  "ref",
  "environment",
  "runner_environment",
];

const requestUrl = process.env.ACTIONS_ID_TOKEN_REQUEST_URL;
const requestToken = process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
if (!requestUrl || !requestToken) {
  console.error("no OIDC token endpoint; this job needs `id-token: write`");
  process.exit(1);
}

const idTokenResponse = await fetch(`${requestUrl}&audience=${encodeURIComponent(AUDIENCE)}`, {
  headers: { authorization: `Bearer ${requestToken}` },
});
if (!idTokenResponse.ok) {
  console.error(`GitHub refused to issue an OIDC token (status ${idTokenResponse.status})`);
  process.exit(1);
}
const idToken = (await idTokenResponse.json()).value;
console.log(`::add-mask::${idToken}`);

const claims = JSON.parse(Buffer.from(idToken.split(".")[1], "base64url").toString("utf8"));
console.log("This run identifies itself to npm as:");
for (const claim of CLAIMS) {
  console.log(`  ${claim.padEnd(20)} ${claims[claim] ?? "(not set)"}`);
}
console.log("The Trusted Publisher entry of each package on npmjs.com must match these.\n");

const packagesDirectory = fileURLToPath(new URL("../packages/", import.meta.url));
const rejected = [];
for (const entry of await readdir(packagesDirectory, { withFileTypes: true })) {
  if (!entry.isDirectory()) continue;
  const manifest = JSON.parse(
    await readFile(join(packagesDirectory, entry.name, "package.json"), "utf8"),
  );
  if (manifest.private) continue;
  const label = `${manifest.name}@${manifest.version}`;
  const escapedName = manifest.name.replace("/", "%2f");

  const published = await fetch(`${REGISTRY}/${escapedName}/${manifest.version}`);
  if (published.ok) {
    console.log(`skip      ${label} (already on the registry)`);
    continue;
  }

  const exchange = await fetch(`${REGISTRY}/-/npm/v1/oidc/token/exchange/package/${escapedName}`, {
    method: "POST",
    headers: { authorization: `Bearer ${idToken}` },
  });
  if (exchange.ok) {
    // The short-lived publish token is never used here; keep it out of the log.
    const token = (await exchange.json()).token;
    if (token) console.log(`::add-mask::${token}`);
    console.log(`accepted  ${label}`);
  } else {
    const detail = (await exchange.text()).slice(0, 200).replaceAll("\n", " ");
    console.log(`REJECTED  ${label} (status ${exchange.status}) ${detail}`);
    rejected.push(manifest.name);
  }
}

if (rejected.length > 0) {
  console.error(
    `\nnpm does not accept this workflow as a trusted publisher for: ${rejected.join(", ")}. ` +
      "Add or correct the Trusted Publisher entry in each package's settings on npmjs.com.",
  );
  process.exit(1);
}
console.log("\nnpm accepts this workflow for every package that needs publishing");
