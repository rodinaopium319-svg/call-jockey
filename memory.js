import { log } from './logger.js';

const mb = (bytes) => Math.round(bytes / 1048576);

/** One line with what the process is actually holding, so a drop has a trace next to it. */
export function logMemory(tag = '') {
	const usage = process.memoryUsage();
	const where = tag ? `${tag} ` : '';
	log.info(`[mem] ${where}rss ${mb(usage.rss)} MB, heap ${mb(usage.heapUsed)}/${mb(usage.heapTotal)} MB, external ${mb(usage.external)} MB`);
}

/** Logs memory on a slow beat; unref'd so it never keeps the process alive. */
export function startMemoryLog(intervalMs = Number(process.env.MEMORY_LOG_MS || 30_000)) {
	const timer = setInterval(() => logMemory('tick'), intervalMs);
	timer.unref();
	return timer;
}
