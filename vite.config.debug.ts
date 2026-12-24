import { defineConfig } from "vite";
import base from "./vite.config.ts";

// Throwaway debug config: same as the real dev server but plain HTTP on
// 8081, so the in-app (untrusted-cert-free) browser can load it for
// debugging. Delete when done.
export default defineConfig({
	...base,
	server: {
		...(base as { server?: object }).server,
		https: undefined,
		port: 8081,
	} as never,
});
