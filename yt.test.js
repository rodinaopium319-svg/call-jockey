import assert from 'node:assert/strict';
import test from 'node:test';
import { isYoutubeUrl, lastLine, plainReason } from './yt.js';
import { trackLabel } from './queue.js';

test('only YouTube links are accepted', () => {
	assert.equal(isYoutubeUrl('https://youtu.be/dQw4w9WgXcQ'), true);
	assert.equal(isYoutubeUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ'), true);
	assert.equal(isYoutubeUrl('https://music.youtube.com/watch?v=dQw4w9WgXcQ'), true);
	assert.equal(isYoutubeUrl('https://example.com/video'), false);
	assert.equal(isYoutubeUrl('file:///etc/passwd'), false);
	assert.equal(isYoutubeUrl('not a link'), false);
	assert.equal(isYoutubeUrl(''), false);
});

test('YouTube failures are said in plain words', () => {
	assert.match(plainReason('ERROR: [youtube] x: Sign in to confirm you are not a bot. Use --cookies'), /sign-in/i);
	assert.match(plainReason('ERROR: [youtube] x: The uploader has not made this video available in your country'), /country/i);
	assert.match(plainReason('ERROR: [youtube] x: Private video. Sign in if you have been granted access'), /private, removed, or unavailable/i);
	assert.match(plainReason('ERROR: Unsupported URL: https://example.com'), /not a video/i);
	assert.equal(plainReason('ERROR: something else entirely'), null);
});

test('the last stderr line is kept for the log', () => {
	assert.equal(lastLine('WARNING: one\nERROR: two\n\n'), 'ERROR: two');
	assert.equal(lastLine(''), '');
});

test('a queued link is labelled for the chat', () => {
	assert.equal(trackLabel('/app/media/song.mp3'), 'song.mp3');
	assert.equal(trackLabel({ yt: 'https://youtu.be/x', label: 'YouTube: https://youtu.be/x' }), 'YouTube: https://youtu.be/x');
	assert.equal(trackLabel(null), 'nothing');
});

test('a title has to look like what he asked for', async () => {
	const { scoreTitle, matchWords } = await import('./yt.js');
	assert.ok(scoreTitle('ريمكس راكور', 'ريمكس راكور | Remix حصري') > 0.9);
	assert.ok(scoreTitle('وائل جسار كل وعد', 'Wael Jassar - Koul Waad | وائل جسار - كل وعد') > 0.6);
	assert.ok(scoreTitle('عبدالرحمن محمد دويتو اصاله', 'أصالة & عبدالرحمن محمد - دويتو || Official Video') > 0.6);
	assert.ok(scoreTitle('ريمكس راكور', 'تامر حسني - يا واحشني') < 0.3);
	assert.ok(scoreTitle('فيروز نسم علينا الهوا', 'كاظم الساهر - مدرسة الحب') < 0.3);
	assert.equal(scoreTitle('', 'anything'), 0);
	assert.equal(scoreTitle('في من على', 'اي حاجة'), 0);
	assert.ok(matchWords('أغنية الحب').includes('حب'));
});
