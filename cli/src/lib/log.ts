import { styleText } from 'node:util'

type Style = Parameters<typeof styleText>[0]

function badge(style: Style, label: string, stream: NodeJS.WriteStream) {
	return (...message: unknown[]) => {
		stream.write(`${styleText(style, ` ${label} `, { stream })} ${message.join(' ')}\n`)
	}
}

export const log = {
	info: badge(['bgCyan', 'black'], 'INFO', process.stdout),
	success: badge(['bgGreen', 'black'], 'SUCCESS', process.stdout),
	warn: badge(['bgYellow', 'black'], 'WARNING', process.stderr),
	error: badge(['bgRed', 'white'], 'ERROR', process.stderr),
}
