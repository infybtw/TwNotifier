import { $ } from 'bun'
import { join } from 'node:path'
import { parseArgs } from 'node:util'

import { ExitError, type Command } from '../lib/command.ts'
import { log } from '../lib/log.ts'
import { Service, aborted, interruptSignal, isListening, waitForPort } from '../lib/service.ts'

const COMPOSE_FILE = 'docker-compose.dev.yml'
const ROOT = process.cwd()
const INSTALL_DIRS = ['apps/shared', 'apps/backend', 'apps/twitch-eventsub', 'apps/kick-eventsub', 'web']
const DEFAULT_POSTGRES_PORT = 54322
const DEFAULT_NATS_PORT = 4222
const DEFAULT_HTTP_PORT = 3000
const DEFAULT_TWITCH_MOCK_ADMIN_PORT = 3333
const DEFAULT_TWITCH_MOCK_HTTP_PORT = 7777
const DEFAULT_TWITCH_MOCK_WS_PORT = 8081

interface InfraPorts {
	postgres: number
	nats: number
	twitchMockAdmin: number
	twitchMockHttp: number
	twitchMockWs: number
	http?: number
}

function parseFlags(argv: string[]) {
	return parseArgs({
		args: argv,
		options: {
			'skip-docker': { type: 'boolean', default: false },
			'skip-install': { type: 'boolean', default: false },
			'skip-web': { type: 'boolean', default: false },
			'no-watch': { type: 'boolean', default: false },
			'docker-only': { type: 'boolean', default: false },
			'stop-docker': { type: 'boolean', default: false },
		},
	}).values
}

function localPostgresHost(): string {
	const host = process.env.POSTGRES_HOST
	return !host || host === 'postgres' ? 'localhost' : host
}

function localPostgresPort(): number {
	const port = Number(process.env.POSTGRES_PORT)
	return !port || port === 5432 ? DEFAULT_POSTGRES_PORT : port
}

function localNatsPort(): number {
	const url = process.env.NATS_URL
	if (!url) return DEFAULT_NATS_PORT
	try {
		const parsed = new URL(url)
		if (parsed.hostname === 'nats') return DEFAULT_NATS_PORT
		return Number(parsed.port || DEFAULT_NATS_PORT)
	} catch {
		return DEFAULT_NATS_PORT
	}
}

function localNatsUrl(port = localNatsPort()): string {
	return `nats://localhost:${port}`
}

function isLocalOrMockUrl(raw: string | undefined): boolean {
	if (!raw) return true
	try {
		const { hostname } = new URL(raw)
		return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === 'twitch-mock'
	} catch {
		return false
	}
}

function localTwitchEnv(ports?: InfraPorts): Record<string, string> {
	const httpPort = ports?.twitchMockHttp ?? DEFAULT_TWITCH_MOCK_HTTP_PORT
	const wsPort = ports?.twitchMockWs ?? DEFAULT_TWITCH_MOCK_WS_PORT
	const env: Record<string, string> = {}
	if (isLocalOrMockUrl(process.env.TWITCH_HELIX)) env.TWITCH_HELIX = `http://localhost:${httpPort}`
	if (isLocalOrMockUrl(process.env.TWITCH_OAUTH)) env.TWITCH_OAUTH = `http://localhost:${httpPort}`
	if (isLocalOrMockUrl(process.env.TWITCH_WS)) env.TWITCH_WS = `ws://localhost:${wsPort}/ws`
	return env
}

function localKickEnv(ports?: InfraPorts): Record<string, string> {
	const httpPort = ports?.twitchMockHttp ?? DEFAULT_TWITCH_MOCK_HTTP_PORT
	const env: Record<string, string> = {}
	if (isLocalOrMockUrl(process.env.KICK_API)) env.KICK_API = `http://localhost:${httpPort}`
	if (isLocalOrMockUrl(process.env.KICK_OAUTH)) env.KICK_OAUTH = `http://localhost:${httpPort}`
	return env
}

function localCorsOrigins(): string {
	const origins = new Set(
		(process.env.CORS_ORIGINS ?? '')
			.split(',')
			.map((origin) => origin.trim())
			.filter(Boolean),
	)
	origins.add('http://localhost:3000')
	origins.add('http://localhost:3001')
	return [...origins].join(',')
}

