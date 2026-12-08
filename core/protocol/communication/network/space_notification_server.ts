import {
	createServer,
	type IncomingMessage,
	type ServerResponse,
} from "node:http";
import {
	NotificationRefused,
	type SpaceNotificationReceiver,
} from "./space_sync.js";

// The endpoint space hosts call for a process that follows spaces by push (SpaceSync):
// com.atproto.space.confirmRegistration and notifySpaceUpdate. No authentication beyond the token
// in each body, which only we and the space host know.
// Used by: the coordinator's XRPC server (runtime/xrpc_server.ts), the demo runner's event stream
// (demo/autonomous_taxi/event_stream.ts), and on its own where neither runs (tests)

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Constants
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

export const CONFIRM_REGISTRATION = "com.atproto.space.confirmRegistration";
export const NOTIFY_SPACE_UPDATE = "com.atproto.space.notifySpaceUpdate";

// A notification is a few hundred bytes
const MAX_BODY_BYTES = 16 * 1024;

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Server
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

export interface RunningNotificationServer {
	readonly port: number;
	close(): Promise<void>;
}

// Listen on the port (0: any free one) for the space hosts' calls
export function startSpaceNotificationServer(
	receiver: SpaceNotificationReceiver,
	port: number,
): Promise<RunningNotificationServer> {
	const server = createServer((request, response) => {
		if (!isNotificationCall(request)) {
			answer(response, 404, { error: "NotFound" });
			return;
		}
		handleNotification(receiver, request, response);
	});
	return new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(port, () => {
			const address = server.address();
			resolve({
				port:
					typeof address === "object" && address !== null ? address.port : port,
				close: () =>
					new Promise((done) => {
						server.closeAllConnections();
						server.close(() => done());
					}),
			});
		});
	});
}

// Whether a request is one of the two calls, for a server that serves other things too
export function isNotificationCall(request: IncomingMessage): boolean {
	const path = new URL(request.url ?? "/", "http://localhost").pathname;
	return (
		path === `/xrpc/${CONFIRM_REGISTRATION}` ||
		path === `/xrpc/${NOTIFY_SPACE_UPDATE}`
	);
}

// Answer one of the two calls (isNotificationCall)
export function handleNotification(
	receiver: SpaceNotificationReceiver,
	request: IncomingMessage,
	response: ServerResponse,
): void {
	answerNotification(receiver, request, response).catch(() => {
		if (!response.headersSent) {
			answer(response, 500, { error: "InternalServerError" });
		}
	});
}

async function answerNotification(
	receiver: SpaceNotificationReceiver,
	request: IncomingMessage,
	response: ServerResponse,
): Promise<void> {
	const path = new URL(request.url ?? "/", "http://localhost").pathname;
	if (request.method !== "POST") {
		answer(response, 405, { error: "MethodNotAllowed" });
		return;
	}
	let input: unknown;
	try {
		input = JSON.parse(await readBody(request));
	} catch {
		answer(response, 400, { error: "InvalidRequest", message: "Not JSON" });
		return;
	}
	try {
		if (path === `/xrpc/${CONFIRM_REGISTRATION}`) {
			answer(response, 200, receiver.confirmRegistration(input));
		} else {
			receiver.notifySpaceUpdate(input);
			response.writeHead(200).end();
		}
	} catch (error) {
		if (!(error instanceof NotificationRefused)) {
			throw error;
		}
		answer(response, 400, { error: "InvalidRequest", message: error.message });
	}
}

function answer(response: ServerResponse, status: number, body: unknown): void {
	response
		.writeHead(status, { "content-type": "application/json" })
		.end(JSON.stringify(body));
}

async function readBody(request: IncomingMessage): Promise<string> {
	const chunks: Buffer[] = [];
	let length = 0;
	for await (const chunk of request) {
		length += (chunk as Buffer).length;
		if (length > MAX_BODY_BYTES) {
			throw new Error("Body too large");
		}
		chunks.push(chunk as Buffer);
	}
	return Buffer.concat(chunks).toString("utf8");
}
