import { log } from './log.ts'

export interface Command {
	name: string
	aliases?: string[]
	description: string
	/** Shown by `--help` of a command that has its own action. */
	usage?: string
	/** Receives the arguments after the command name. */
	run?: (argv: string[]) => Promise<void>
	subcommands?: Command[]
}

/** Ends the CLI with the given exit code without printing anything else. */
export class ExitError extends Error {
	constructor(readonly code: number) {
		super(`exit code ${code}`)
	}
}

/** Runs the deepest subcommand named by argv. */
export async function dispatch(
	command: Command,
	argv: string[],
	path: string[] = [],
): Promise<void> {
	const [first, ...rest] = argv
	const sub = first === undefined
		? undefined
		: command.subcommands?.find((c) => c.name === first || c.aliases?.includes(first))
	if (sub) {
		return dispatch(sub, rest, [...path, sub.name])
	}

	const wantsHelp = first === '-h' || first === '--help' || first === 'help'
	if (command.run && !wantsHelp) {
		return command.run(argv.map(longFlag))
	}

	printHelp(command, path)
	if (!wantsHelp && first !== undefined) {
		log.error(`unknown command: ${first}`)
		throw new ExitError(1)
	}
}

/** Reads `-skip-docker` as `--skip-docker`; short flags stay as-is. */
export function longFlag(arg: string): string {
	return /^-[a-z][\w-]+(=.*)?$/i.test(arg) ? `-${arg}` : arg
}

function printHelp(command: Command, path: string[]) {
	const lines = [`bun cli ${path.join(' ')}`.trimEnd(), '', command.description]
	if (command.usage) {
		lines.push('', command.usage)
	}
	if (command.subcommands?.length) {
		lines.push('', 'Commands:')
		const names = command.subcommands.map((c) => [c.name, ...(c.aliases ?? [])].join(', '))
		const width = Math.max(...names.map((n) => n.length))
		command.subcommands.forEach((c, i) => lines.push(`  ${names[i]!.padEnd(width)}  ${c.description}`))
	}
	console.log(lines.join('\n'))
}