async function installDependencies() {
	log.info('Installing workspace dependencies...')
	await Promise.all(
		INSTALL_DIRS.map((dir) => $`bun install`.cwd(join(ROOT, dir)).quiet()),
	)
	log.success('Dependencies are installed')
}

async function currentComposePorts(): Promise<Partial<InfraPorts>> {
	const result = await $`docker compose -f ${COMPOSE_FILE} ps --format json`.quiet().nothrow()
	if (result.exitCode !== 0) return {}

	const ports: Partial<InfraPorts> = {}
	for (const line of result.stdout.toString().split('\n')) {
		if (!line.trim()) continue
		try {
			const container = JSON.parse(line) as {
				Service?: string
				State?: string
				Publishers?: { TargetPort?: number; PublishedPort?: number }[]
			}
			if (container.State !== 'running') continue
			for (const publisher of container.Publishers ?? []) {
				if (publisher.TargetPort === 5432 && publisher.PublishedPort) ports.postgres = publisher.PublishedPort
				if (publisher.TargetPort === 4222 && publisher.PublishedPort) ports.nats = publisher.PublishedPort
				if (publisher.TargetPort === 3333 && publisher.PublishedPort) ports.twitchMockAdmin = publisher.PublishedPort
				if (publisher.TargetPort === 7777 && publisher.PublishedPort) ports.twitchMockHttp = publisher.PublishedPort
				if (publisher.TargetPort === 8081 && publisher.PublishedPort) ports.twitchMockWs = publisher.PublishedPort
				if (publisher.TargetPort === 3000 && publisher.PublishedPort) ports.http = publisher.PublishedPort
			}
		} catch {
			// Ignore unexpected output from older Compose versions.
		}
	}
	return ports
}

async function resolvePort(
	label: string,
	preferred: number,
	envName: string,
	current?: number,
): Promise<number> {
	const explicit = process.env[envName]
	if (explicit) {
		const port = Number(explicit)
		if (!Number.isSafeInteger(port) || port <= 0 || port > 65535) {
			throw new Error(`${envName} must be a valid TCP port`)
		}
		if (current === port) return port
		if (await isListening(port)) {
			throw new Error(`${label} port ${port} is already in use; set ${envName} to a free port`)
		}
		return port
	}

	if (current) return current
	if (!(await isListening(preferred))) return preferred

	for (let port = preferred + 1; port < preferred + 50; port++) {
		if (!(await isListening(port))) {
			log.warn(`${label} port ${preferred} is busy, using ${port}`)
			return port
		}
	}
	throw new Error(`Could not find a free ${label} port near ${preferred}`)
}

