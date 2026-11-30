import type { Metadata } from "next";
import "./globals.css";

// The page frame: title and global styles. The page itself is app/page.tsx.

export const metadata: Metadata = {
	title: "Hivemind taxi demo",
	description:
		"One taxi ride on the Hivemind protocol: zones, taxis and every protocol step, live from the demo runner.",
};

export default function RootLayout({ children }: LayoutProps<"/">) {
	return (
		<html lang="en">
			<body>{children}</body>
		</html>
	);
}
