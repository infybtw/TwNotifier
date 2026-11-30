import type { Subprocess } from 'bun'

import { readProcessLines } from './process-lines.ts'

export interface ServiceOptions {
	/** Prefix of every output line, `[name] ...`. */
	name: string
	cmd: string[]
	cwd: string
	env?: Record<string, string>
	/** How long stop waits for the process group before SIGKILL. */
	stopTimeoutMs?: number
}

/**
 * A long-running child in its own process group, so terminal Ctrl+C reaches
 * only the CLI and stop() decides how the service ends. Output is prefixed
 * with the service name.
 */
export class Service {
	#proc: Subprocess<'ignore', 'pipe', 'pipe'> | undefined
	#output: Promise<unknown> = Promise.resolve()

	constructor(readonly options: ServiceOptions) {}

	get name(): string {
		return this.options.name
	}

	start(): void {
		const { cmd, cwd, env, name } = this.options
		this.#proc = Bun.spawn(cmd, {
			cwd,
			env: { ...process.env, ...env },
			stdin: 'ignore',
			stdout: 'pipe',
			stderr: 'pipe',
			detached: true,
		})
		this.#output = Promise.all([
			prefixLines(this.#proc.stdout, process.stdout, name),
			prefixLines(this.#proc.stderr, process.stderr, name),
		])
	}

	/** Resolves with the exit code once the process exits on its own or is stopped. */
	get exited(): Promise<number> {
		return this.#proc?.exited ?? Promise.resolve(0)
	}

	/** SIGTERMs the process group and SIGKILLs it after the timeout. */
	async stop(): Promise<void> {
		const proc = this.#proc
		if (!proc) return
		this.#proc = undefined

		signalGroup(proc.pid, 'SIGTERM')
		const stopped = Promise.all([proc.exited, this.#output]).then(() => true)
		const timedOut = Bun.sleep(this.options.stopTimeoutMs ?? 5_000).then(() => false)
		if (!(await Promise.race([stopped, timedOut]))) {
			signalGroup(proc.pid, 'SIGKILL')
			await stopped
		}
	}
}

function signalGroup(pid: number, signal: NodeJS.Signals) {
	try {
		process.kill(-pid, signal)
	} catch {
		// ESRCH: the whole group has exited already.
	}
}

/** Copies stream to out, every line prefixed with `[prefix] `. */
export async function prefixLines(
	stream: ReadableStream<Uint8Array>,
	out: { write(chunk: string): unknown },
	prefix: string,
) {
	const tail = await readProcessLines(stream, (lines) => {
		out.write(lines.map((line) => (line === '' ? '\n' : `[${prefix}] ${line}\n`)).join(''))
	})
	if (tail !== '') out.write(`[${prefix}] ${tail}`)
}

/** Whether something accepts TCP connections on 127.0.0.1:port. */
export async function isListening(port: number): Promise<boolean> {
	try {
		const socket = await Bun.connect({ hostname: '127.0.0.1', port, socket: { data() {} } })
		socket.end()
		return true
	} catch {
		return false
	}
}

/** Polls the port until it accepts connections or the signal aborts. */
export async function waitForPort(
	port: number,
	signal: AbortSignal,
	{ intervalMs = 250 }: { intervalMs?: number } = {},
): Promise<boolean> {
	while (!signal.aborted) {
		if (await isListening(port)) return true
		await Bun.sleep(intervalMs)
	}
	return false
}

/** Aborts when the process gets SIGINT, SIGTERM or SIGHUP. */
export function interruptSignal(): AbortSignal {
	const controller = new AbortController()
	for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
		process.on(signal, () => controller.abort())
	}
	return controller.signal
}

/** Resolves once signal aborts. */
export function aborted(signal: AbortSignal): Promise<void> {
	return new Promise((resolve) => {
		if (signal.aborted) resolve()
		else signal.addEventListener('abort', () => resolve(), { once: true })
	})
}
