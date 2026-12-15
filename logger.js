const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
const threshold = LEVELS[String(process.env.LOG_LEVEL || 'info').toLowerCase()] ?? LEVELS.info;

const stamp = () => new Date().toISOString().replace('T', ' ').slice(0, 19);

function write(level, args) {
	if (LEVELS[level] < threshold) return;
	const sink = level === 'error' ? console.error : level === 'warn' ? console.warn : console.log;
	sink(`${stamp()} ${level.toUpperCase().padEnd(5)}`, ...args);
}

export const log = {
	debug: (...args) => write('debug', args),
	info: (...args) => write('info', args),
	warn: (...args) => write('warn', args),
	error: (...args) => write('error', args),
};
