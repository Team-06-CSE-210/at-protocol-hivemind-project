// Time for the coordinator: the current time and timers for deadlines.
// The system clock runs in production; the manual clock lets tests jump to a deadline instead of
// waiting for it.

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Clock
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

export interface Clock {
	now(): Date;
	// Call `callback` at `at` (right away if that time has passed); returns a function that cancels it
	setTimer(at: Date, callback: () => void): () => void;
}

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// System Clock
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// Longest delay setTimeout accepts: 2^31 - 1 ms, about 24.8 days (Node.js timers documentation)
const MAX_TIMEOUT_MS = 2_147_483_647;

export const systemClock: Clock = {
	now: () => new Date(),
	setTimer(at, callback) {
		let handle: NodeJS.Timeout;
		// Armed again until the time has come: deadlines further away than setTimeout allows are
		// reached in steps, and a timeout that fires before Date.now() reaches its time (Node.js
		// does so by a millisecond now and then: about 2 in 100 timers, measured on Node.js 24)
		// waits out the rest. A callback therefore never sees now() before `at`: a deadline
		// compared with the clock has passed, and the next assignment round after `at` is not
		// `at` again
		const arm = () => {
			const remainingMs = at.getTime() - Date.now();
			if (remainingMs <= 0) {
				callback();
				return;
			}
			handle = setTimeout(arm, Math.min(remainingMs, MAX_TIMEOUT_MS));
		};
		// Never on the caller's stack, also for a time already reached
		handle = setTimeout(
			arm,
			Math.min(Math.max(0, at.getTime() - Date.now()), MAX_TIMEOUT_MS),
		);
		return () => clearTimeout(handle);
	},
};

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Manual Clock
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// Time only moves when a test moves it; due timers then run in deadline order. A timer set for a
// moment already reached runs on the next microtask.
export class ManualClock implements Clock {
	private current: Date;
	private readonly timers = new Map<
		number,
		{ at: number; callback: () => void }
	>();
	private nextTimerId = 0;

	constructor(start: Date) {
		this.current = new Date(start);
	}

	now(): Date {
		return new Date(this.current);
	}

	setTimer(at: Date, callback: () => void): () => void {
		const timerId = this.nextTimerId++;
		this.timers.set(timerId, { at: at.getTime(), callback });
		// A deadline already reached fires right away (on the next microtask), as with the system
		// clock, instead of waiting for the next advance
		if (at.getTime() <= this.current.getTime()) {
			queueMicrotask(() => {
				if (this.timers.delete(timerId)) {
					callback();
				}
			});
		}
		return () => {
			this.timers.delete(timerId);
		};
	}

	get pendingTimers(): number {
		return this.timers.size;
	}

	advanceBy(durationMs: number): void {
		this.advanceTo(new Date(this.current.getTime() + durationMs));
	}

	advanceTo(time: Date): void {
		// Run the earliest due timer until none is left; a timer may set new ones
		for (;;) {
			const [due] = [...this.timers.entries()]
				.filter(([, timer]) => timer.at <= time.getTime())
				.sort(([, first], [, second]) => first.at - second.at);
			if (!due) {
				break;
			}
			const [timerId, timer] = due;
			this.timers.delete(timerId);
			this.current = new Date(Math.max(this.current.getTime(), timer.at));
			timer.callback();
		}
		this.current = new Date(time);
	}
}
