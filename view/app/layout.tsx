import type { Metadata } from "next";
import { IBM_Plex_Mono, IBM_Plex_Sans } from "next/font/google";
import "./globals.css";

// The page frame: title, fonts and global styles. The page itself is app/page.tsx.

export const metadata: Metadata = {
	title: "Hivemind protocol demo",
	description:
		"Taxi rides on the Hivemind protocol: overlapping feeds, operators and their taxis, and every protocol step, live from the demo runner.",
};

// IBM Plex: Sans for the page, Mono for record names and JSON. Next.js downloads the fonts at
// build time and serves them itself, so the browser asks no font service; globals.css falls back
// to the system fonts
const sans = IBM_Plex_Sans({
	subsets: ["latin"],
	weight: ["400", "500", "600", "700"],
	variable: "--font-sans",
	display: "swap",
});
const mono = IBM_Plex_Mono({
	subsets: ["latin"],
	weight: ["400", "500"],
	variable: "--font-mono",
	display: "swap",
});

// suppressHydrationWarning, on these two elements only: the page sets data-theme on <html> once it
// knows the viewer's choice (components/demo_view.tsx), and browser extensions (Grammarly, for
// one) add attributes of their own to <body> before React loads. Neither is a rendering error
export default function RootLayout({ children }: LayoutProps<"/">) {
	return (
		<html
			lang="en"
			className={`${sans.variable} ${mono.variable}`}
			suppressHydrationWarning
		>
			<body suppressHydrationWarning>{children}</body>
		</html>
	);
}
