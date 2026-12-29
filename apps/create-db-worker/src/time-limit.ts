/** Waits for this work, but fails once `ms` have passed. The work itself goes on. */
export async function within<T>(ms: number, work: Promise<T>): Promise<T> {
	let timer: number | null = null;
	const tooLate = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new Error(`No answer within ${ms} ms`)), ms);
	});
	try {
		return await Promise.race([work, tooLate]);
	} finally {
		clearTimeout(timer);
	}
}