async function startInfra(signal: AbortSignal): Promise<InfraPorts | undefined> {
	if (!Bun.which('docker')) {
		throw new Error('docker is required by `bun dev`; install Docker or pass --skip-docker')
	}

	log.info('Stopping app containers from the dev compose stack...')
	await $`docker compose -f ${COMPOSE_FILE} stop backend twitch-eventsub kick-eventsub web caddy`
		.quiet()
		.nothrow()

	const current = await currentComposePorts()
	const postgresPort = await resolvePort('PostgreSQL', DEFAULT_POSTGRES_PORT, 'POSTGRES_HOST_PORT', current.postgres)
	const natsPort = await resolvePort('NATS', DEFAULT_NATS_PORT, 'NATS_HOST_PORT', current.nats)
	const twitchMockAdminPort = await resolvePort(
		'Twitch Mock Admin',
		DEFAULT_TWITCH_MOCK_ADMIN_PORT,
		'TWITCH_MOCK_ADMIN_PORT',
		current.twitchMockAdmin,
	)
	const twitchMockHttpPort = await resolvePort(
		'Twitch Mock HTTP',
		DEFAULT_TWITCH_MOCK_HTTP_PORT,
		'TWITCH_MOCK_HTTP_PORT',
		current.twitchMockHttp,
	)
	const twitchMockWsPort = await resolvePort(
		'Twitch Mock WS',
		DEFAULT_TWITCH_MOCK_WS_PORT,
		'TWITCH_MOCK_WS_PORT',
		current.twitchMockWs,
	)

	const kickWebhookUrl =
		process.env.KICK_WEBHOOK_URL ||
		`http://host.docker.internal:${process.env.KICK_HTTP_PORT || '3013'}/webhook/kick`

	log.info('Starting PostgreSQL, NATS, and Twitch Mock with Docker Compose...')
	const result = await $`docker compose -f ${COMPOSE_FILE} up -d --wait postgres nats twitch-mock`
		.env({
			...process.env,
			POSTGRES_HOST_PORT: String(postgresPort),
			NATS_HOST_PORT: String(natsPort),
			TWITCH_MOCK_ADMIN_PORT: String(twitchMockAdminPort),
			TWITCH_MOCK_HTTP_PORT: String(twitchMockHttpPort),
			TWITCH_MOCK_WS_PORT: String(twitchMockWsPort),
			KICK_WEBHOOK_URL: kickWebhookUrl,
		})
		.quiet()
		.nothrow()
	if (result.exitCode !== 0) {
		const details = [result.stderr.toString(), result.stdout.toString()].filter(Boolean).join('\n')
		throw new Error(details.trim() || `docker compose exited with code ${result.exitCode}`)
	}
	log.success(
		`PostgreSQL (:${postgresPort}), NATS (:${natsPort}), and Twitch Mock (:${twitchMockHttpPort}/:${twitchMockWsPort}) are running`,
	)

	log.info(`Waiting for PostgreSQL on 127.0.0.1:${postgresPort}...`)
	if (!(await waitForPort(postgresPort, signal))) return
	log.info(`Waiting for NATS on 127.0.0.1:${natsPort}...`)
	if (!(await waitForPort(natsPort, signal))) return
	log.info(`Waiting for Twitch Mock on 127.0.0.1:${twitchMockHttpPort}...`)
	if (!(await waitForPort(twitchMockHttpPort, signal))) return
	log.info(`Waiting for Twitch Mock WS on 127.0.0.1:${twitchMockWsPort}...`)
	if (!(await waitForPort(twitchMockWsPort, signal))) return
	return {
		postgres: postgresPort,
		nats: natsPort,
		twitchMockAdmin: twitchMockAdminPort,
		twitchMockHttp: twitchMockHttpPort,
		twitchMockWs: twitchMockWsPort,
	}
}

function serviceGroups(watch: boolean, skipWeb: boolean, ports?: InfraPorts): Service[][] {
	const bun = watch ? ['bun', '--watch'] : ['bun']
	const commonEnv = { NATS_URL: localNatsUrl(ports?.nats) }
	const twitchEnv = localTwitchEnv(ports)
	const kickEnv = localKickEnv(ports)
	const twitchRpcAddr = process.env.DEV_TWITCH_EVENTSUB_ADDR || `localhost:${process.env.TWITCH_GRPC_PORT || '3010'}`
	const kickRpcAddr = process.env.DEV_KICK_EVENTSUB_ADDR || `localhost:${process.env.KICK_GRPC_PORT || '3011'}`

	const groups: Service[][] = [
		[
			new Service({
				name: 'backend',
				cmd: [...bun, 'index.ts'],
				cwd: join(ROOT, 'apps/backend'),
				env: {
					...commonEnv,
					...twitchEnv,
					...kickEnv,
					POSTGRES_HOST: localPostgresHost(),
					POSTGRES_PORT: String(ports?.postgres ?? localPostgresPort()),
					CORS_ORIGINS: localCorsOrigins(),
					TWITCH_EVENTSUB_ADDR: twitchRpcAddr,
					KICK_EVENTSUB_ADDR: kickRpcAddr,
				},
			}),
			new Service({
				name: 'twitch-eventsub',
				cmd: [...bun, 'src/index.ts'],
				cwd: join(ROOT, 'apps/twitch-eventsub'),
				env: {
					...commonEnv,
					...twitchEnv,
				},
			}),
			new Service({
				name: 'kick-eventsub',
				cmd: [...bun, 'src/index.ts'],
				cwd: join(ROOT, 'apps/kick-eventsub'),
				env: {
					...commonEnv,
					...kickEnv,
				},
			}),
		],
	]

	if (!skipWeb) {
		const apiPath = process.env.API_PATH || '/api/v1'
		const apiPort = process.env.HTTP_SERVER_PORT || '3000'
		groups.push([
			new Service({
				name: 'web',
				cmd: ['bun', 'run', 'dev'],
				cwd: join(ROOT, 'web'),
				env: {
					PUBLIC_API_BASE: process.env.DEV_WEB_API_BASE || `http://localhost:${apiPort}${apiPath}`,
					PUBLIC_BOT_USERNAME: process.env.BOT_USERNAME || '',
				},
			}),
		])
	}

	return groups
}

