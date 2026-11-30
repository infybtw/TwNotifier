/** Delivers LF-terminated lines in batches and returns the unterminated tail. */
export async function readProcessLines(
	stream: ReadableStream<Uint8Array>,
	onLines: (lines: readonly string[]) => void,
): Promise<string> {
	const decoder = new TextDecoder()
	let pending = ''
	for await (const chunk of stream) {
		const lines = (pending + decoder.decode(chunk, { stream: true })).split('\n')
		pending = lines.pop() ?? ''
		if (lines.length > 0) onLines(lines)
	}
	return pending
}
