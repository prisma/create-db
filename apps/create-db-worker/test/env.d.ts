declare module 'cloudflare:test' {
	interface ProvidedEnv extends Env {}
}

declare module '*?raw' {
	const text: string;
	export default text;
}