async function waitForFirstExit(
	groups: Service[][],
	signal: AbortSignal,
): Promise<{ name: string; code: number } | undefined> {
	const exits = groups
		.flat()
		.map((service) => service.exited.then((code) => ({ name: service.name, code })))
	return Promise.race([aborted(signal).then(() => undefined), ...exits])
}

async function stopDocker() {
	if (!Bun.which('docker')) {
		throw new Error('docker is required by `bun dev --stop-docker`')
	}

	log.info('Stopping Docker infrastructure (PostgreSQL, NATS, Twitch Mock)...')
	const result = await $`docker compose -f ${COMPOSE_FILE} stop postgres nats twitch-mock`.nothrow()
	if (result.exitCode !== 0) {
		const details = [result.stderr.toString(), result.stdout.toString()].filter(Boolean).join('\n')
		throw new Error(details.trim() || `docker compose exited with code ${result.exitCode}`)
	}
	log.success('Docker infrastructure stopped')
}

async function dockerOnly(signal: AbortSignal) {
	if (!Bun.which('docker')) {
		throw new Error('docker is required by `bun dev --docker-only`')
	}

	const current = await currentComposePorts()
	const postgresPort = await resolvePort('PostgreSQL', DEFAULT_POSTGRES_PORT, 'POSTGRES_HOST_PORT', current.postgres)
	const natsPort = await resolvePort('NATS', DEFAULT_NATS_PORT, 'NATS_HOST_PORT', current.nats)
	const httpPort = await resolvePort('Dev HTTP', DEFAULT_HTTP_PORT, 'DEV_HTTP_PORT', current.http)
	const twitchMockAdminPort = await resolvePort(
		'Twitch Mock Admin',
		DEFAULT_TWITCH_MOCK_ADMIN_PORT,
		'TWITCH_MOCK_ADMIN_PORT',
		current.twitchMockAdmin,
	)
	const twitchMockHttpPort = await resolvePort(
		'Twitch Mock HTTP',
		DEFAULT_TWITCH_MOCK_HTTP_PORT,
		'TWITCH_MOCK_HTTP_PORT',
		current.twitchMockHttp,
	)
	const twitchMockWsPort = await resolvePort(
		'Twitch Mock WS',
		DEFAULT_TWITCH_MOCK_WS_PORT,
		'TWITCH_MOCK_WS_PORT',
		current.twitchMockWs,
	)
	const env = {
		...process.env,
		POSTGRES_HOST_PORT: String(postgresPort),
		NATS_HOST_PORT: String(natsPort),
		DEV_HTTP_PORT: String(httpPort),
		TWITCH_MOCK_ADMIN_PORT: String(twitchMockAdminPort),
		TWITCH_MOCK_HTTP_PORT: String(twitchMockHttpPort),
		TWITCH_MOCK_WS_PORT: String(twitchMockWsPort),
	}

	console.log([
		'',
		`Mini App / API:   http://localhost:${httpPort}`,
		`API path:         http://localhost:${httpPort}${process.env.API_PATH || '/api/v1'}`,
		`Twitch Mock UI:   http://localhost:${twitchMockAdminPort}/admin`,
		`PostgreSQL:       localhost:${postgresPort}`,
		`NATS:             localhost:${natsPort}`,
		'',
	].join('\n'))

	log.info('Building and starting the full dev stack in Docker. Ctrl+C stops it.')
	const result = await $`docker compose -f ${COMPOSE_FILE} up --build`.env(env).nothrow()
	if (signal.aborted) return
	if (result.exitCode !== 0) {
		const details = [result.stderr.toString(), result.stdout.toString()].filter(Boolean).join('\n')
		throw new Error(details.trim() || `docker compose exited with code ${result.exitCode}`)
	}
}

