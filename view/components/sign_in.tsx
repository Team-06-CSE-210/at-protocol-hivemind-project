"use client";

import { type FormEvent, useState } from "react";
import { signIn } from "../library/session";

// The page before the demo: the demo's user and password, as the site's password prompt had them,
// and a name for this session. The name is the person's for as long as the session lasts (until
// they sign out, or 15 minutes without a ride request); one taken already gets the first free
// number (Thomas1). Each session gets a rider of its own, whose pickup the others see on the map
// under that name.
// Used by: components/demo_view.tsx

// What the form is filled with at first: the demo's usual user
const DEFAULT_USER = "hivemind";
// As the runner allows (DemoConfig.users.maxNameLength)
const MAX_NAME_LENGTH = 20;

export default function SignIn({
	notice,
	onSignedIn,
}: {
	// Why the page shows the sign-in again (signed out, the session ended), if it does
	notice?: string;
	onSignedIn(name: string): void;
}) {
	const [user, setUser] = useState(DEFAULT_USER);
	const [password, setPassword] = useState("");
	const [name, setName] = useState("");
	const [refusal, setRefusal] = useState<string>();
	const [sending, setSending] = useState(false);

	const submit = async (event: FormEvent) => {
		event.preventDefault();
		setSending(true);
		setRefusal(undefined);
		const result = await signIn({ user, password, name });
		setSending(false);
		if ("name" in result) {
			onSignedIn(result.name);
		} else {
			setRefusal(result.refusal);
		}
	};

	return (
		<main className="sign-in">
			<form className="sign-in__card" onSubmit={submit}>
				<h1 className="wordmark">Hivemind</h1>
				<p className="sign-in__lead">
					Autonomous taxis, San Diego · protocol view
				</p>
				{notice !== undefined && (
					<p className="sign-in__notice" role="status">
						{notice}
					</p>
				)}
				<label className="sign-in__field">
					<span>User</span>
					<input
						name="username"
						autoComplete="username"
						value={user}
						onChange={(event) => setUser(event.target.value)}
					/>
				</label>
				<label className="sign-in__field">
					<span>Password</span>
					<input
						name="password"
						type="password"
						autoComplete="current-password"
						value={password}
						onChange={(event) => setPassword(event.target.value)}
					/>
				</label>
				<label className="sign-in__field">
					<span>Your name for this session</span>
					<input
						name="session-name"
						autoComplete="nickname"
						maxLength={MAX_NAME_LENGTH}
						required
						value={name}
						onChange={(event) => setName(event.target.value)}
					/>
				</label>
				<p className="sign-in__hint">
					You get a rider of your own. Others see your pickup on the map under
					this name, never your destination. A name taken already gets a number
					(Thomas1). The session ends when you sign out, or after 15 minutes
					without a ride request.
				</p>
				{refusal !== undefined && (
					<p className="sign-in__refusal" role="alert">
						{refusal}
					</p>
				)}
				<button type="submit" className="primary-button" disabled={sending}>
					{sending ? "Signing in…" : "Sign in"}
				</button>
			</form>
		</main>
	);
}
