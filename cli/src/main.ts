#!/usr/bin/env bun
import { $ } from 'bun'
import { resolve } from 'node:path'

import { devCommand, downCommand } from './commands/dev.ts'
import { type Command, ExitError, dispatch } from './lib/command.ts'
import { log } from './lib/log.ts'

const cli: Command = {
	name: 'cli',
	description: 'TwitchNotifierBot monorepo CLI: run the full local stack',
	subcommands: [devCommand, downCommand],
}

// Every command works with paths relative to the repository root.
process.chdir(resolve(import.meta.dir, '../..'))

try {
	await dispatch(cli, process.argv.slice(2))
} catch (error) {
	if (error instanceof ExitError) {
		process.exit(error.code)
	}
	if (error instanceof $.ShellError) {
		// The command printed its own output already.
		log.error(error.message)
		process.exit(error.exitCode || 1)
	}
	log.error(error instanceof Error ? error.message : String(error))
	process.exit(1)
}
// Listeners (signals, sockets) must not keep a finished command alive.
process.exit(0)