function printUrls(skipWeb: boolean, ports?: InfraPorts) {
	const apiPath = process.env.API_PATH || '/api/v1'
	const apiPort = process.env.HTTP_SERVER_PORT || '3000'
	const lines = [
		'',
		`Backend API:      http://localhost:${apiPort}${apiPath}`,
		`Twitch EventSub:  localhost:${process.env.TWITCH_GRPC_PORT || '3010'} (gRPC)`,
		`Kick EventSub:    localhost:${process.env.KICK_GRPC_PORT || '3011'} (gRPC)`,
		`Twitch webhook:   http://localhost:${process.env.TWITCH_HTTP_PORT || '3012'}/webhook/twitch`,
		`Kick webhook:     http://localhost:${process.env.KICK_HTTP_PORT || '3013'}/webhook/kick`,
	]
	if (!skipWeb) lines.push('Mini App:         http://localhost:3001')
	lines.push(
		`Twitch Mock UI:   http://localhost:${ports?.twitchMockAdmin ?? DEFAULT_TWITCH_MOCK_ADMIN_PORT}/admin`,
		`PostgreSQL:       localhost:${ports?.postgres ?? localPostgresPort()}`,
		`NATS:             localhost:${ports?.nats ?? localNatsPort()}`,
		'',
	)
	console.log(lines.join('\n'))
}

async function dev(argv: string[]) {
	const flags = parseFlags(argv)
	if (flags['docker-only'] && flags['skip-docker']) {
		throw new Error('--docker-only cannot be combined with --skip-docker')
	}
	if (flags['stop-docker'] && flags['docker-only']) {
		throw new Error('--stop-docker cannot be combined with --docker-only')
	}

	if (flags['stop-docker']) {
		await stopDocker()
		return
	}

	const signal = interruptSignal()
	if (flags['docker-only']) {
		await dockerOnly(signal)
		return
	}

	const groups: Service[][] = []
	let ports: InfraPorts | undefined

	try {
		if (!flags['skip-docker']) {
			ports = await startInfra(signal)
		}
		if (signal.aborted) return

		if (!flags['skip-install']) {
			await installDependencies()
		}
		if (signal.aborted) return

		printUrls(flags['skip-web'], ports)

		for (const group of serviceGroups(!flags['no-watch'], flags['skip-web'], ports)) {
			// Register before start so a later failure still stops everything.
			groups.push(group)
			group.forEach((service) => service.start())
		}

		const exited = await waitForFirstExit(groups, signal)
		if (exited) {
			log.error(`${exited.name} exited${exited.code === 0 ? '' : ` with code ${exited.code}`}; stopping the remaining services`)
			throw new ExitError(exited.code === 0 ? 1 : exited.code)
		}
	} catch (error) {
		if (!signal.aborted) throw error
	} finally {
		if (groups.length > 0) {
			log.info(signal.aborted ? 'Interrupted, stopping services' : 'Stopping services')
		}
		for (const group of groups.reverse()) {
			await Promise.all(group.map((service) => service.stop()))
		}
	}
}

async function down() {
	if (!Bun.which('docker')) {
		throw new Error('docker is required to stop the dev stack')
	}
	log.info('Stopping the dev compose stack...')
	await $`docker compose -f ${COMPOSE_FILE} down --remove-orphans`
	log.success('Dev stack stopped')
}

export const devCommand: Command = {
	name: 'dev',
	description: 'start the whole project locally (PostgreSQL + NATS + Twitch Mock in Docker) or fully in Docker with --docker-only',
	usage: 'flags: --docker-only --stop-docker --skip-docker --skip-install --skip-web --no-watch',
	run: dev,
}

export const downCommand: Command = {
	name: 'down',
	description: 'stop the dev Docker Compose stack',
	run: down,
}
