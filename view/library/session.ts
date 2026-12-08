import { DEFAULT_VIEW_CONFIG } from "../view_config";

// The page's sign-in at the demo runner (demo/autonomous_taxi/user_sessions.ts): the demo's user
// and password and a name for the session. The runner keeps the session in a cookie the browser
// sends with every request of the page; nothing of it is stored here.
// Used by: components/demo_view.tsx, components/sign_in.tsx

// What the runner says of this browser: signed in under a name, not signed in, or no answer
export type SessionCheck =
	| { signedIn: true; name: string }
	| { signedIn: false }
	| { unreachable: true };

export interface SignInForm {
	user: string;
	password: string;
	name: string;
}

// Whether this browser is signed in, and as whom
export async function currentSession(): Promise<SessionCheck> {
	try {
		const response = await fetch(DEFAULT_VIEW_CONFIG.sessionUrl, {
			cache: "no-store",
		});
		if (response.status === 401) {
			return { signedIn: false };
		}
		if (!response.ok) {
			return { unreachable: true };
		}
		const { name } = (await response.json()) as { name: string };
		return { signedIn: true, name };
	} catch {
		return { unreachable: true };
	}
}

// Sign in: the name the session got (Thomas1 where Thomas was taken), or why not
export async function signIn(
	form: SignInForm,
): Promise<{ name: string } | { refusal: string }> {
	try {
		const response = await fetch(DEFAULT_VIEW_CONFIG.sessionUrl, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(form),
		});
		if (response.ok) {
			return (await response.json()) as { name: string };
		}
		return {
			refusal:
				(await response.text()) || `The runner answered ${response.status}`,
		};
	} catch {
		return { refusal: "The demo runner cannot be reached" };
	}
}

// Sign out: the session ends at once and its rider is taken down
export async function signOut(): Promise<void> {
	try {
		await fetch(DEFAULT_VIEW_CONFIG.sessionUrl, { method: "DELETE" });
	} catch {
		// The runner is gone: the session ends with it, or once it is idle
	}
}
