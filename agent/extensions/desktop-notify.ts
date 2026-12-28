// Radar basis: #95 Herdr, #17 mission guard.
// Agent-caused desktop notifications are permanently silenced (silent-agents):
// pi never shells out to gdbus/Notify, for settle, prompts, aborts, errors or any other
// event. Non-agent notifications (bin/notify -> Discord, other apps' desktop toasts)
// are untouched. There is no env flag or option to re-enable this.

// @ts-nocheck
export default function (_pi: any) {
  // Intentionally empty: no listeners, no gdbus calls, no log file writes.
}
