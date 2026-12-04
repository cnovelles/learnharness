"use client";

import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { SettingsRow } from "./controls.tsx";

export const PHONE_HINT = "Use OrbiTutor on your iPhone.";
export const PHONE_OPEN_ERROR = "Phone Access could not open. Restart OrbiTutor, and then try again.";

/** Opens the Phone Access window (mobile fork). The app menu has it too, but
 * Windows and Linux hide that menu until the user presses Alt. Desktop app
 * only: a browser has no bridge, so it shows no row. */
export function PhoneSettings() {
	const [available, setAvailable] = useState(false);
	const [failed, setFailed] = useState(false);
	useEffect(() => setAvailable(typeof window.lh?.openPhoneAccess === "function"), []);
	if (!available) return null;
	const open = () => {
		setFailed(false);
		void window.lh?.openPhoneAccess?.().catch(() => setFailed(true));
	};
	return (
		<SettingsRow
			label="iPhone"
			testid="row-phone"
			hint={failed ? <span role="alert">{PHONE_OPEN_ERROR}</span> : PHONE_HINT}
		>
			<Button type="button" size="xs" variant="outline" className="cursor-pointer" data-testid="phone-access-open" onClick={open}>
				Phone Access…
			</Button>
		</SettingsRow>
	);
}
