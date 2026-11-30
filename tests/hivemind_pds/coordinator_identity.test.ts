import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { emailTokenFromPdsData } from "../../core/hivemind_pds/coordinator_identity.js";
import type { Did } from "../../core/protocol/interfaces/internal/types.js";

// Reading the PLC-operation token from a PDS's data folder, for a PDS that sends no email
// (scripts/set_up_coordinator.ts). Publishing itself runs against a real PDS in
// tests/coordinator/published_identity.test.ts and tests/e2e/, through start_local.ts.

const COORDINATOR = "did:plc:coordinator" as Did;

// A data folder whose account.sqlite has the PDS's email_token table
function pdsData(rows: Array<[purpose: string, did: string, token: string]>) {
	const folder = mkdtempSync(path.join(tmpdir(), "hivemind-pds-data-"));
	const database = new DatabaseSync(path.join(folder, "account.sqlite"));
	database.exec(
		"CREATE TABLE email_token (purpose TEXT, did TEXT, token TEXT, requestedAt TEXT, PRIMARY KEY (purpose, did))",
	);
	const insert = database.prepare(
		"INSERT INTO email_token (purpose, did, token, requestedAt) VALUES (?, ?, ?, ?)",
	);
	for (const [purpose, did, token] of rows) {
		insert.run(purpose, did, token, "2026-11-30T12:00:00.000Z");
	}
	database.close();
	return folder;
}

test("the coordinator's PLC operation token is read from the PDS's account database", async () => {
	const folder = pdsData([
		["plc_operation", COORDINATOR, "abcde-12345"],
		["confirm_email", COORDINATOR, "other-token"],
		["plc_operation", "did:plc:someoneelse", "not-ours"],
	]);
	assert.equal(
		await emailTokenFromPdsData(folder, COORDINATOR)(),
		"abcde-12345",
	);
});

test("without a token for the coordinator it says where it looked", async () => {
	const folder = pdsData([]);
	await assert.rejects(
		emailTokenFromPdsData(folder, COORDINATOR)(),
		/No PLC operation token for did:plc:coordinator/,
	);
});
