import { log } from './logger.js';

/**
 * One line for the work that takes seconds: a download, a conversion, a clip cut.
 *
 * The commands that answer in a word (منيو، حالة، وقف، صوت) never enter this line, so they reply at
 * once even while a video is being fetched. One job at a time keeps the small box from running three
 * ffmpegs together; a job that hangs is cut off at its own limit instead of holding the line.
 */
const queue = [];
let running = false;

function next() {
	if (running) return;
	const job = queue.shift();
	if (!job) return;
	if (job.cancelled) {
		next();
		return;
	}
	running = true;
	job.started = true;
	const startedAt = Date.now();
	Promise.resolve()
		.then(job.run)
		.then(
			(value) => job.settle(null, value),
			(error) => job.settle(error),
		)
		.finally(() => {
			running = false;
			log.info(`[heavy] ${job.name} finished in ${Math.round((Date.now() - startedAt) / 1000)}s`);
			setImmediate(next);
		});
}

/**
 * Runs one slow job, waiting its turn behind the others.
 *
 * `timeoutMs` is the whole job's limit, counted from the moment it was asked for, so a queue that is
 * busy cannot make a command wait forever without an answer.
 */
export function runHeavy(name, run, { timeoutMs = 120_000 } = {}) {
	return new Promise((resolve, reject) => {
		let settled = false;
		const job = {
			name,
			run,
			started: false,
			cancelled: false,
			settle(error, value) {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				if (error) reject(error);
				else resolve(value);
			},
		};
		const timer = setTimeout(() => {
			if (settled) return;
			if (!job.started) {
				job.cancelled = true;
				const at = queue.indexOf(job);
				if (at !== -1) queue.splice(at, 1);
			}
			log.warn(`[heavy] ${name} took longer than ${Math.round(timeoutMs / 1000)}s, giving up on it`);
			job.settle(new Error(`took longer than ${Math.round(timeoutMs / 1000)} seconds`));
		}, timeoutMs);
		if (queue.length > 0 || running) log.info(`[heavy] ${name} is waiting its turn (${queue.length + (running ? 1 : 0)} ahead)`);
		queue.push(job);
		next();
	});
}
